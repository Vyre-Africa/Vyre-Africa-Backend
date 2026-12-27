/**
 * ═══════════════════════════════════════════════════════════════════════
 *  What went wrong, and whether it may be retried
 * ═══════════════════════════════════════════════════════════════════════
 *
 * Pure: no SDK import, no network. The SDK's error classes are recognised
 * structurally rather than with `instanceof`, because importing them would
 * drag the ESM-only module into every file that handles an error — and
 * because `instanceof` across a dynamically imported module is fragile
 * anyway.
 *
 * The retry question is the one that matters. A wrong answer here either
 * strands a transfer or sends it twice, and on the sweep path a false
 * "this failed, try again" is how money moves twice.
 */

export type SmartWalletErrorCode =
    /** The chain has no Smart Wallets path at all — XRP, or a typo. Ours. */
    | 'CHAIN_UNSUPPORTED'

    /** No Tatum client or no wallet for this user yet. Provision first. */
    | 'NO_WALLET'

    /**
     * A share should exist and does not. The wallet cannot sign and cannot
     * be recovered without a backup. This is the loudest code in the set:
     * it means funds may be reachable by nobody.
     */
    | 'SHARE_MISSING'

    /**
     * Signing was refused because no backup exists. Not a failure of the
     * request — a deliberate gate. A wallet that can hold funds but cannot
     * be recovered should not be put to work.
     */
    | 'BACKUP_MISSING'

    /** The wallet cannot cover the amount plus its fee. The user's problem. */
    | 'INSUFFICIENT_FUNDS'

    /**
     * Gas sponsorship could not pay. Distinct from INSUFFICIENT_FUNDS
     * because the wallet is fine and WE are the ones out of credit — an
     * operational alert, not a user-facing error.
     */
    | 'SPONSORSHIP_EXHAUSTED'

    /** Bad or expired API key, or a client token used for a custodian call. */
    | 'PROVIDER_UNAUTHORIZED'

    /** A feature not enabled for this environment. Needs Tatum, not code. */
    | 'PROVIDER_NOT_ENTITLED'

    /**
     * No response: fetch itself failed, or a 5xx. ⚠️ A send that ends here
     * MAY STILL HAVE BEEN EXECUTED. Retryable only with the same idempotency
     * reference, never with a fresh one.
     */
    | 'PROVIDER_UNAVAILABLE'

    /** Rate limited. Retryable after a delay. */
    | 'PROVIDER_RATE_LIMIT'

    /** Our own idempotency guard tripped. Never a reason to send again. */
    | 'DUPLICATE_REFERENCE'

    /** Malformed request, wrong curve's share, unknown chain value. Ours. */
    /**
     * Another process holds this user's provisioning lock.
     *
     * NOT a failure to provision, and emphatically not a reason to carry on
     * without the lock: createClient at Tatum cannot be undone, so a second
     * caller proceeding would strand a client permanently. The right
     * response is to wait and re-read, by which point the other process has
     * very likely finished the work.
     */
    | 'PROVISION_IN_PROGRESS'

    | 'INVALID_REQUEST';

export class SmartWalletError extends Error {
    constructor(
        readonly code: SmartWalletErrorCode,
        message: string,
        readonly meta: Readonly<Record<string, unknown>> = {},
    ) {
        super(message);
        this.name = 'SmartWalletError';
        // Restores the prototype chain under ES5-targeted output, so
        // `instanceof SmartWalletError` works for our own callers.
        Object.setPrototypeOf(this, new.target.prototype);
    }
}

/**
 * ── Retryability ─────────────────────────────────────────────────────
 *
 * "Retryable" here means: may be sent again WITH THE SAME REFERENCE. It
 * never licenses a fresh reference, and the distinction is the whole point.
 *
 * PROVIDER_UNAVAILABLE is retryable and is also the most dangerous entry,
 * because a request that got no answer may have been carried out. The
 * idempotency table is what makes retrying it safe; without that table it
 * would not belong here.
 */
const RETRYABLE: ReadonlySet<SmartWalletErrorCode> = new Set<SmartWalletErrorCode>([
    'PROVIDER_UNAVAILABLE',
    'PROVIDER_RATE_LIMIT',
    // Contention, not failure. The retry usually finds the work already done.
    'PROVISION_IN_PROGRESS',
]);

export function isRetryable(code: SmartWalletErrorCode): boolean {
    return RETRYABLE.has(code);
}

/**
 * Whether a failed send may have reached the chain.
 *
 * Separate from `isRetryable` on purpose. DUPLICATE_REFERENCE is not
 * retryable but DOES mean a transfer is in flight; INVALID_REQUEST is
 * neither. Anything answering true must be reconciled against the chain
 * before a human concludes nothing happened.
 */
export function mayHaveExecuted(code: SmartWalletErrorCode): boolean {
    return code === 'PROVIDER_UNAVAILABLE' || code === 'DUPLICATE_REFERENCE';
}

/* ═══════════════════════════════════════════════════════════════════════
   Redaction
   ═══════════════════════════════════════════════════════════════════════ */

/**
 * Strip anything in a message that must not reach a log.
 *
 * Two things qualify, and both come back from the SDK inside error text:
 *
 *   1. The RPC URL, which carries the API key IN ITS PATH. The SDK hands
 *      that URL to Tatum's signing service, so a request echoed back in an
 *      error body contains a live credential.
 *   2. Share material, if an error ever quotes the request body.
 *
 * Deliberately blunt: a gateway URL loses everything after the host, and
 * long opaque tokens become a length. Over-redacting an error message costs
 * a debugging round trip; under-redacting puts a key in a log that is
 * backed up, shipped to Sentry and searchable.
 */
export function redact(text: string): string {
    if (!text) return text;
    return text
        // Tatum gateway URLs: the path IS the key.
        .replace(/(https:\/\/[a-z0-9.-]*gateway\.tatum\.io)\/[A-Za-z0-9_-]+/gi, '$1/«key»')
        // Any api-key-shaped query parameter.
        .replace(/([?&](?:api[_-]?key|key|token)=)[^&\s]+/gi, '$1«redacted»')
        // Bare long opaque strings, which is what a share looks like.
        .replace(/\b[A-Za-z0-9+/_-]{40,}={0,2}\b/g, (m) => `«${m.length} chars»`);
}

/** Keys whose values never go into `meta`, whatever a caller passes. */
const FORBIDDEN_META = new Set([
    'share', 'shares', 'privatekey', 'private_key', 'mnemonic', 'secret',
    'clientapikey', 'client_api_key', 'apikey', 'api_key', 'rpcurl', 'rpc_url',
    'clientsessiontoken', 'authorization', 'x-api-key',
]);

/**
 * Build a `meta` safe to log.
 *
 * Drops forbidden keys outright rather than redacting their values — a
 * redacted share is still a signal about a share, and nothing downstream
 * needs to know one was involved. String values are redacted in case a key
 * we did not think of carries a URL.
 */
export function safeMeta(input: Record<string, unknown>): Record<string, unknown> {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(input)) {
        if (FORBIDDEN_META.has(k.toLowerCase())) continue;
        out[k] = typeof v === 'string' ? redact(v) : v;
    }
    return out;
}

/* ═══════════════════════════════════════════════════════════════════════
   Classification
   ═══════════════════════════════════════════════════════════════════════ */

/**
 * The SDK's 422 covers four different situations and distinguishes them
 * only in prose. From its own error-handling page: missing signing share,
 * unsupported chain, insufficient funds, and a feature not enabled.
 *
 * Matched on the message because that is all there is. Ordered most
 * specific first: "Insufficient" would otherwise be swallowed by a looser
 * pattern, and a sponsorship failure reads as a funds problem.
 */
const MESSAGE_RULES: ReadonlyArray<readonly [RegExp, SmartWalletErrorCode]> = [
    [/gas\s*sponsor|sponsorship|allowance|paymaster/i, 'SPONSORSHIP_EXHAUSTED'],
    [/insufficient\s*(funds|balance)/i, 'INSUFFICIENT_FUNDS'],
    [/feature.*(disabled|not enabled)|not enabled for this/i, 'PROVIDER_NOT_ENTITLED'],
    [/missing signing share|signing share|invalid share|does not correspond/i, 'INVALID_REQUEST'],
    [/unsupported chain|not in walletchain|end of life/i, 'CHAIN_UNSUPPORTED'],
];

interface ErrorLike {
    name?: string;
    message?: string;
    status?: number;
    body?: unknown;
    chain?: string;
}

/** Pull a detail string out of whatever shape the SDK's `body` arrived as. */
export function detailOf(body: unknown): string {
    if (!body) return '';
    if (typeof body === 'string') return body;
    if (typeof body === 'object') {
        const b = body as Record<string, unknown>;
        for (const k of ['message', 'detail', 'error', 'errorMessage', 'statusMessage']) {
            const v = b[k];
            if (typeof v === 'string' && v) return v;
        }
        // Some layers nest it one deeper.
        const data = b.data;
        if (data && typeof data === 'object') return detailOf(data);
    }
    return '';
}

/**
 * Map any thrown value to a code.
 *
 * Never throws and never returns undefined: an unclassifiable failure
 * becomes PROVIDER_UNAVAILABLE, which is the safe default — it is
 * retryable with the same reference and it flags that the request may have
 * executed, so a caller errs toward reconciling rather than re-sending.
 */
export function classify(err: unknown): SmartWalletErrorCode {
    if (err instanceof SmartWalletError) return err.code;

    const e = (err ?? {}) as ErrorLike;
    const message = typeof e.message === 'string' ? e.message : '';

    // Thrown before any request leaves, so nothing executed.
    if (e.name === 'WalletChainEndOfLifeError') return 'CHAIN_UNSUPPORTED';

    // ⚠️ A plain TypeError is how the SDK reports that `fetch` itself
    // failed — no response at all. It is NOT a programming error here, and
    // reading it as one would hide a real network failure.
    if (e.name === 'TypeError' && typeof e.status !== 'number') return 'PROVIDER_UNAVAILABLE';

    const detail = `${message} ${detailOf(e.body)}`;

    if (typeof e.status === 'number') {
        switch (e.status) {
            case 401:
            case 403:
                return 'PROVIDER_UNAUTHORIZED';
            case 404:
                return 'NO_WALLET';
            case 422: {
                for (const [re, code] of MESSAGE_RULES) if (re.test(detail)) return code;
                return 'INVALID_REQUEST';
            }
            case 429:
                return 'PROVIDER_RATE_LIMIT';
            default:
                if (e.status >= 500) return 'PROVIDER_UNAVAILABLE';
                if (e.status >= 400) return 'INVALID_REQUEST';
                return 'PROVIDER_UNAVAILABLE';
        }
    }

    // No status: a pre-flight throw from the SDK, or something of ours.
    for (const [re, code] of MESSAGE_RULES) if (re.test(detail)) return code;
    if (/apiKey is required|client token is required|missing path parameter/i.test(message)) {
        return 'INVALID_REQUEST';
    }
    return 'PROVIDER_UNAVAILABLE';
}

/**
 * Wrap anything thrown as a SmartWalletError, classified and redacted.
 *
 * The message is ours, not the provider's: a provider message passed
 * through blames them for our misconfiguration, and in the 401 case does so
 * in the most alarming way available. The original text survives,
 * redacted, in `meta.detail` for whoever is debugging.
 */
export function wrap(
    err: unknown,
    context: Record<string, unknown> = {},
): SmartWalletError {
    if (err instanceof SmartWalletError) return err;

    const code = classify(err);
    const e = (err ?? {}) as ErrorLike;
    const raw = `${typeof e.message === 'string' ? e.message : ''} ${detailOf(e.body)}`.trim();

    return new SmartWalletError(code, CUSTOMER_MESSAGE[code], {
        ...safeMeta(context),
        providerStatus: typeof e.status === 'number' ? e.status : undefined,
        detail: redact(raw).slice(0, 300),
    });
}

/**
 * What a person may be shown.
 *
 * None of these name Tatum, and none of the ones we caused promise a
 * retry. "Please try again shortly" is true of an outage and false of a
 * missing backup or an exhausted allowance; promising it there invites
 * someone to keep tapping a button that cannot work.
 */
export const CUSTOMER_MESSAGE: Readonly<Record<SmartWalletErrorCode, string>> = {
    CHAIN_UNSUPPORTED: 'This network is not supported for withdrawals yet.',
    NO_WALLET: 'This wallet is not set up yet.',
    SHARE_MISSING: 'This wallet needs attention before it can be used. Nothing has been taken from your balance.',
    BACKUP_MISSING: 'This wallet is still being set up and cannot send yet. Nothing has been taken from your balance.',
    INSUFFICIENT_FUNDS: 'Not enough balance to cover this transfer and its network fee.',
    SPONSORSHIP_EXHAUSTED: 'Withdrawals on this network are briefly paused. Nothing has been taken from your balance.',
    PROVIDER_UNAUTHORIZED: 'This network is temporarily unavailable. Nothing has been taken from your balance.',
    PROVIDER_NOT_ENTITLED: 'Withdrawals on this network are not available on your account yet. Nothing has been taken from your balance.',
    PROVIDER_UNAVAILABLE: 'This network is temporarily unavailable. Nothing has been taken from your balance — please try again shortly.',
    PROVIDER_RATE_LIMIT: 'Too many requests just now. Please try again in a moment.',
    DUPLICATE_REFERENCE: 'This transfer is already being processed.',
    PROVISION_IN_PROGRESS: 'This wallet is still being set up. Please try again in a moment.',
    INVALID_REQUEST: 'This transfer could not be processed. Nothing has been taken from your balance.',
};
