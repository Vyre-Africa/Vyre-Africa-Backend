// src/cards/webhook/handler.ts
//
// One endpoint shape for every provider.
//
// The provider comes from the URL — /webhook/cards/kora — which is how a
// provider dashboard is configured anyway, and it means the handler never has
// to guess whose payload this is from its contents. Adding a provider adds a
// URL and nothing else.
//
// ── The order of operations, and why it is this order ─────────────────
//
//   1. verify the signature over the RAW bytes
//   2. store the payload, claiming the event id
//   3. parse it into our vocabulary
//   4. apply it
//
// Storing before applying is what makes every later step recoverable. An
// event we cannot parse, cannot match to a card, or fail to apply is still on
// disk in full — so it can be replayed once the reason is fixed, rather than
// being gone because a handler returned early.
//
// Same discipline as the Didit webhook handler in this codebase, for the same
// reason: a dropped delivery is a balance that is quietly wrong.

import { createHash } from 'crypto';
import type { Request, Response } from 'express';
import clog from '../core/log';
import prisma from '../../config/prisma.client';
import { getProvider, registeredProviders } from '../core/registry';
import type { ProviderName } from '../core/types';
import { processStoredWebhook, type ProcessOutcome } from './process';


export async function handleCardWebhook(req: Request, res: Response): Promise<void> {
    const name = String(req.params.provider ?? '').toLowerCase() as ProviderName;

    if (!registeredProviders().includes(name)) {
        // 404 rather than 400: an unregistered provider means either a typo in
        // somebody's dashboard or a scan, and neither deserves a description
        // of what this endpoint wanted.
        clog.warn('Card webhook for an unknown provider', { provider: req.params.provider });
        res.status(404).json({ received: false });
        return;
    }

    const provider = getProvider(name);

    /**
     * The raw bytes. express.raw() must be mounted on this route ahead of any
     * global express.json(), exactly as the Didit webhook is.
     *
     * A signature is computed over bytes, and JSON.parse followed by
     * JSON.stringify does not reproduce them — key order, whitespace and
     * number formatting all differ. If `req.body` is not a Buffer here, the
     * route is misconfigured and every delivery will fail verification, so it
     * is worth saying so rather than failing them silently.
     */
    if (!Buffer.isBuffer(req.body)) {
        clog.error(
            'Card webhook route is missing express.raw() — mount it BEFORE express.json()',
            { provider: name },
        );
        res.status(500).json({ received: false });
        return;
    }

    const raw: Buffer = req.body;

    /* ── 1. Signature ─────────────────────────────────────────────── */

    const verification = provider.verifyWebhook(raw, req.headers);

    if (!verification.valid) {
        if (provider.capabilities.hasSignedWebhooks) {
            /**
             * Fails closed. These endpoints credit and debit real money, so
             * an unverifiable delivery is refused.
             *
             * Recorded rather than discarded, because a RUN of these is
             * information: either the signing scheme is not what we think —
             * Kora's is documented for their other webhooks and not for
             * cards, so this is a live question — or somebody has found the
             * URL. Both are worth being able to see.
             */
            clog.error('Card webhook signature REJECTED', {
                provider: name,
                reason: verification.reason,
            });

            await storeRejected(name, raw, verification.reason, req.headers);
            res.status(401).json({ received: false });
            return;
        }

        /**
         * An unsigned provider. Degraded, and handled rather than trusted.
         *
         * With no signature, the body is a HINT about which card to look at
         * and never a source of amounts — anybody who learns the URL could
         * post one. So the event is stored, the card is re-read from the
         * provider's API, and nothing from the request body reaches a
         * balance. See `hasSignedWebhooks` in core/capabilities.ts.
         *
         * Not the live path: Kora declares signed webhooks. This exists so
         * that registering a provider without signing degrades honestly
         * instead of accepting forged credits.
         */
        clog.warn('Card webhook from an unsigned provider — treating as a hint only', {
            provider: name,
            reason: verification.reason,
        });
    }

    /* ── 2. Parse the envelope ────────────────────────────────────── */

    let body: unknown;
    try {
        body = JSON.parse(raw.toString('utf8'));
    } catch {
        clog.error('Card webhook body was not JSON', { provider: name, bytes: raw.length });
        // 400, because a retry of the same bytes will fail the same way.
        res.status(400).json({ received: false });
        return;
    }

    const event = provider.parseWebhook(body);

    /* ── 3. Claim the delivery ────────────────────────────────────── */

    /**
     * The id we deduplicate on.
     *
     * Where parsing produced nothing there is no canonical event id, so the
     * row is stored unkeyed with a reference derived from the payload's own
     * delivery id if it has one. Never from a clock: an id built from
     * Date.now() makes every retry look new and defeats the table, which is
     * a bug this codebase has already found and fixed once.
     */
    const eventId = event?.eventId ?? deliveryIdOf(body);

    const claim = await claimDelivery(name, eventId, body, event);

    if (claim.outcome === 'duplicate') {
        /**
         * Already seen. Enforced by the database rather than by a
         * check-then-write, because two concurrent retries of the same
         * delivery would both pass a check. 200, so the provider stops
         * resending.
         */
        clog.info('Card webhook already processed — ignoring the retry', {
            provider: name,
            eventId,
        });
        res.status(200).json({ received: true, duplicate: true });
        return;
    }

    if (claim.outcome === 'unavailable') {
        /**
         * Our database, not the payload. Nothing is stored, so this is the one
         * failure where a provider retry is exactly what we want — and the
         * only path in this handler that answers 500.
         */
        clog.error('Could not store card webhook', {
            provider: name,
            eventId,
            error: claim.error,
        });
        res.status(500).json({ received: false });
        return;
    }

    /* ── 4. Respond, then apply ───────────────────────────────────── */

    /**
     * Everything from here answers 200.
     *
     * The payload is on disk and the delivery is claimed, so a retry would be
     * deduplicated and could not reprocess it — which means asking for one
     * would lose the event rather than save it. Replay is ours to do, from
     * the rows this table keeps, and the (status, receivedAt) index exists
     * for exactly that sweep.
     *
     * The alternative — delete the claim and return 500 — hands control of
     * retries to the provider and turns one unparseable event into a storm
     * against an endpoint that writes to the database.
     */
    res.status(200).json({ received: true });

    /**
     * ── Handed off, not awaited ──────────────────────────────────────
     *
     * The response is already sent, so nothing after this point can affect
     * what the provider sees. Applying the event inline here worked, but it
     * held the request's context open while it talked to the database and
     * sometimes to the provider's API — and a deploy or a scale-down during
     * that window loses the work silently.
     *
     * The queue is durable, retried and observable, which is the same reason
     * the Didit, Contro and Nuvion webhooks in this codebase hand off rather
     * than process. The difference here is the ORDER: those enqueue before
     * responding, which is right for them. It would be wrong here, because
     * this endpoint claims the event id first — so a failed enqueue
     * answered with 500 would be retried by the provider, deduplicated by
     * our own claim, and the event would never be processed at all. Answering
     * first and sweeping stale rows later cannot lose an event.
     */
    void handOff(claim.id, name, verification.valid);
}

/**
 * Queue if we can, `setImmediate` if we cannot.
 *
 * The fallback is not decoration. A queue that is unreachable — Redis
 * restarting, a worker not yet deployed — would otherwise leave the row at
 * RECEIVED until the replay sweep noticed it, which is minutes of a card
 * showing a stale balance for no good reason. Processing in-process is worse
 * than the queue and far better than waiting.
 *
 * Either way the row is the source of truth, so neither path can apply an
 * event twice: `processStoredWebhook` checks the row's status first.
 */
async function handOff(rowId: string, provider: ProviderName, trusted: boolean): Promise<void> {
    try {
        const { generalQueue } = await import('../../workers/general.worker');

        await generalQueue.add(
            CARD_WEBHOOK_JOB,
            { rowId, trusted },
            {
                // The queue retries the JOB; our attempt counter and the
                // replay sweep are the longer-horizon net. A few fast
                // retries here cover a transient database error without
                // waiting for the next sweep.
                attempts: 3,
                backoff: { type: 'exponential', delay: 2000 },
                removeOnComplete: true,
            },
        );
        return;
    } catch (e: unknown) {
        clog.error('Could not enqueue a card webhook — processing in-process instead', {
            provider,
            rowId,
            error: (e as Error)?.message,
        });
    }

    // Deliberately not awaited by the caller: the response has already gone,
    // and setImmediate lets this run after the current tick rather than
    // inside the request's own frame.
    setImmediate(() => {
        void processStoredWebhook(rowId, { trusted }).catch((e: unknown) => {
            clog.error('In-process card webhook handling threw', {
                rowId,
                error: (e as Error)?.message,
            });
        });
    });
}

/**
 * The job name, exported so the worker and this file cannot disagree about
 * it — a mismatch would enqueue jobs nothing ever picks up, and the only
 * symptom would be rows sitting at RECEIVED.
 */
export const CARD_WEBHOOK_JOB = 'Card_Webhook';

/**
 * The worker side. Register this against the queue that handles
 * CARD_WEBHOOK_JOB:
 *
 *   if (job.name === CARD_WEBHOOK_JOB) {
 *       await handleCardWebhookJob(job.data);
 *   }
 */
export async function handleCardWebhookJob(data: {
    rowId: string;
    trusted?: boolean;
}): Promise<ProcessOutcome> {
    return processStoredWebhook(data.rowId, { trusted: data.trusted });
}

/* ═══════════════════════════════════════════════════════════════════════
   Helpers
   ═══════════════════════════════════════════════════════════════════════ */

/**
 * Store the payload and claim its event id, in one write.
 *
 * Three outcomes rather than a boolean and a throw, because the three lead to
 * three different HTTP answers and the handler should be able to see that at
 * a glance. A `try` around the assignment in the handler itself would also
 * leave the claim possibly-null for the rest of the function, which it is not.
 */
type Claim =
    | { outcome: 'claimed'; id: string }
    | { outcome: 'duplicate' }
    | { outcome: 'unavailable'; error?: string };

async function claimDelivery(
    provider: ProviderName,
    eventId: string,
    body: unknown,
    event: { type: string; providerCardId: string } | null,
): Promise<Claim> {
    try {
        const row = await prisma.cardWebhookEvent.create({
            data: {
                provider,
                eventId,
                eventType: event?.type ?? null,
                providerCardId: event?.providerCardId ?? null,
                payload: body as object,
                status: 'RECEIVED',
            },
            select: { id: true },
        });
        return { outcome: 'claimed', id: row.id };
    } catch (e: unknown) {
        // P2002 is Prisma's unique violation — here, (provider, eventId).
        if ((e as { code?: string })?.code === 'P2002') return { outcome: 'duplicate' };
        return { outcome: 'unavailable', error: (e as Error)?.message };
    }
}



/**
 * Headers that might carry a signature, for a delivery we could not verify.
 *
 * ── Why this exists ───────────────────────────────────────────────────
 *
 * Kora's card documentation never states a webhook signing scheme. Ours is
 * their documented convention for other webhooks, applied on the assumption
 * it holds here, and it fails closed — so the FIRST real delivery is very
 * likely to be rejected.
 *
 * Without the headers, a rejected row says only "signature_mismatch", which
 * is the one fact already known. With them, the scheme is readable off a
 * single delivery: the header's NAME narrows it immediately, and its length
 * says which algorithm (64 hex characters is SHA-256, 40 is SHA-1, 44 with a
 * trailing `=` is base64).
 *
 * ── What is deliberately not captured ─────────────────────────────────
 *
 * Only header NAMES matching a signature-ish pattern, and for the value only
 * its length and shape — never the value itself. A signature is a MAC over a
 * body, so it is not a credential on its own, but it is also not something
 * worth writing into a table to no purpose. `authorization` and `cookie` are
 * excluded outright: a provider sending a shared secret in a header we then
 * stored would turn this row into the leak.
 */
const SIGNATURE_ISH = /sign|hash|hmac|digest|korapay|checksum|token/i;
const NEVER_CAPTURE = /^(authorization|cookie|proxy-authorization)$/i;

function signatureHeaderShapes(
    headers: Record<string, string | string[] | undefined>,
): Record<string, string> {
    const out: Record<string, string> = {};

    for (const [name, value] of Object.entries(headers)) {
        if (NEVER_CAPTURE.test(name) || !SIGNATURE_ISH.test(name)) continue;

        const v = Array.isArray(value) ? value[0] : value;
        if (typeof v !== 'string') continue;

        const hex = /^[0-9a-f]+$/i.test(v);
        const b64 = /^[A-Za-z0-9+/]+={0,2}$/.test(v) && v.includes('=');

        out[name] = `len=${v.length} ${hex ? 'hex' : b64 ? 'base64' : 'other'}`;
    }

    return out;
}

/**
 * A rejected delivery, stored without claiming an event id.
 *
 * The body is not trusted — the signature did not verify — so nothing is read
 * out of it beyond enough to tell two forgeries apart. A hash of the bytes
 * does that: it keeps a flood of identical probes to one row while a genuine
 * run of distinct failures stays visible as distinct rows.
 */
async function storeRejected(
    provider: ProviderName,
    raw: Buffer,
    reason?: string,
    headers?: Record<string, string | string[] | undefined>,
): Promise<void> {
    const digest = createHash('sha256').update(raw).digest('hex').slice(0, 32);
    const shapes = headers ? signatureHeaderShapes(headers) : {};

    if (Object.keys(shapes).length) {
        clog.error('Rejected webhook carried these signature-shaped headers', {
            provider,
            headers: shapes,
            hint: '64 hex = sha256, 40 hex = sha1. Match the name against verifyKoraWebhook.',
        });
    } else {
        clog.error(
            'Rejected webhook carried NO signature-shaped header. Either the provider does ' +
                'not sign, or the header name is one this pattern misses.',
            { provider },
        );
    }

    await prisma.cardWebhookEvent
        .create({
            data: {
                provider,
                eventId: `rejected_${digest}`,
                status: 'REJECTED',
                error: reason ?? 'signature_invalid',
                // Stored as a string, not parsed. An unverified body is not
                // something to hand to JSON.parse and then treat as an object.
                payload: {
                    unverified: raw.toString('utf8').slice(0, 4000),
                    // Shapes, not values. See the note above.
                    signatureHeaders: shapes,
                },
                processedAt: new Date(),
            },
        })
        .catch(() => undefined); // A repeat probe collides on the digest. Fine.
}

/**
 * A delivery id for a payload we could not parse into an event.
 *
 * Tries the fields providers actually use, then falls back to a hash of the
 * body. The hash is deterministic, which is the property that matters: a
 * retry of the same unparseable payload must collide with the row already
 * stored rather than adding another.
 */
function deliveryIdOf(body: unknown): string {
    const b = body as { data?: Record<string, unknown>; id?: unknown } | undefined;
    const candidate = b?.data?.reference ?? b?.data?.id ?? b?.id;

    if (typeof candidate === 'string' && candidate) return candidate;

    const digest = createHash('sha256').update(JSON.stringify(body ?? null)).digest('hex');
    return `unparsed_${digest.slice(0, 32)}`;
}

/* ═══════════════════════════════════════════════════════════════════════
   Mounting
   ═══════════════════════════════════════════════════════════════════════

   This block said /webhookS/cards (plural) until it was caught. The rest of
   this app mounts /api/v1/webhook/<provider>, singular, and cards.routes.ts
   registers the singular form. Following the old plural here would have put
   a URL into Kora's dashboard that 404s — and a webhook endpoint that is
   never called looks identical to a provider that is not sending anything.

   Two pieces, because express.raw() is mounted by PATH in app.ts while the
   route itself lives on the shared router in routes/index.ts:

   // app.ts — BEFORE app.use(express.json()). The raw body is the signed
   // artefact, and a global json parser consumes the stream first; the
   // re-serialised object differs by key order and whitespace, so every
   // delivery would fail verification.
   app.use('/api/v1/webhook/cards', express.raw({ type: '* / *', limit: '10mb' }));

   // routes/index.ts — no auth middleware. The signature IS the auth.
   import { handleCardWebhook } from '../cards/webhook/handler';
   router.post('/webhook/cards/:provider', handleCardWebhook);

   The dashboard URL for Kora is then
   https://<your-host>/api/v1/webhook/cards/kora

   `type: '* / *'` (without the spaces) rather than 'application/json',
   because a provider sending text/plain or no Content-Type at all would
   otherwise arrive as an empty object and fail verification for a reason
   nobody would find quickly.
   ══════════════════════════════════════════════════════════════════════ */