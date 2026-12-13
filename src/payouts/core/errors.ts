// src/payouts/core/errors.ts
//
// ── Codes are split by what the CALLER should DO ─────────────────────
//
// Not by what went wrong. "Payout failed" is true of all of these and
// useful for none: the difference that matters is whether to retry, ask the
// user to fix something, email the provider, or stop and alert a human.
// Grouping by cause instead produces a switch statement that cannot decide
// anything, which is how a retry loop ends up hammering a 422.

export type PayoutErrorCode =
    /** The payload was wrong. Retrying it unchanged cannot work. */
    | 'INVALID_REQUEST'

    /**
     * The destination does not exist — an unrecognised bank code, or a
     * network the provider does not support. The user has to change
     * something; this is not transient.
     */
    | 'INVALID_DESTINATION'

    /**
     * Validated, looked up, and the answer is no: name enquiry against an
     * account that does not exist. Distinct from INVALID_DESTINATION
     * because the BANK was fine and only the account was not.
     */
    | 'NOT_FOUND_AT_PROVIDER'

    /**
     * This reference was already used. Do NOT retry — that is the whole
     * point of the reference. Treat it as "the first attempt may have
     * worked" and reconcile rather than resend.
     */
    | 'DUPLICATE_REFERENCE'

    /** Not enough in VYRE's payout float. Fund it; the request was valid. */
    | 'INSUFFICIENT_FLOAT'

    /**
     * Not enough in the CUSTOMER's balance.
     *
     * Split out from INSUFFICIENT_FLOAT, which it was sharing, because the
     * two need opposite handling and opposite HTTP statuses. Vyre's float
     * being short is an operations problem the customer cannot act on — 503,
     * try later. The customer's balance being short is theirs to fix — 422,
     * top up. One code for both told a customer with $10 who tried to send
     * $30 that the service was unavailable.
     */
    | 'INSUFFICIENT_BALANCE'

    /**
     * The key is missing or genuinely rejected. Names WHICH key in its
     * message, because Kora uses two and they fail identically from outside.
     *
     * Reserved for a real credential problem. Kora answers 401 for three
     * different things and only one of them is this — see the two below.
     */
    | 'PROVIDER_CREDENTIALS'

    /**
     * A 401 that is NOT about the key.
     *
     * ── Why this is one code and not two ─────────────────────────────
     *
     * Kora returns at least two messages here and they do not mean
     * different things reliably:
     *
     *   "Please whitelist your IP Address to continue"
     *   "You are not authorized to access this resource"
     *
     * The second was first seen on a valid payload from a whitelisted
     * machine and read as an account-level permission problem — which
     * produced an email to Kora asking them to enable payouts. The actual
     * cause was a rotated laptop IP. Payouts had been enabled all along.
     *
     * So the message does not identify the cause, and a code that claims
     * it does sends people to the wrong place. One code, and a message
     * that names both checks in the order worth doing them: the IP is
     * self-serviceable and by far the more common, so it goes first.
     *
     * 403 is different and stays separate — PROVIDER_NOT_ENTITLED. Kora's
     * "Merchant does not have access to card issuance, please contact
     * support" names the capability and leaves no ambiguity.
     */
    | 'PROVIDER_UNAUTHORIZED'

    /**
     * The account is not enabled for this operation. A 403. The fix is an
     * email to the provider, not an env var — and this must never surface
     * to the client as a 401, or the app's interceptor signs the user out
     * over somebody else's account configuration.
     */
    | 'PROVIDER_NOT_ENTITLED'

    /** A path that does not exist. Ours to fix, and never the user's fault. */
    | 'PROVIDER_PATH'

    | 'PROVIDER_RATE_LIMIT'

    /** Transient. Safe to retry with the SAME reference. */
    | 'PROVIDER_UNAVAILABLE';

export interface PayoutErrorMeta {
    /**
     * OUR response status, where a thrower needs to force one. Rarely set.
     *
     * Do NOT put a provider's status here — that is `providerStatus`. The
     * controller honours this field over the STATUS[] table, so a provider's
     * code placed here becomes the answer we give the client. A Kora 401 got
     * here once and was returned as HTTP 401, which the mobile client reads as
     * a dead session: the user was told to sign in again because our egress IP
     * was not on Kora's allowlist.
     */
    httpStatus?: number;

    /**
     * The status the PROVIDER returned. Diagnostic only — never our answer.
     */
    providerStatus?: number;

    /** Flattened per-field validation detail, where the provider gave any. */
    detail?: string;
}

export class PayoutError extends Error {
    readonly code: PayoutErrorCode;
    readonly meta: PayoutErrorMeta;

    constructor(code: PayoutErrorCode, message: string, meta: PayoutErrorMeta = {}) {
        super(message);
        this.name = 'PayoutError';
        this.code = code;
        this.meta = meta;
    }
}

/**
 * Whether retrying with the same reference is safe.
 *
 * DUPLICATE_REFERENCE is deliberately NOT retryable: it means a previous
 * attempt reached the provider, so resending risks paying twice. It needs
 * reconciliation, which is a different action from a retry.
 */
export function isRetryable(code: PayoutErrorCode): boolean {
    return code === 'PROVIDER_UNAVAILABLE' || code === 'PROVIDER_RATE_LIMIT';
}
