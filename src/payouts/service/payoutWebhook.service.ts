// src/payouts/service/payoutWebhook.service.ts
//
// Kora's payout webhooks, turned into settled payouts.
//
// ── The order of operations, which is the whole file ─────────────────
//
//   1. VERIFY        before anything is read, written or logged as fact
//   2. PARSE         outcome from `data.status`, never from `event`
//   3. CLAIM         insert the event id; a unique violation means "seen"
//   4. QUEUE         hand the ledger work to a worker
//   5. ANSWER 200    always
//
// Steps 3 and 4 are the shape nuvionWebhook already uses: the idempotency
// check and record stay synchronous because they are what stop a retried
// delivery doing the work twice, and everything expensive goes to
// generalQueue. Kora's own guidance says the same — acknowledge first,
// then process.
//
// Step 5 differs from nuvionWebhook, which answers 400 on a missing event
// type and 500 on a throw. That is wrong for Kora specifically: they retry
// any non-200 periodically for 72 hours, so a 500 on a delivery that will
// fail identically every time buys three days of the same failure. Every
// path here answers 200 and records why.
//
// ── Why the event id is derived ──────────────────────────────────────
//
// Kora's payout payload carries no per-delivery id — just `event` and
// `data`. So the id is built from the outcome and the reference
// (koraEventId), and the unique index on it is what makes a retry or a
// dashboard "Resend Webhook" click harmless. Without it, a resend after a
// success would commit an already-committed hold.

import prisma from '../../config/prisma.client';
import clog from '../core/log';
import { PayoutError } from '../core/errors';
import type { DestinationKind } from '../core/port';
import { providerFor } from '../core/routing';
import type { PayoutResult } from '../core/types';
import {
    koraEventId,
    parseKoraPayoutEvent,
    type KoraPayoutEvent,
} from '../providers/kora/webhook';
import { readCallback, isActionable } from '../providers/yellowcard/webhook';
import { yellowcardProvider } from '../providers/yellowcard/adapter';
import { toPayoutStatus } from '../providers/yellowcard/mapper';
import { generalQueue } from '../../workers/general.worker';
import { ledgerIdsFor, settleFailed, settleSuccess } from './payout.service';

/** The job name to add a case for in general.worker. */
export const SETTLE_JOB = 'Kora_Payout_Settle';

export type WebhookOutcome =
    /** Verified, claimed, and handed to the worker. */
    | 'QUEUED'
    /** Verified and applied inline — only the worker path reports this. */
    | 'PROCESSED'
    /** Verified, but a delivery with this id was already handled. */
    | 'DUPLICATE'
    /** Verified and understood, and nothing here acts on it. */
    | 'IGNORED'
    /** Signature did not verify. */
    | 'REJECTED'
    /** Verified, and applying it threw. Recorded for a person. */
    | 'FAILED';

/**
 * Handle one delivery. NEVER throws — the caller answers 200 regardless.
 *
 * Returns what happened so the route can log it. The return value must not
 * change the HTTP status: a 4xx or 5xx here buys 72 hours of retries of a
 * delivery that will fail again identically.
 */
export async function handleKoraPayoutWebhook(
    body: unknown,
    signature: string | undefined,
): Promise<WebhookOutcome> {
    /* ── 1. Verify, before anything else ─────────────────────────────── */

    const provider = koraProvider();

    let verified: boolean;
    try {
        verified = provider?.verifyWebhook?.(body, signature) ?? false;
    } catch (error) {
        /**
         * verifyKoraWebhook throws only for a missing KORA_SECRET_KEY, which
         * is our misconfiguration rather than a bad request — and it would
         * otherwise reject every delivery with nothing to show why.
         */
        clog.error('Cannot verify Kora webhooks', { error: (error as Error).message });
        return 'FAILED';
    }

    if (!verified) {
        /**
         * Recorded, not just dropped. A run of these is either a wrong
         * secret or somebody probing the endpoint, and both are worth being
         * able to see — the same reasoning as CardWebhookStatus.REJECTED.
         *
         * Nothing from the body is trusted here: the id is NOT derived from
         * it, because an attacker could then pick an id that collides with a
         * real delivery and block it.
         */
        await record({
            eventId: `rejected:${Date.now()}:${Math.random().toString(36).slice(2, 10)}`,
            eventType: null,
            reference: null,
            status: 'REJECTED',
            payload: body,
            error: signature ? 'Signature did not verify' : 'No x-korapay-signature header',
        });
        clog.warn('Rejected an unverified Kora webhook', { hasSignature: !!signature });
        return 'REJECTED';
    }

    /* ── 2. Parse ────────────────────────────────────────────────────── */

    let event: KoraPayoutEvent | null;
    try {
        event = parseKoraPayoutEvent(body);
    } catch (error) {
        /**
         * Verified but incoherent — an unknown `data.status`, or an `event`
         * that disagrees with it. The second is the interesting one: the
         * signature covers `data` only, so a mismatch means the unsigned
         * `event` field was altered in flight.
         */
        await record({
            eventId: `unparseable:${Date.now()}:${Math.random().toString(36).slice(2, 10)}`,
            eventType: typeof (body as { event?: unknown })?.event === 'string'
                ? String((body as { event: string }).event)
                : null,
            reference: null,
            status: 'FAILED',
            payload: body,
            error: (error as Error).message,
        });
        clog.error('A verified Kora webhook could not be read', { error: (error as Error).message });
        return 'FAILED';
    }

    if (!event) {
        /**
         * A `charge.*` or `refund.*` delivery. Deliberately not handled
         * here: a pay-in credits treasury rather than resolving a customer
         * payout, and routing it through this path would hunt for a
         * TransferRequest that does not exist. Recorded so the body is
         * available when the funding flow is built.
         */
        const type = typeof (body as { event?: unknown })?.event === 'string'
            ? String((body as { event: string }).event)
            : 'unknown';
        await record({
            eventId: `ignored:${type}:${referenceFrom(body) ?? Date.now()}`,
            eventType: type,
            reference: referenceFrom(body),
            status: 'IGNORED',
            payload: body,
            error: null,
        });
        clog.info('Kora webhook ignored — not a payout event', { event: type });
        return 'IGNORED';
    }

    /* ── 3. Claim ────────────────────────────────────────────────────── */

    const eventId = koraEventId(event.outcome, event.reference);

    const claimed = await record({
        eventId,
        eventType: event.event,
        reference: event.reference,
        status: 'RECEIVED',
        payload: body,
        error: null,
    });

    if (claimed === 'duplicate') {
        clog.info('Kora webhook already handled', { eventId });
        return 'DUPLICATE';
    }

    if (claimed === 'error') {
        /**
         * NOT a duplicate, and the distinction is the whole reason record()
         * returns three states instead of a boolean.
         *
         * It used to return false for both a unique violation and any other
         * database failure, and this branch mapped false to DUPLICATE with
         * the log line "already handled". So a MISSING KoraWebhookEvent
         * TABLE — the state of this repo until the migration runs — made
         * every delivery look like a retry of something already dealt with.
         * The payout stayed PROCESSING with the customer's funds held, and
         * the log pointed whoever investigated in exactly the wrong
         * direction.
         *
         * Nothing was claimed here, so a Kora retry can still land. That is
         * why this is the one failure path worth being noisy about: the
         * delivery is recoverable, but only if somebody notices.
         */
        clog.error('[KORA WEBHOOK — NOT RECORDED] Could not claim this delivery', {
            eventId,
            reference: event.reference,
            outcome: event.outcome,
            hint: 'Has the KoraWebhookEvent migration run? Nothing was claimed, so Kora\'s retry can still land.',
        });
        return 'FAILED';
    }

    /* ── 4. Queue ────────────────────────────────────────────────────── */

    /**
     * Handed off rather than done here.
     *
     * Applying one of these is several reads plus a ledger commit, and doing
     * that before answering Kora risks a timeout on a delivery that in fact
     * succeeded — which they then retry, which the claim above deduplicates,
     * which means the work never happens.
     *
     * The claim is already written, so this delivery is accounted for even
     * if the queue add fails: the row sits at RECEIVED and the sweeper finds
     * the payout still PROCESSING.
     */
    try {
        await generalQueue.add(SETTLE_JOB, { eventId, event });
        clog.info('Kora payout webhook queued', { eventId, outcome: event.outcome });
        return 'QUEUED';
    } catch (error) {
        await mark(eventId, 'FAILED', `Could not queue: ${(error as Error).message}`);
        clog.error('[KORA WEBHOOK — MANUAL REPLAY NEEDED] Verified but could not be queued', {
            eventId,
            reference: event.reference,
            error: (error as Error).message,
        });
        return 'FAILED';
    }
}

/* ═══════════════════════════════════════════════════════════════════════
   The worker side
   ═══════════════════════════════════════════════════════════════════════ */

/**
 * Apply a claimed delivery. Called from general.worker, not from the route.
 *
 * Add to the worker's switch:
 *
 *     case SETTLE_JOB:
 *         await settleKoraPayoutEvent(job.data);
 *         break;
 *
 * Throws nothing the worker needs to retry: the event id is already claimed,
 * so a BullMQ retry would do the work twice if it ever got past the guards,
 * and the guards would stop it. A failure here is recorded and left for a
 * person, the same way the Nuvion event handler leaves its own manual-action
 * cases.
 */
export async function settleKoraPayoutEvent(
    data: { eventId: string; event: KoraPayoutEvent },
): Promise<WebhookOutcome> {
    const { eventId, event } = data;
    try {
        const applied = await apply(event);
        await mark(eventId, applied ? 'PROCESSED' : 'IGNORED', null);
        return applied ? 'PROCESSED' : 'IGNORED';
    } catch (error) {
        await mark(eventId, 'FAILED', (error as Error).message);
        clog.error('[KORA WEBHOOK — MANUAL REPLAY NEEDED] Verified but could not be applied', {
            eventId,
            reference: event.reference,
            error: (error as Error).message,
        });
        return 'FAILED';
    }
}

/* ═══════════════════════════════════════════════════════════════════════
   Applying one
   ═══════════════════════════════════════════════════════════════════════ */

async function apply(event: KoraPayoutEvent): Promise<boolean> {
    /**
     * BOTH references, in that order.
     *
     * ⚠️ Whose reference `data.reference` is has not been confirmed. We send
     * our own on a disburse and Kora's status endpoint was measured
     * resolving on it — but their webhook sample shows `"Z78EYMAUBQ5"`,
     * which looks like one of theirs. So try ours first, then the column
     * holding the id their disburse response returned.
     *
     * Exactly what the Nuvion handler did, for exactly this reason. Once the
     * first real webhook lands, the log line below says which one matched
     * and this stops being a guess.
     */
    const tr =
        (await prisma.transferRequest.findUnique({ where: { idempotencyKey: event.reference } }))
        ?? (await prisma.transferRequest.findFirst({ where: { reference: event.reference } }));

    if (!tr) {
        clog.warn('No payout matches this webhook reference', {
            reference: event.reference,
            outcome: event.outcome,
            tried: 'idempotencyKey then reference',
        });
        return false;
    }

    clog.info('Kora webhook matched a payout', {
        transferRequestId: tr.id,
        matchedOn: tr.idempotencyKey === event.reference ? 'our idempotencyKey' : 'their reference',
        outcome: event.outcome,
    });

    if (tr.status !== 'PROCESSING') {
        /**
         * Not an error. A payout already COMPLETED or FAILED has had its
         * hold resolved, and acting again would commit or release it twice.
         * The settle functions guard this as well with a conditional update;
         * this is the cheap check before the work.
         */
        clog.info('Payout is not PROCESSING — webhook has nothing to do', {
            transferRequestId: tr.id,
            status: tr.status,
        });
        return false;
    }

    const ids = await ledgerIdsFor(tr.id, tr.idempotencyKey);
    if (!ids) {
        throw new PayoutError('INVALID_REQUEST', 'This payout has no ledger entries to settle.', {
            detail: `No VirtualTransaction with reference ${tr.idempotencyKey}`,
        });
    }

    if (event.outcome === 'FAILED') {
        await settleFailed(
            { transferRequestId: tr.id, ...ids },
            `Kora reported the transfer failed${event.event ? ` (${event.event})` : ''}`,
        );
        return true;
    }

    const quote = await prisma.payoutQuote.findUnique({ where: { transferRequestId: tr.id } });
    if (!quote) {
        throw new PayoutError('INVALID_REQUEST', 'This payout has no quote to settle against.', {
            detail: `No PayoutQuote with transferRequestId ${tr.id} — the rail and rate are unknown.`,
        });
    }

    /**
     * The webhook's own fee, which is the best figure available.
     *
     * Kora quoted 50.00 on the disburse response and settled at 53.75 — 50 ×
     * 1.075, their 7.5% VAT. The webhook fires at settlement, so `data.fee`
     * should be the settled number, and it saves a status read to get it.
     *
     * ⚠️ UNVERIFIED that it is the settled figure and not the quoted one.
     * The check is one subtraction on the first live payout: if `data.fee`
     * comes back 50.00 against a 53.75 settlement, this is the quoted figure
     * and the status endpoint is still needed for the real one.
     *
     * Amount and currency are deliberately NOT taken from here. The quote is
     * the authority on what the recipient was promised, and a provider
     * echoing a different number must not silently redefine it.
     */
    const state: PayoutResult = {
        reference: event.reference,
        status: 'SUCCESS',
        fee: event.fee,
        providerId: tr.reference,
        message: null,
    };

    if (event.currency && quote.destinationCurrency !== event.currency) {
        /**
         * The fee is denominated in the transaction currency, and
         * recordSettledFee divides it by the quote's rate to get USD. If
         * those two currencies disagree, that division is meaningless —
         * better to settle the payout with no fee recorded than to teach
         * railFee.service a number that is out by three orders of magnitude.
         */
        clog.error('Webhook currency does not match the quote — settling without a fee', {
            transferRequestId: tr.id,
            webhook: event.currency,
            quote: quote.destinationCurrency,
        });
        state.fee = null;
    }

    await settleSuccess({ transferRequestId: tr.id, ...ids }, state, {
        destinationCurrency: quote.destinationCurrency,
        networkRail: quote.networkRail,
        customerRate: quote.customerRate,
        sendAmountUsd: quote.sendAmountUsd,
    });
    return true;
}

/* ═══════════════════════════════════════════════════════════════════════
   The event log
   ═══════════════════════════════════════════════════════════════════════ */

interface RecordInput {
    eventId: string;
    eventType: string | null;
    reference: string | null;
    status: 'RECEIVED' | 'PROCESSED' | 'IGNORED' | 'FAILED' | 'REJECTED';
    payload: unknown;
    error: string | null;
}

/**
 * Insert the delivery. False means this id was already there.
 *
 * The unique violation IS the duplicate check — not a findUnique followed by
 * a create, which two concurrent deliveries of the same retry both pass.
 * P2002 is Prisma's code for a unique constraint failure.
 */
async function record(input: RecordInput): Promise<'claimed' | 'duplicate' | 'error'> {
    try {
        await prisma.koraWebhookEvent.create({
            data: {
                eventId: input.eventId,
                eventType: input.eventType,
                reference: input.reference,
                status: input.status,
                payload: (input.payload ?? {}) as never,
                error: input.error,
            },
        });
        return 'claimed';
    } catch (error) {
        // P2002 is Prisma's unique-constraint code, and the ONLY thing that
        // means "seen before". Everything else is a database problem and
        // must not be reported as a duplicate.
        if ((error as { code?: string })?.code === 'P2002') return 'duplicate';
        clog.error('Could not record a Kora webhook delivery', {
            eventId: input.eventId,
            code: (error as { code?: string })?.code,
            error: (error as Error).message,
        });
        return 'error';
    }
}

async function mark(eventId: string, status: RecordInput['status'], error: string | null): Promise<void> {
    try {
        await prisma.koraWebhookEvent.update({
            where: { eventId },
            data: { status, error, processedAt: new Date(), attempts: { increment: 1 } },
        });
    } catch (e) {
        clog.warn('Could not update a Kora webhook delivery', { eventId, error: (e as Error).message });
    }
}

/* ═══════════════════════════════════════════════════════════════════════
   Helpers
   ═══════════════════════════════════════════════════════════════════════ */

function referenceFrom(body: unknown): string | null {
    const r = (body as { data?: { reference?: unknown } } | null)?.data?.reference;
    return typeof r === 'string' && r.trim() ? r.trim() : null;
}

/**
 * The Kora adapter, reached through the registry rather than imported.
 *
 * Imported directly it would be the one `provider === 'kora'` in the service
 * layer that the port exists to prevent. Any live Kora corridor returns the
 * same adapter instance, so NGN:bank is a lookup key and not an assumption
 * about which corridor is enabled.
 */
function koraProvider() {
    try {
        return providerFor('NGN', 'bank' as DestinationKind);
    } catch {
        /**
         * Every Kora corridor is disabled or unrouted. A webhook can still
         * arrive — Kora retries for 72 hours, so one may outlive the
         * corridor being switched off — and with no adapter there is nothing
         * to verify the signature with.
         */
        clog.error('A Kora webhook arrived with no routable Kora corridor', {
            hint: 'Check PAYOUT_DISABLED and the routes table. The delivery cannot be verified.',
        });
        return null;
    }
}

/* ═══════════════════════════════════════════════════════════════════════
   Yellow Card
   ═══════════════════════════════════════════════════════════════════════ */

/**
 * A Yellow Card callback.
 *
 * ── Why this looks nothing like the Kora path above ──────────────────
 *
 * Kora signs its webhooks, so that handler verifies the signature and
 * then reads the outcome out of the body. Yellow Card documents no
 * signing scheme for callbacks — not a header, not a secret, not an
 * algorithm — which makes a callback an unauthenticated POST from the
 * internet. Anyone who learns the URL could claim any payout succeeded.
 *
 * So the body is used only to find out WHICH payout to ask about, and the
 * answer comes from GET /business/send/sequence-id/{id} over the signed
 * API. A forged callback costs one wasted lookup of a payout we already
 * own, and can never move money or mark anything complete.
 *
 * The claimed status is logged beside the confirmed one. That is the only
 * way a forged or merely stale callback ever becomes visible — if they
 * disagree, something is worth looking at.
 */
export async function handleYellowCardPayoutWebhook(body: unknown): Promise<WebhookOutcome> {
    const callback = readCallback(body);

    if (!isActionable(callback)) {
        clog.warn('yellowcard webhook names no payout', {
            providerId: callback.providerId,
            claimedStatus: callback.claimedStatus,
        });
        return 'IGNORED';
    }

    const reference = callback.reference as string;

    /**
     * Claimed FIRST, so a replay of this log shows what arrived even if
     * the lookup below throws.
     */
    clog.info('yellowcard webhook received', {
        reference,
        providerId: callback.providerId,
        claimed: callback.claimedStatus,
        note: 'claimed status is not believed; re-fetching over the signed API',
    });

    let confirmed;
    try {
        confirmed = await yellowcardProvider.status(reference);
    } catch (error) {
        /**
         * FAILED, not IGNORED. A lookup that threw leaves the payout in
         * whatever state it was, and that is a thing for a person to
         * notice rather than a callback to swallow.
         */
        clog.error('[YELLOW CARD WEBHOOK] could not confirm a payout', {
            reference,
            claimed: callback.claimedStatus,
            error: (error as Error).message,
        });
        return 'FAILED';
    }

    if (!confirmed) {
        /**
         * Yellow Card has never heard of this reference.
         *
         * Which is what a forged callback looks like — and also what a
         * callback for another partner's payout, or a mistyped URL,
         * looks like. Either way there is nothing of ours to act on.
         */
        clog.warn('yellowcard webhook names a payout Yellow Card does not have', {
            reference, providerId: callback.providerId, claimed: callback.claimedStatus,
        });
        return 'IGNORED';
    }

    if (callback.claimedStatus &&
        toPayoutStatus(callback.claimedStatus) !== confirmed.status) {
        /**
         * The body said one thing and the API says another. Stale is the
         * ordinary explanation — a callback racing a later state — but it
         * is also exactly what a forgery looks like, so it is recorded
         * rather than passed over.
         */
        clog.warn('yellowcard webhook disagrees with the API', {
            reference,
            claimed: callback.claimedStatus,
            confirmed: confirmed.status,
        });
    }

    /**
     * Only terminal states move a transfer. PROCESSING and UNKNOWN mean
     * the payout is still in flight or unreadable, and writing either
     * would be recording an absence of news as news.
     */
    if (confirmed.status !== 'SUCCESS' && confirmed.status !== 'FAILED') {
        clog.info('yellowcard payout is not terminal yet', {
            reference, status: confirmed.status,
        });
        return 'IGNORED';
    }

    try {
        const applied = await apply({
            event: 'yellowcard.payout',
            outcome: confirmed.status === 'SUCCESS' ? 'SUCCESS' : 'FAILED',
            reference,
            fee: confirmed.fee ?? null,
            amount: null,
            currency: null,
            batchReference: null,
        });
        return applied ? 'PROCESSED' : 'IGNORED';
    } catch (error) {
        clog.error('[YELLOW CARD WEBHOOK — MANUAL REPLAY NEEDED] confirmed but not applied', {
            reference,
            status: confirmed.status,
            error: (error as Error).message,
        });
        return 'FAILED';
    }
}
