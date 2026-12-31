// src/payouts/providers/yellowcard/webhook.ts
//
// Yellow Card callbacks.
//
// ── The body is a doorbell, not a letter ─────────────────────────────
//
// Kora's webhooks are signed, so Kora's handler can read a status out of
// the payload and act on it. Yellow Card's documentation — the full set
// supplied on 2026-12-30 — describes no signing scheme for callbacks at
// all. No header, no secret, no algorithm.
//
// An unsigned webhook is an unauthenticated POST from the internet. Anyone
// who learns the URL can claim any payout reached any state. So nothing in
// the body is believed:
//
//   · The STATUS in the payload is ignored. Entirely.
//   · The AMOUNT is ignored.
//   · Only an identifier is read, and only to decide what to go and ask
//     about.
//
// The authoritative answer comes from GET /business/send/sequence-id/{id}
// over the signed API, which a forger cannot influence. A fake callback
// then costs one wasted lookup of a payout we already own — which is the
// worst it can do, and is a price worth paying to avoid believing a
// stranger about money.
//
// This is not a workaround for a missing feature. Even once Yellow Card
// document a signature, re-fetching is the stronger pattern: a verified
// webhook still only proves WHO sent it, not that the state it describes
// is still current by the time it is read.

import clog from '../../core/log';

export interface YcCallback {
    /** Our own reference — their `sequenceId`. */
    reference: string | null;
    /** Their payment id, for logging and support. */
    providerId: string | null;
    /**
     * What the body CLAIMED, recorded for diagnosis only.
     *
     * Never acted on. It is here so a log can show the difference between
     * what arrived and what the API confirmed — which is the only way a
     * forged or stale callback becomes visible.
     */
    claimedStatus: string | null;
}

/**
 * Pull the identifiers out of a callback, believing nothing else.
 *
 * Their send and receive payloads use the same field names, and both
 * carry `sequenceId` and `id`. Returns nulls rather than throwing: a
 * malformed body is not an exception, it is a POST we have no use for.
 */
export function readCallback(body: unknown): YcCallback {
    const b = (body ?? {}) as Record<string, unknown>;

    /**
     * Some providers nest the payload under `data` or `event`. Checked
     * because a shape we did not expect would otherwise read as an empty
     * callback, which looks identical to a hostile one.
     */
    const inner = (b.data ?? b.payload ?? b) as Record<string, unknown>;

    const str = (v: unknown): string | null => {
        if (typeof v === 'string' && v.trim()) return v.trim();
        if (typeof v === 'number') return String(v);
        return null;
    };

    return {
        reference: str(inner.sequenceId) ?? str(b.sequenceId),
        providerId: str(inner.id) ?? str(b.id),
        claimedStatus: str(inner.status) ?? str(b.status),
    };
}

/**
 * Is this callback worth acting on?
 *
 * Only that it names something we can look up. Not whether the claimed
 * status is interesting — deciding that from the body would be believing
 * it, and an attacker would simply claim an interesting one.
 */
export function isActionable(callback: YcCallback): boolean {
    return Boolean(callback.reference);
}

/**
 * Yellow Card webhooks are never verified, and this says so out loud.
 *
 * Returning `false` rather than `true` matters: a caller that treats
 * unverified-but-accepted the same as verified has learned nothing from
 * the distinction. Any handler reading this must re-fetch.
 */
export function verifyYellowCardWebhook(): boolean {
    clog.warn('yellowcard webhook cannot be verified', {
        detail:
            'No signing scheme is documented for Yellow Card callbacks. The body is used ' +
            'only to identify a payout; its status is re-fetched over the signed API.',
    });
    return false;
}
