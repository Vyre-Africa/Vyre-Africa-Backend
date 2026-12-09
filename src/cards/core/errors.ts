// src/cards/core/errors.ts
//
// One failure vocabulary for every provider.
//
// Without this, callers end up matching on provider error strings —
// `/wallet|insufficient/i` against a Payshiga message — and that test is a
// provider detail that has escaped into a service. Adapters translate once,
// at their own boundary, and everything above reasons about a `CardErrorCode`.

/**
 * ── Why these codes and not an HTTP status ────────────────────────────
 *
 * A status says what the wire did; these say what to DO. The split that
 * matters is not 4xx versus 5xx, it is:
 *
 *   show the user something           INVALID_REQUEST, KYC_REJECTED,
 *                                     INSUFFICIENT_FUNDS, CARD_TERMINATED
 *   retry and it may work             PROVIDER_UNAVAILABLE, RATE_LIMITED
 *   wake someone up                   BUSINESS_WALLET_SHORT, UNAUTHENTICATED
 *
 * That third group is the one worth having a vocabulary for at all. A
 * business wallet too short to pay a ₦50 KYC fee arrives as a 422 that reads
 * exactly like a validation error, and the user is told their details are
 * wrong when nothing of theirs is.
 */
export type CardErrorCode =
    /** Malformed or rejected input. The user can fix it. */
    | 'INVALID_REQUEST'
    /** The provider ran KYC and said no. `message` is user-facing. */
    | 'KYC_REJECTED'
    /** The USER's funds are short — their wallet, not ours. */
    | 'INSUFFICIENT_FUNDS'
    /**
     * OUR account cannot pay provider fees. Operational, not user-facing:
     * nothing the customer does will help, and telling them it failed because
     * of their details is a lie.
     */
    | 'BUSINESS_WALLET_SHORT'
    | 'CARD_NOT_FOUND'
    /** Terminal. No unfreeze, no retry — the card is gone. */
    | 'CARD_TERMINATED'

    /**
     * The provider says this action has already been carried out.
     *
     * Not a failure, and the distinction is load-bearing. Kora answers a
     * repeated action with 409 and documents it as "already carried out …
     * verify or query the transaction to confirm the status" — which is
     * exactly what happens when a request times out and is retried with the
     * same reference.
     *
     * So the right response is to go and fetch the thing that exists, not to
     * tell the user their request was invalid. Folded into INVALID_REQUEST it
     * would mean a successful card creation reported as a failure, which is
     * the worst of the possible readings: the card exists, is drawn against
     * the issuing float, and the user is invited to try again.
     */
    | 'ALREADY_EXISTS'

    /**
     * The credentials are valid; the ACCOUNT is not enabled for card issuing.
     *
     * Kora: "Merchant does not have access to card issuance, please contact
     * support" — a 403, which their own documentation defines as "permission
     * has not been granted to the resource", quite separately from a 401's
     * "invalid secret key … or an improperly formed authorization header".
     *
     * Its own code because the remedy has nothing to do with engineering.
     * Folded into UNAUTHENTICATED — which is where it landed first — the log
     * said "KORA REJECTED OUR CREDENTIALS, check the header" for an account
     * whose credentials were working perfectly, and the next hour goes into
     * the key instead of into an email to the provider.
     *
     * Also differs in retryability: a rejected key might start working after
     * a rotation, while an unentitled account will fail identically forever
     * until a human at the provider changes something.
     */
    | 'PROVIDER_NOT_ENTITLED'

    /* ── Raised by the service, never by an adapter ──────────────────────
       Three conditions a provider cannot tell us about, each leading
       somewhere a provider error does not.                               */

    /**
     * No provider-side cardholder for this user yet.
     *
     * Its own code because the UI response is specific and nothing else
     * produces it: send the user to the identity screen. Kora's cardholder
     * create needs a BVN, a selfie and both sides of an ID — none of which
     * Vyre holds today — so this is the common case at launch rather than an
     * edge, and folding it into INVALID_REQUEST would have the app show
     * "something was wrong with your request" to somebody who has simply not
     * been asked for their ID yet.
     */
    | 'CARDHOLDER_REQUIRED'

    /**
     * This user already holds as many cards as we allow.
     *
     * Ours, not the provider's — a product rule. User-facing and actionable:
     * they can terminate one and try again.
     */
    | 'CARD_LIMIT_REACHED'

    /**
     * The PROVIDER ACCOUNT is full. Nothing to do with this user.
     *
     * Kora permits 100 active cards until PCI DSS certification completes.
     * Card 101 fails at their API, in production, for somebody who has just
     * been told their card is on its way — so the count is checked before
     * issuing and this is what comes back instead.
     *
     * Sits with BUSINESS_WALLET_SHORT in the "wake someone up" group: the
     * user is told cards are briefly unavailable, because that is the truth,
     * and we are told the real reason.
     */
    | 'PROVIDER_CAPACITY_REACHED'
    /** Provider rejected our credentials. Never the user's problem. */
    | 'UNAUTHENTICATED'
    | 'RATE_LIMITED'
    /** Timeout, 5xx, connection refused. Safe to retry. */
    | 'PROVIDER_UNAVAILABLE'
    /**
     * The adapter could not classify it. Carries the provider's own message
     * so the gap is debuggable — and every one of these is a missing branch
     * in some adapter's error mapper.
     */
    | 'UNKNOWN';

export interface CardError {
    code: CardErrorCode;
    /**
     * Safe to show a user. Adapters must not put a provider's raw body here:
     * those leak internal ids, and on a card API they can leak worse.
     */
    message: string;
    /** The provider's own code or message, for logs only. */
    providerMessage?: string;
    httpStatus?: number;
    /** Set by the adapter when the same call is worth repeating. */
    retryable: boolean;
}

/** Codes where repeating the identical request can succeed. */
const RETRYABLE: CardErrorCode[] = ['PROVIDER_UNAVAILABLE', 'RATE_LIMITED'];

export function cardError(
    code: CardErrorCode,
    message: string,
    extra?: { providerMessage?: string; httpStatus?: number },
): CardError {
    return {
        code,
        message,
        providerMessage: extra?.providerMessage,
        httpStatus: extra?.httpStatus,
        retryable: RETRYABLE.includes(code),
    };
}

/* ═══════════════════════════════════════════════════════════════════════
   Result
   ═══════════════════════════════════════════════════════════════════════ */

/**
 * Every provider method returns one of these. Nothing in an adapter throws.
 *
 * A thrown provider error is the failure mode this replaces: it travels up
 * through whatever did not catch it and becomes a 500, which for an issuance
 * means the user sees a crash while a card may or may not have been created
 * on the provider's side. A returned error forces the caller to decide.
 */
export type Result<T> = { ok: true; value: T } | { ok: false; error: CardError };

export const ok = <T>(value: T): Result<T> => ({ ok: true, value });
export const err = <T = never>(error: CardError): Result<T> => ({ ok: false, error });

/**
 * For a method a provider does not implement.
 *
 * Reached only by calling an optional method without checking capabilities
 * first — so it is really an assertion, and the message says so rather than
 * pretending to be a runtime condition.
 */
export const unsupported = <T = never>(provider: string, operation: string): Result<T> =>
    err<T>(
        cardError(
            'INVALID_REQUEST',
            'That is not available on your card right now.',
            { providerMessage: `${provider} does not implement ${operation} — check capabilities before calling` },
        ),
    );