// src/payouts/providers/kora/webhook.ts
//
// Verifying and reading Kora's payout webhooks.
//
// Source: Kora's webhook documentation, 25 Sep 2026. That makes the signing
// scheme authoritative where it was previously unknown — and the handler can
// stop failing closed.
//
// ── TWO THINGS IN THAT DOCUMENT CHANGE HOW THIS IS WRITTEN ───────────
//
// 1. THE SIGNATURE COVERS ONLY `data`. Not the raw body, not `event`.
//
//    Their own sample is explicit:
//        createHmac('sha256', secretKey).update(JSON.stringify(req.body.data))
//
//    So `event` is UNSIGNED. Anyone who has seen one valid webhook holds a
//    `data` object with a correct signature, and can resend it under any
//    `event` string they like — `transfer.failed` becomes `transfer.success`
//    and the signature still verifies.
//
//    Which is why nothing here branches on `event`. The outcome is taken
//    from `data.status`, which is inside the signed object, and `event` is
//    treated as an unverified hint. Where the two disagree the delivery is
//    REJECTED rather than resolved, because a mismatch is either tampering
//    or a provider bug and neither should be guessed at.
//
// 2. THE SIGNATURE IS OVER RE-SERIALIZED JSON, not over the bytes received.
//
//    Unusual, and it means the raw body cannot be verified directly: the
//    payload must be parsed and `data` stringified again. The usual
//    "always verify raw bytes" advice does not apply, and an
//    `express.raw()` body here would have to be parsed anyway.
//
//    It also makes verification sensitive to how numbers re-serialize.
//    Their PHP sample sets `serialize_precision = -1` specifically to
//    "ensure that the precision for the amount field is maintained" — so
//    this is a known fragility on their side, not a theoretical one. Node
//    is safe: V8's JSON.stringify emits the shortest round-tripping form,
//    so 150.99 stays "150.99". No other runtime assumption is made here.

import crypto from 'crypto';
import config from '../../../config/env.config';
import { PayoutError } from '../../core/errors';

/** The header Kora signs with. */
export const KORA_SIGNATURE_HEADER = 'x-korapay-signature';

/**
 * The signing key, read at CALL time rather than at import.
 *
 * It was `const SECRET = ...` at module scope, which has two problems. The
 * small one is that the value freezes at first import, so nothing can change
 * it afterwards — a test cannot supply one, and a config reload would not be
 * seen. The real one is that a module-scope read makes the failure silent and
 * early: the module captures `''` if the env var was not set at boot, and
 * every webhook from then on is rejected by a module that looks fine.
 *
 * Read per call, a missing key throws where it can be reported.
 */
function signingKey(): string {
    /**
     * KORA_WEBHOOK_SECRET first, falling back to the API secret key.
     *
     * Not a guess — exactly what cards/providers/kora/events.ts:187 already
     * does, and consistency matters here more than my own reading of the
     * docs. Kora's webhook documentation says the signature is an HMAC over
     * the `data` object using "your secret key", which is why the fallback
     * is the right default. But if someone sets KORA_WEBHOOK_SECRET because
     * the card webhooks need it, a payout handler that ignored it would
     * verify with a different key than the card handler and reject every
     * delivery, with the two halves of the same integration disagreeing.
     */
    return (config.kora.KORA_WEBHOOK_SECRET || config.kora.KORA_SECRET_KEY || '').trim();
}

/* ═══════════════════════════════════════════════════════════════════════
   Verification
   ═══════════════════════════════════════════════════════════════════════ */

/**
 * True when this delivery really came from Kora.
 *
 * Takes the PARSED body, because the signature is over `JSON.stringify` of
 * its `data` member rather than over the bytes.
 *
 * Returns false rather than throwing for anything that fails to verify,
 * including a missing header or a missing `data` — a caller should treat all
 * of those the same way, which is to record the attempt and do nothing.
 * A missing SECRET is the one exception: that is our misconfiguration, not
 * a bad request, and silently rejecting every webhook because an env var is
 * unset is how a payout queue stops moving with nothing to show why.
 */
export function verifyKoraWebhook(body: unknown, signature: string | undefined): boolean {
    const SECRET = signingKey();
    if (!SECRET) {
        throw new PayoutError('PROVIDER_CREDENTIALS', 'Cannot verify Kora webhooks.', {
            detail: 'KORA_SECRET_KEY is not set, and it is the webhook signing key as well as the API key.',
        });
    }

    if (!signature) return false;

    const data = (body as { data?: unknown } | null)?.data;
    if (data === undefined || data === null) return false;

    const expected = crypto
        .createHmac('sha256', SECRET)
        .update(JSON.stringify(data))
        .digest('hex');

    /**
     * Constant-time, and length-checked first.
     *
     * `timingSafeEqual` THROWS on a length mismatch rather than returning
     * false, so a short or truncated header would crash the handler and
     * return a 500 — which Kora reads as a failed delivery and retries for
     * 72 hours. The length check is what keeps a malformed header a quiet
     * rejection.
     */
    const a = Buffer.from(expected, 'utf8');
    const b = Buffer.from(signature.trim(), 'utf8');
    if (a.length !== b.length) return false;
    return crypto.timingSafeEqual(a, b);
}

/* ═══════════════════════════════════════════════════════════════════════
   Reading the payload
   ═══════════════════════════════════════════════════════════════════════ */

export type KoraWebhookOutcome = 'SUCCESS' | 'FAILED';

export interface KoraPayoutEvent {
    /** The unverified `event` string, kept for the record only. */
    event: string;
    /**
     * The outcome, taken from `data.status` — the signed field.
     * See the header of this file for why not from `event`.
     */
    outcome: KoraWebhookOutcome;
    /**
     * Kora's `data.reference`.
     *
     * ⚠️ WHOSE REFERENCE THIS IS HAS NOT BEEN CONFIRMED. On a payout we
     * supply our own reference and Kora identifies the transfer by it — the
     * status endpoint was measured resolving on ours. But their webhook
     * sample shows `"Z78EYMAUBQ5"`, which looks like one of theirs.
     *
     * So the caller must try BOTH: our `idempotencyKey` first, then the
     * `reference` column where the disburse response's id was stored. That
     * is what the Nuvion handler did, for the same reason.
     */
    reference: string;
    /** `data.fee`, in the transaction currency, as a decimal string. */
    fee: string | null;
    /** `data.amount`, in the transaction currency, as a decimal string. */
    amount: string | null;
    currency: string | null;
    /** Payout webhooks carry this when the transfer was part of a batch. */
    batchReference: string | null;
}

/**
 * The event families Kora sends to one URL.
 *
 * `transfer.*` is a payout. `charge.*` is a pay-in — which will matter for
 * funding the USD pot from stablecoins, and is deliberately NOT handled
 * here: a pay-in credits treasury rather than resolving a customer payout,
 * and routing it through this path would look for a TransferRequest that
 * does not exist. `refund.*` likewise.
 */
export function isPayoutEvent(event: unknown): boolean {
    return typeof event === 'string' && event.startsWith('transfer.');
}

/**
 * A stable identity for one delivery, for the dedupe index.
 *
 * ── Derived, because Kora sends no event id ──────────────────────────
 *
 * Their payout payload is `{ event, data: { fee, amount, status, currency,
 * reference } }` and there is no per-delivery id anywhere in it. So one has
 * to be built, and it is built from the outcome and the reference.
 *
 * NEVER from a clock. An id containing Date.now() makes every retry look
 * new and defeats the whole table — a bug this codebase has already found
 * and fixed once, in the Didit handler, and the schema says so on
 * CardWebhookEvent.eventId.
 *
 * The outcome is part of the key rather than the reference alone, because
 * one transfer can legitimately produce a failure after a success (a
 * reversal), and keying on the reference alone would silently drop the
 * second — the customer would see the payout succeed and never see it come
 * back.
 */
export function koraEventId(outcome: KoraWebhookOutcome, reference: string): string {
    return `transfer.${outcome.toLowerCase()}:${reference}`;
}

/**
 * Pull the payout event out of a verified body.
 *
 * Returns null when this is not a payout event at all. Throws when it is one
 * but cannot be trusted — see the `event` / `data.status` disagreement below.
 */
export function parseKoraPayoutEvent(body: unknown): KoraPayoutEvent | null {
    const b = body as { event?: unknown; data?: Record<string, unknown> } | null;
    if (!b || !isPayoutEvent(b.event)) return null;

    const data = b.data;
    if (!data || typeof data !== 'object') return null;

    const reference = typeof data.reference === 'string' ? data.reference.trim() : '';
    if (!reference) {
        throw new PayoutError('INVALID_REQUEST', 'A Kora payout webhook arrived with no reference.', {
            detail: 'data.reference is the only handle on which transfer this is about.',
        });
    }

    const status = typeof data.status === 'string' ? data.status.trim().toLowerCase() : '';

    let outcome: KoraWebhookOutcome;
    if (status === 'success') outcome = 'SUCCESS';
    else if (status === 'failed') outcome = 'FAILED';
    else {
        /**
         * Their table says `data.status` is "success or failed" and nothing
         * else. An unknown third value is not something to map onto either —
         * mapping it to failure would release funds on a status we do not
         * understand.
         */
        throw new PayoutError('INVALID_REQUEST', 'A Kora payout webhook carried an unknown status.', {
            detail: `data.status was "${String(data.status)}", expected "success" or "failed".`,
        });
    }

    /**
     * The two must agree, and they are not equally trustworthy.
     *
     * `data.status` is inside the signed object; `event` is not. So a
     * disagreement means the unsigned half was changed in flight — exactly
     * the attack the signature-covers-only-`data` design permits. Refusing
     * is the only safe answer: there is no way to tell which half is the
     * forgery, and picking one is picking whether to pay out.
     */
    const eventSaysSuccess = b.event === 'transfer.success';
    if (eventSaysSuccess !== (outcome === 'SUCCESS')) {
        throw new PayoutError('INVALID_REQUEST', 'A Kora payout webhook contradicted itself.', {
            detail:
                `event "${String(b.event)}" disagrees with the signed data.status "${status}". `
                + 'The signature covers data only, so a mismatch means the unsigned event field was altered.',
        });
    }

    return {
        event: String(b.event),
        outcome,
        reference,
        fee: numericString(data.fee),
        amount: numericString(data.amount),
        currency: typeof data.currency === 'string' ? data.currency.trim().toUpperCase() : null,
        batchReference: typeof data.batch_reference === 'string' ? data.batch_reference : null,
    };
}

/**
 * A JSON number to a decimal string, keeping a real zero.
 *
 * `String(value)` on a number, not arithmetic: `data.fee` of 0 is confirmed
 * real elsewhere in this codebase (a book transfer measured at exactly 0),
 * and a truthy check would turn it into null. The Nuvion client has the same
 * note on `toMajor` for the same reason.
 *
 * Kora sends MAJOR units in webhooks — the sample shows `150.99` NGN, not
 * 15099 — unlike Nuvion, which sent minor units everywhere.
 */
function numericString(value: unknown): string | null {
    if (value === null || value === undefined) return null;
    if (typeof value === 'number') return Number.isFinite(value) ? String(value) : null;
    if (typeof value === 'string' && value.trim() !== '') return value.trim();
    return null;
}
