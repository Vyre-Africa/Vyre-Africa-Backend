// src/payouts/providers/yellowcard/client.ts
//
// The HTTP seam for Yellow Card. Nothing above this file knows it exists.
//
// ── What is established, and from where ──────────────────────────────
//
// Unlike the Kora client beside it, every claim here comes from Yellow
// Card's OpenAPI documents rather than from a live probe — nothing has been
// run against the API yet. Where the docs are precise the code follows them
// exactly; where a thing is likely to differ in practice it is called out
// below so the first probe run can settle it rather than quietly working
// around it.
//
//   · AUTH IS SIGNED, and the message order is NOT the conventional one.
//     The signature is over `timestamp + path + method` — timestamp first,
//     method LAST — with `base64(sha256(rawBody))` appended for POST and
//     PUT. Most signed APIs put the method first, so this is the single
//     most likely thing to get wrong, and a wrong signature answers only
//     "invalid apiKey signature combination" with no hint which part was
//     wrong. verifySignature() below exists so the construction can be
//     checked without a network call.
//
//   · THE BODY HASH IS OVER THE RAW BYTES SENT. If axios re-serialises an
//     object differently from the string that was hashed — key order, a
//     dropped undefined, whitespace — the signature is computed over text
//     the server never sees. So the body is serialised ONCE here, hashed,
//     and sent as that exact string.
//
//   · USD IS THE BASE CURRENCY. `amount` is USD; `convertedAmount` and
//     every `*Local` field are local. `rate` is LOCAL UNITS PER 1 USD
//     (1600 NGN/USD). Our own rate helpers must not assume the inverse —
//     reading a rate the wrong way round is what made every fiat balance
//     convert to zero on 2026-12-29.
//
//   · A PAYMENT DOES NOT SEND BY DEFAULT. Without `forceAccept: true` it
//     is created in `pending_approval` and sits there until /accept is
//     called. A payout that silently stays pending is a failure mode this
//     project has already paid for once with Kora.
//
//   · CHANNELS GO DOWN. The docs say to filter on status twice over, and
//     `apiStatus` is the field that governs API use — `widgetStatus` is a
//     different thing for their hosted widget and must not be read here.
//
//   · THE TIMESTAMP MUST BE WITHIN 5 MINUTES of their server. A host with
//     a drifting clock gets 401s that look exactly like a bad key.

import axios, { type AxiosInstance, type AxiosRequestConfig } from 'axios';
import crypto from 'crypto';
import clog from '../../core/log';
import { PayoutError, type PayoutErrorCode } from '../../core/errors';

/* ═══════════════════════════════════════════════════════════════════════
   Configuration
   ═══════════════════════════════════════════════════════════════════════ */

const SANDBOX_URL = 'https://sandbox.api.yellowcard.io';

/**
 * The production host is NOT in the OpenAPI documents supplied — they list
 * only the sandbox server. It is therefore configurable and defaults to
 * sandbox, so a missing variable cannot send a live payout by accident. The
 * reverse default would be a mistake that moves real money.
 */
function baseUrl(): string {
    return process.env.YELLOWCARD_BASE_URL || SANDBOX_URL;
}

function credentials(): { keyId: string; secret: string } {
    /**
     * YELLOWCARD_PUBLIC_KEY is Yellow Card's `apiKeyId` — the half that
     * travels in the Authorization header in clear, which is why "public"
     * is a fair name for it. YELLOWCARD_SECRET_KEY is the HMAC secret and
     * never leaves this process.
     */
    const keyId = process.env.YELLOWCARD_PUBLIC_KEY || '';
    const secret = process.env.YELLOWCARD_SECRET_KEY || '';
    return { keyId, secret };
}

export function isConfigured(): boolean {
    const { keyId, secret } = credentials();
    return Boolean(keyId && secret);
}

/* ═══════════════════════════════════════════════════════════════════════
   Signing
   ═══════════════════════════════════════════════════════════════════════ */

/**
 * Build the string that gets signed.
 *
 * Exported, and separate from the signing, so a test can assert the exact
 * bytes without needing a secret. The order is theirs, not ours, and it is
 * the part most likely to be wrong:
 *
 *     timestamp + path + method [+ base64(sha256(rawBody))]
 *
 * `path` is the request path WITHOUT the host and, per the documents,
 * without the query string. Whether a query string is included is one of
 * the things a live probe has to settle — /channels?country=NG is the
 * cheapest request to settle it with.
 */
export function signingMessage(
    timestamp: string,
    path: string,
    method: string,
    rawBody?: string,
): string {
    const base = `${timestamp}${path}${method.toUpperCase()}`;
    if (!rawBody) return base;

    const bodyHash = crypto.createHash('sha256').update(rawBody, 'utf8').digest('base64');
    return `${base}${bodyHash}`;
}

/** The base64 HMAC-SHA256 of the signing message, under the API secret. */
export function sign(message: string, secret: string): string {
    return crypto.createHmac('sha256', secret).update(message, 'utf8').digest('base64');
}

/**
 * The two headers every request carries.
 *
 * Exported so a probe can print them (minus the secret) when a 401 needs
 * explaining. The timestamp is generated HERE rather than passed in,
 * because a caller that reuses one across retries will drift past the five
 * minute window and get a 401 that reads as a credentials problem.
 */
export function authHeaders(
    path: string,
    method: string,
    rawBody?: string,
): Record<string, string> {
    const { keyId, secret } = credentials();
    const timestamp = new Date().toISOString();
    const signature = sign(signingMessage(timestamp, path, method, rawBody), secret);

    return {
        'X-YC-Timestamp': timestamp,
        Authorization: `YcHmacV1 ${keyId}:${signature}`,
    };
}

/* ═══════════════════════════════════════════════════════════════════════
   Errors
   ═══════════════════════════════════════════════════════════════════════ */

/**
 * Their error shape is `{ code, message }` with a small set of codes:
 * ValidationError, AuthenticationError, NotFoundError, InternalServerError.
 *
 * A 401 is given its own message rather than the provider's, because
 * "invalid apiKey signature combination" blames the key when the usual
 * cause is the signing message or a drifting clock — and sending someone
 * to rotate a working key costs an afternoon.
 */
function classify(status: number | undefined, code: string, message: string): {
    code: PayoutErrorCode;
    detail: string;
} {
    if (status === 401) {
        return {
            code: 'PROVIDER_CREDENTIALS',
            detail:
                `${message} — this is as often the SIGNATURE as the key: the message is ` +
                `timestamp+path+method (method last), plus base64(sha256(body)) on POST/PUT, ` +
                `and the timestamp must be within 5 minutes of Yellow Card's clock.`,
        };
    }
    if (status === 404) return { code: 'NOT_FOUND_AT_PROVIDER', detail: message };
    if (status === 429) return { code: 'PROVIDER_RATE_LIMIT', detail: message };
    if (status === 400 || code === 'ValidationError') {
        return { code: 'INVALID_REQUEST', detail: message };
    }
    if (status && status >= 500) return { code: 'PROVIDER_UNAVAILABLE', detail: message };
    return { code: 'PROVIDER_UNAVAILABLE', detail: message };
}

/* ═══════════════════════════════════════════════════════════════════════
   The request
   ═══════════════════════════════════════════════════════════════════════ */

let http: AxiosInstance | null = null;

function client(): AxiosInstance {
    if (http) return http;
    http = axios.create({
        baseURL: baseUrl(),
        timeout: 30_000,
        headers: { 'Content-Type': 'application/json' },
        // Their own status codes carry the meaning; axios throwing on 4xx
        // would lose the body that explains why.
        validateStatus: () => true,
    });
    return http;
}

export interface YcRequest {
    method: 'GET' | 'POST' | 'PUT';
    /** Path only, e.g. /business/channels. No host. */
    path: string;
    query?: Record<string, string | number | undefined>;
    body?: unknown;
}

export async function call<T = any>(req: YcRequest): Promise<T> {
    if (!isConfigured()) {
        throw new PayoutError(
            'PROVIDER_CREDENTIALS',
            'Yellow Card is not configured: set YELLOWCARD_PUBLIC_KEY and YELLOWCARD_SECRET_KEY.',
            { detail: req.path },
        );
    }

    /**
     * Serialised ONCE, then both hashed and sent. Letting axios serialise
     * the object separately would risk signing bytes the server never
     * receives.
     */
    const rawBody = req.body === undefined ? undefined : JSON.stringify(req.body);

    const qs = req.query
        ? Object.entries(req.query)
              .filter(([, v]) => v !== undefined && v !== '')
              .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(String(v))}`)
              .join('&')
        : '';

    const headers = authHeaders(req.path, req.method, rawBody);
    const url = qs ? `${req.path}?${qs}` : req.path;

    const options: AxiosRequestConfig = { method: req.method, url, headers };
    if (rawBody !== undefined) options.data = rawBody;

    const started = Date.now();
    let res;
    try {
        res = await client().request(options);
    } catch (err: any) {
        // A transport failure, not an answer. Retrying is safe for GETs and
        // is NOT safe for a send — that decision belongs to the adapter,
        // which knows whether the call carried a sequenceId.
        throw new PayoutError('PROVIDER_UNAVAILABLE', `Yellow Card unreachable: ${err?.message}`, {
            detail: `${req.method} ${req.path}`,
        });
    }

    const ms = Date.now() - started;

    if (res.status >= 200 && res.status < 300) {
        clog.info('yellowcard ok', { path: req.path, method: req.method, status: res.status, ms });
        return res.data as T;
    }

    const code = String(res.data?.code ?? '');
    const message = String(res.data?.message ?? `HTTP ${res.status}`);
    const classified = classify(res.status, code, message);

    clog.warn('yellowcard refused', {
        path: req.path, method: req.method, status: res.status, code, message, ms,
    });

    throw new PayoutError(classified.code, `Yellow Card: ${classified.detail}`, {
        providerStatus: res.status,
        detail: `${req.method} ${req.path}${code ? ` · ${code}` : ''}`,
    });
}

/* ═══════════════════════════════════════════════════════════════════════
   Reference data
   ═══════════════════════════════════════════════════════════════════════ */

export interface YcChannel {
    id: string;
    country: string;
    currency: string;
    rampType: 'deposit' | 'withdraw';
    channelType: string;
    status: 'active' | 'inactive';
    apiStatus?: 'active' | 'inactive';
    widgetStatus?: 'active' | 'inactive';
    min?: number;
    max?: number;
    apiMin?: number;
    apiMax?: number;
    feeUSD?: number;
    feeLocal?: number;
    settlementType?: 'instant' | 'manual';
    estimatedSettlementTime?: number;
}

export interface YcNetwork {
    id: string;
    name: string;
    country: string;
    code?: string;
    status: 'active' | 'inactive';
    channelIds?: string[];
    accountNumberType?: 'phone' | 'bank' | 'app';
    channelType?: 'bank' | 'momo';
    /**
     * The local banking code — "011" for First Bank. Distinct from `code`,
     * which is Yellow Card's own ("FIRSTBANK"). Kept because 92 of 285
     * Nigerian banks differ between the two columns, and a saved
     * beneficiary that stored one cannot be matched against the other.
     */
    bankId?: string | number;
}

export async function getChannels(country?: string): Promise<YcChannel[]> {
    const data = await call<{ channels?: YcChannel[] }>({
        method: 'GET', path: '/business/channels', query: { country },
    });
    return data.channels ?? [];
}

export async function getNetworks(country?: string, channelId?: string): Promise<YcNetwork[]> {
    const data = await call<{ networks?: YcNetwork[] }>({
        method: 'GET', path: '/business/networks', query: { country, channelId },
    });
    return data.networks ?? [];
}

export async function getAccounts(): Promise<
    Array<{ available: number; currency: string; currencyType: string }>
> {
    const data = await call<{ accounts?: any[] }>({ method: 'GET', path: '/business/account' });
    return data.accounts ?? [];
}

export async function getRates(currency?: string): Promise<
    Array<{ buy: number; sell: number; code: string; locale: string; updatedAt?: number }>
> {
    const data = await call<{ rates?: any[] }>({
        method: 'GET', path: '/business/rates', query: { currency },
    });
    return data.rates ?? [];
}

/**
 * A channel usable by the API, right now.
 *
 * `apiStatus` governs API use and `widgetStatus` governs their hosted
 * widget; reading the wrong one means submitting into a rail that is down.
 * Where `apiStatus` is absent the general `status` is the only signal
 * there is, so it stands in — but absence is not treated as active.
 */
export function isApiUsable(ch: YcChannel): boolean {
    const effective = ch.apiStatus ?? ch.status;
    return effective === 'active';
}

/**
 * Punctuation-insensitive comparison for network names and codes.
 *
 * Measured on 2026-12-30: Kenya's only active mobile-money network has the
 * code `M PESA` — with a space — and the name `Mobile Wallet (M-PESA)`,
 * with a hyphen. A caller asking for "MPESA", which is how everyone
 * writes it, matched neither, and a payout cannot be submitted without the
 * network.
 *
 * This is not a Kenyan quirk. Operator and bank names across these
 * corridors carry spaces, hyphens, dots, ampersands and brackets, applied
 * inconsistently between the `code` and `name` columns of the same row.
 */
function normalise(value: unknown): string {
    /**
     * Coerced, not assumed.
     *
     * Crashed on a live KE bank list with "value.toUpperCase is not a
     * function": `bankId` is documented with the example "011" but comes
     * back as a NUMBER for at least some networks, and a number has no
     * toUpperCase. The whole probe died inside a lookup.
     *
     * A type from an external API is a claim, not a guarantee.
     */
    if (value === null || value === undefined) return '';
    return String(value).toUpperCase().replace(/[^A-Z0-9]/g, '');
}

/**
 * Find the network a caller named, among ACTIVE ones only.
 *
 * An inactive operator is not a fallback — it is a rail that will refuse,
 * and matching it would turn "operator is down" into a failed payout with
 * a confusing reason.
 *
 * Pure, so the matching can be tested against the real shapes without a
 * network call, and shared so the adapter and the probe cannot disagree
 * about what matches.
 */
export function findNetworkIn(
    networks: YcNetwork[],
    hint: string | undefined,
    kind: 'bank' | 'momo',
): YcNetwork | null {
    if (!hint?.trim()) return null;

    const want = normalise(hint);
    if (!want) return null;

    const candidates = networks.filter(
        (n) => n.status === 'active' && (!n.channelType || n.channelType === kind),
    );

    // Exact on code, then on name, then contained — in that order, so a
    // precise code is never beaten by a loose name match.
    return (
        candidates.find((n) => normalise(n.code ?? '') === want) ??
        candidates.find((n) => normalise(n.name) === want) ??
        candidates.find((n) => normalise(n.bankId ?? '') === want) ??
        candidates.find((n) => normalise(n.name).includes(want)) ??
        null
    );
}

/**
 * Is an amount inside a channel's API limits?
 *
 * `apiMin`/`apiMax` govern API requests; `widgetMin`/`widgetMax` are for
 * their hosted widget and must not be read here. A `max` of 0 means no
 * upper limit — NOT a limit of zero, which would refuse everything.
 */
export function limitProblem(ch: YcChannel, amount: number): string | null {
    const min = ch.apiMin ?? ch.min ?? 0;
    const rawMax = ch.apiMax ?? ch.max ?? 0;

    if (min > 0 && amount < min) return `below the ${min} minimum`;
    if (rawMax > 0 && amount > rawMax) return `above the ${rawMax} maximum`;
    return null;
}

export function describeYellowCard(): Record<string, unknown> {
    return {
        baseUrl: baseUrl(),
        configured: isConfigured(),
        live: baseUrl() !== SANDBOX_URL,
    };
}
