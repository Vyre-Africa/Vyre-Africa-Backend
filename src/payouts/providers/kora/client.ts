// src/payouts/providers/kora/client.ts
//
// The HTTP seam for Kora payouts. Nothing above this file knows Kora exists.
//
// ── Everything here was established against the live API ────────────
//
// Not from their documentation, which was wrong about at least six things on
// the card integration. Each claim below is something a probe run returned:
//
//   · Base path is https://api.korapay.com/merchant and the /merchant
//     segment is load-bearing. The bare host answers 200 from something
//     that is not the API at all.
//
//   · TWO KEYS, which is the non-obvious one. /api/v1/misc/* refuses the
//     secret key with 401 "Invalid authentication token" while
//     /api/v1/balances accepts it. The misc endpoints want the PUBLIC key.
//     A single-key client reports the bank list as broken credentials
//     forever.
//
//   · The envelope carries its own `status`, and a 200 can contain a
//     failure. On cards it appeared as a quoted string, an unquoted boolean
//     and was documented as a string — three sources, three answers. Both
//     forms are handled.
//
//   · `bank` accepts the 3-digit legacy code AND the 6-digit NIBSS code,
//     normalising internally. 92 of 285 Nigerian banks have different
//     values in those two columns, so this is what makes saved
//     beneficiaries portable without a remap.
//
//   · An unrecognised bank is 404 "Invalid bank provided" — a business
//     answer, not a routing one. So 404 here is ambiguous and has to be
//     split by message, exactly as the card client splits it.

import axios, { type AxiosInstance } from 'axios';
import config from '../../../config/env.config';
import clog from '../../core/log';
import {
    PayoutError,
    type PayoutErrorCode,
} from '../../core/errors';
import type { PayoutRequest, PayoutResult } from '../../core/types';
import { toDisbursePayload, toFeeString, toPayoutStatus } from './mapper';

/* ═══════════════════════════════════════════════════════════════════════
   Configuration
   ═══════════════════════════════════════════════════════════════════════ */

/**
 * `||` and not `??`.
 *
 * A key present but empty in .env is the common case, and `??` only guards
 * null and undefined. On the card probe an empty KORA_BASE_URL won the
 * fallback chain, every request went to a bare path, and the tool reported
 * that the CREDENTIALS were wrong — a diagnosis pointing at the one thing
 * that was fine.
 */
const BASE =
    (config.kora.KORA_BASE_URL || '').trim() || 'https://api.korapay.com/merchant';

const SECRET = (config.kora.KORA_SECRET_KEY || '').trim();
const PUBLIC = (config.kora.KORA_PUBLIC_KEY || '').trim();

/** Tolerates a key that already carries the scheme. */
function bearer(raw: string): string {
    return raw.toLowerCase().startsWith('bearer ') ? raw : `Bearer ${raw}`;
}

/**
 * Which key an endpoint wants.
 *
 * `secret` moves money and reads balances. `public` reads reference data:
 * banks, payout countries, mobile-money operators, and name enquiry.
 */
export type KoraAuth = 'secret' | 'public';

const http: AxiosInstance = axios.create({
    baseURL: BASE,
    timeout: 30_000,
    headers: { 'Content-Type': 'application/json' },
    /**
     * Never throw on status.
     *
     * An axios error object carries the request config, headers included —
     * which is how a secret key reached a terminal twice during the card
     * work, via an unhandled error dump. Every status is handled here as
     * data and no axios error escapes this file.
     */
    validateStatus: () => true,
});

/* ═══════════════════════════════════════════════════════════════════════
   Envelope
   ═══════════════════════════════════════════════════════════════════════ */

interface Envelope<T> {
    status?: unknown;
    message?: unknown;
    /**
     * Kora's own error code, e.g. AA027. MEASURED 13 Dec on a rejected
     * conversion: {"status":false,"code":"AA027","message":"You can only
     * convert an amount between USD 1 and USD 10000","data":null}.
     *
     * `unknown` like its neighbours — this envelope is read defensively
     * because every field in it has at some point arrived as a type the
     * documentation did not promise.
     */
    code?: unknown;
    data?: T;
}

/**
 * Whether the envelope reports a failure, whatever type it used to say so.
 *
 * Boolean `false`, the string `"false"`, `"failed"` and `"error"` all mean
 * the same thing, and Kora has used more than one of them. A client that
 * reads only the HTTP code treats a 200-with-failure as a success — which a
 * probe run did, reporting a name enquiry as OK while the envelope
 * disagreed.
 */
export function isFailure(status: unknown): boolean {
    if (status === false) return true;
    if (typeof status === 'string') {
        const v = status.trim().toLowerCase();
        return v === 'false' || v === 'failed' || v === 'error';
    }
    return false;
}

/**
 * Renders one field's validation detail.
 *
 * `String(detail)` prints `[object Object]`, and the object IS the
 * constraint. A probe run produced eight such lines and harvested nothing,
 * which is worse than no output because it looks like output.
 */
function renderDetail(detail: unknown): string {
    if (detail === null || detail === undefined) return String(detail);
    if (typeof detail === 'string') return detail;
    if (typeof detail === 'number' || typeof detail === 'boolean') return String(detail);
    if (Array.isArray(detail)) return detail.map(renderDetail).join('; ');

    if (typeof detail === 'object') {
        const o = detail as Record<string, unknown>;
        for (const k of ['message', 'msg', 'error', 'description', 'detail']) {
            if (typeof o[k] === 'string') return o[k] as string;
        }
        try {
            return JSON.stringify(detail);
        } catch {
            return '[unserialisable]';
        }
    }

    return String(detail);
}

/**
 * What we SENT, with everything identifying removed.
 *
 * ⚠ ALLOW-LIST, never a deny-list. A new field added to a request body must
 * be invisible here until someone decides it is safe, because the bodies on
 * this client include recipient account numbers and phone numbers. Those must
 * never reach a log: a payout body names a real person who is not our
 * customer, and `detail` from a 422 is already careful about the same thing.
 *
 * Why this exists: Kora answered a conversion rate call with 400 "invalid
 * request data" and no field detail, and the log recorded the operation, the
 * path and the status — but not one byte of what we had sent. Diagnosing it
 * meant replaying hand-built bodies against the live API and guessing which
 * field differed. The currencies and the amount are not sensitive and they
 * are exactly what a validation error is about.
 *
 * `reference` is reduced to its length. It is ours, not the recipient's, but
 * the quote path embeds a user id in it, and a length is all a
 * too-long-reference failure needs.
 */
const LOG_SAFE_KEYS = ['from_currency', 'to_currency', 'currency', 'amount', 'type'] as const;

export function safeRequestSummary(body: unknown): string {
    if (!body || typeof body !== 'object') return 'none';

    const src = body as Record<string, unknown>;
    const parts: string[] = [];

    for (const key of LOG_SAFE_KEYS) {
        if (src[key] === undefined) continue;
        // The runtime type is only interesting for `amount`: a number where a
        // decimal string belongs is a real and otherwise invisible bug, and
        // JSON.stringify renders "20" and 20 almost identically in a log.
        const suffix = key === 'amount' ? ` (${typeof src[key]})` : '';
        parts.push(`${key}=${JSON.stringify(src[key])}${suffix}`);
    }

    if (typeof src.reference === 'string') {
        parts.push(`referenceLength=${src.reference.length}`);
    }

    /**
     * The destination's SHAPE — which fields were sent and how long each
     * value was — and never a value.
     *
     * `withheld=[destination]` was correct and useless. Two KES disburses
     * failed on the mobile number's length and neither log could say what
     * length had been sent, so confirming a one-character fix meant
     * deploying and failing again. The length is exactly what Kora
     * complains about, and it identifies nobody.
     */
    const dest = src.destination;
    if (dest && typeof dest === 'object') {
        const d = dest as Record<string, unknown>;
        const shape: string[] = [];
        if (typeof d.type === 'string') shape.push(`type=${d.type}`);
        for (const [group, value] of Object.entries(d)) {
            if (group === 'type' || !value || typeof value !== 'object') continue;
            for (const [field, v] of Object.entries(value as Record<string, unknown>)) {
                shape.push(`${group}.${field}:len=${String(v ?? '').length}`);
            }
        }
        if (shape.length) parts.push(`destination{${shape.join(' ')}}`);
    }

    const withheld = Object.keys(src).filter(
        (k) =>
            k !== 'reference' &&
            k !== 'destination' &&
            !(LOG_SAFE_KEYS as readonly string[]).includes(k),
    );
    if (withheld.length) parts.push(`withheld=[${withheld.join(',')}]`);

    return parts.join(' ') || 'none';
}

/**
 * Flattens a 422's per-field detail into one readable line.
 *
 * Kora's 422 carries a constant top-level message — "One or more fields are
 * invalid. Please fix them and try again." — and puts the real reasons in
 * `data`, keyed by field. Logging only the top-level message loses every
 * useful thing about the failure.
 */
/**
 * Blank out anything that looks like an account identifier, keeping its
 * length.
 *
 * Kora's validation details sometimes quote the offending VALUE back:
 * "phoneNumber with value 233 548 668 726 fails to match the required
 * pattern". That line is the single most useful thing in a failed disburse
 * — and writing it to a log puts a recipient's phone number in the log,
 * permanently, for everyone with log access.
 *
 * The length is what the complaint is actually about ("should only be 12
 * characters"), so the length is what is kept. Six digits is the floor
 * because an amount like 644.44 must survive untouched; a NUBAN is ten, a
 * mobile number twelve.
 */
function redactIdentifiers(text: string): string {
    return text.replace(/\d[\d\s-]{5,}\d/g, (run) => {
        const digits = run.replace(/\D/g, '');
        return `«${digits.length} digits»`;
    });
}

function fieldErrors(data: unknown): string {
    if (!data || typeof data !== 'object') return '';
    return Object.entries(data as Record<string, unknown>)
        .map(([field, detail]) => `${field}: ${renderDetail(detail)}`)
        .join(' | ');
}

/* ═══════════════════════════════════════════════════════════════════════
   Errors
   ═══════════════════════════════════════════════════════════════════════ */

/**
 * 404 messages that are business answers rather than wrong paths.
 *
 * Kora answers an unrecognised bank code with 404 "Invalid bank provided",
 * which is about the payload, not the route. Without this split a bad bank
 * code is reported as a missing endpoint and sends whoever reads the log
 * looking for a routing bug. The card client needed the same distinction
 * for card-scoped paths.
 */
const BUSINESS_404 = [
    /invalid bank/i,
    /not found for this/i,
    // `/api/v1/transactions/{ref}` answers this for a reference that does
    // not exist — a business answer about a transaction, not a wrong route.
    // Reporting it as a bad path would send somebody hunting a routing bug
    // over a transfer that simply was not created.
    /transaction not found/i,
];

/**
 * ── Kora's 401 messages, and what they actually distinguish ──────────
 *
 * Measured, all on keys that were valid at the time:
 *
 *   "Invalid authentication token"              the wrong KEY — the misc
 *                                               endpoints want the public
 *                                               one and refuse the secret
 *   "Please whitelist your IP Address …"        IP not on the list
 *   "You are not authorized to access this …"   ALSO the IP, as it turned
 *                                               out — observed on a valid
 *                                               payload and misread as an
 *                                               account permission problem
 *
 * The last one is why these are not three codes. That message was taken as
 * "the account is not enabled for payouts", which produced an email asking
 * Kora to enable something that was already enabled; the real cause was a
 * laptop IP that had rotated since being whitelisted. Two messages, one
 * cause, and no way to tell them apart from the text.
 *
 * So: the key-specific message keeps its own code, because "wrong key" is
 * unambiguous and names which key. Everything else becomes
 * PROVIDER_UNAUTHORIZED with a message naming both checks, IP first.
 */
const WRONG_KEY = /invalid authentication token|no authorization token/i;

/**
 * A business answer wearing a 503.
 *
 * MEASURED 15 Dec: /misc/mobile-money/resolve answers HTTP 503, code AA024,
 * "Unable to resolve bank account." for a number the operator does not hold
 * — including a correct Ghanaian number with its country code stripped off.
 * It is not an outage. The wallet is not there.
 *
 * Left in the transient default it became PROVIDER_UNAVAILABLE, which the
 * customer reads as "This payout route is temporarily unavailable. Nothing
 * has been taken from your balance — please try again shortly." Every part
 * of that is wrong for a name enquiry: the route is fine, no balance was
 * ever involved, and retrying a number the operator does not hold will fail
 * for as long as the user is willing to keep tapping.
 *
 * The message is matched rather than the code, to the same standard as
 * BUSINESS_404 above: `AA024` is not documented as stable and Kora has
 * reused codes across endpoints before, while this wording is what was
 * actually observed. Both are checked, so either identifies it.
 */
const BUSINESS_503 = [/unable to resolve/i];

/**
 * An entitlement refusal wearing a 409.
 *
 * MEASURED 17 Dec, KES momo disburse, a valid body in every other respect:
 *
 *   409  "You are not authorized for payout in KES"
 *
 * 409 is otherwise the idempotency collision, so this landed as
 * DUPLICATE_REFERENCE — the one code that tells an operator the money may
 * ALREADY HAVE GONE and to check before retrying. Nothing had been sent.
 * A refusal that reads as a possible double payment is the worst direction
 * for this mistake to point.
 *
 * Matched on the message, because 409 keeps its original meaning for every
 * other refusal and only this wording identifies the entitlement case.
 */
const NOT_ENTITLED_409 = [/not authorized for payout in/i];

export function classify(status: number, message: string, providerCode?: string): PayoutErrorCode {
    // Checked before the status, because the status is the misleading part.
    if (
        BUSINESS_503.some((re) => re.test(message)) ||
        (providerCode ?? '').toUpperCase() === 'AA024'
    ) {
        return 'NOT_FOUND_AT_PROVIDER';
    }

    switch (status) {
        case 400:
            // Validated, looked up, and the answer is no — a name enquiry
            // against an account that does not exist lands here.
            return 'NOT_FOUND_AT_PROVIDER';

        case 401:
            // Only an explicit token complaint is treated as a key problem.
            // Anything else 401 is an authorization refusal whose cause the
            // message does not reveal.
            return WRONG_KEY.test(message) ? 'PROVIDER_CREDENTIALS' : 'PROVIDER_UNAUTHORIZED';

        case 403:
            // Entitlement, not credentials. Card issuing answers exactly
            // this on an account that has not been enabled for it, and the
            // fix is an email to Kora rather than an env var.
            return 'PROVIDER_NOT_ENTITLED';

        case 404:
            return BUSINESS_404.some((re) => re.test(message))
                ? 'INVALID_DESTINATION'
                : 'PROVIDER_PATH';

        case 409:
            // Two different refusals share this status. The entitlement one
            // is checked first: mistaking it for a collision tells an
            // operator to go and look for money that was never sent.
            if (NOT_ENTITLED_409.some((re) => re.test(message))) return 'PROVIDER_NOT_ENTITLED';
            // "Already carried out" — the idempotency collision signal, and
            // the one status that must NOT be retried blindly.
            return 'DUPLICATE_REFERENCE';

        case 422:
            return 'INVALID_REQUEST';

        case 429:
            return 'PROVIDER_RATE_LIMIT';

        default:
            // Everything unmapped is treated as transient, which is the
            // safe default: a retry with the same reference cannot double
            // pay, and a genuinely permanent failure will exhaust its
            // attempts and surface as one needing a human.
            return 'PROVIDER_UNAVAILABLE';
    }
}

/* ═══════════════════════════════════════════════════════════════════════
   The one request function
   ═══════════════════════════════════════════════════════════════════════ */

export interface KoraRequest {
    method: 'GET' | 'POST';
    path: string;
    auth: KoraAuth;
    body?: unknown;
    /** For the log line, so a failure says what was being attempted. */
    operation: string;
}

/**
 * Every call to Kora goes through here.
 *
 * A single choke point because the two things that must never happen —
 * an axios error escaping with the key in its config, and an envelope
 * failure being read as a success — are each one forgotten line away, and
 * one function is the only place that can be reviewed properly.
 */
export async function koraRequest<T>(req: KoraRequest): Promise<T> {
    const key = req.auth === 'public' ? PUBLIC : SECRET;

    if (!key) {
        /**
         * Named precisely, because the two keys fail identically from the
         * outside. "Invalid authentication token" on a bank list means the
         * PUBLIC key, and someone who does not know that checks the secret
         * one, finds it present and correct, and looks elsewhere.
         */
        throw new PayoutError(
            'PROVIDER_CREDENTIALS',
            `${req.auth === 'public' ? 'KORA_PUBLIC_KEY' : 'KORA_SECRET_KEY'} is not set. ` +
                'Kora uses two keys: the public one for /api/v1/misc/* and the secret one ' +
                'for balances and disbursement.',
        );
    }

    let status = 0;
    let body: Envelope<T> | undefined;

    try {
        const res = await http.request<Envelope<T>>({
            method: req.method,
            url: req.path,
            data: req.body,
            headers: { Authorization: bearer(key) },
        });
        status = res.status;
        body = res.data;
    } catch (e: unknown) {
        // Transport, not HTTP. The message only — never the error object.
        const message = (e as Error)?.message ?? 'unknown transport error';
        clog.error('Kora payout request could not be sent', {
            operation: req.operation,
            path: req.path,
            auth: req.auth,
            error: message,
        });
        throw new PayoutError('PROVIDER_UNAVAILABLE', 'Could not reach the payout provider.');
    }

    const message = typeof body?.message === 'string' ? body.message : '';
    const httpOk = status >= 200 && status < 300;
    const envelopeFailed = isFailure(body?.status);

    if (httpOk && !envelopeFailed) {
        return body?.data as T;
    }

    /* falls through to the failure path below */

    /**
     * Kora's OWN error code, e.g. AA027. Logged separately from ours.
     *
     * `code` below is Vyre's classification. Kora also returns a stable code
     * of its own, and it was being discarded — so a log line read
     * `code=NOT_FOUND_AT_PROVIDER` and nothing else, when Kora had actually
     * said AA027 "You can only convert an amount between USD 1 and USD 10000".
     * One field would have identified a provider limit immediately instead of
     * three rounds of probing.
     */
    const koraCode = typeof body?.code === 'string' ? body.code : '';

    // Read before classify, which uses it: AA024 arrives as a 503 and has to
    // be recognised as a business answer rather than an outage.
    const code = classify(status, message, koraCode);
    /**
     * Was 422 only. A 400 carries field errors too and they were being
     * thrown away — on 17 Dec a KES disburse failed 400 with an EMPTY
     * detail, and the one line that would have named the bad field had
     * been discarded two lines earlier.
     *
     * Redacted, because Kora quotes values back. See redactIdentifiers.
     */
    const detail = redactIdentifiers(fieldErrors(body?.data));

    clog.error('Kora payout request failed', {
        operation: req.operation,
        path: req.path,
        auth: req.auth,
        httpStatus: status,
        // Worth recording explicitly: a 200 whose envelope says otherwise is
        // the failure mode this client exists to catch, and it reads as a
        // success in any log that only has the status code.
        envelopeStatus: JSON.stringify(body?.status),
        code,
        // Kora's own code, which is stable and searchable in their docs.
        koraCode: koraCode || '(none)',
        message,
        detail,
        // What we actually sent, PII removed. See safeRequestSummary.
        sent: safeRequestSummary(req.body),
    });

    /**
     * PROVIDER_UNAUTHORIZED carries its own guidance, because the code
     * cannot tell which of two causes applies.
     *
     * ── It no longer ranks them, and that is deliberate ──────────────
     *
     * This message used to say "check the IP first". It has now pointed the
     * wrong way twice, in opposite directions:
     *
     *   · once the cause WAS a rotated laptop IP, and it was diagnosed as
     *     an account permission problem — an email went to Kora that should
     *     not have been sent
     *   · once the IP was re-whitelisted and the 401 persisted, and the
     *     advice sent the reader back to re-check an address they had just
     *     added
     *
     * So the message names both causes and the one TEST that separates
     * them, rather than guessing at an order. The test works because
     * disburse is known to be IP-gated and its validation runs after auth:
     * a deliberately malformed disburse payload returns 422 if the address
     * is allowed and 401 if it is not, without moving money.
     *
     * ⚠ THIS GUIDANCE IS FOR US, AND IT GOES IN `detail`.
     *
     * It used to be appended to the PayoutError's MESSAGE, which the
     * controller returns to the client as `msg`. So a mobile user tapping
     * "Send" was shown Kora's "You are not authorized to access this
     * resource" — which reads as though THEY are not authorized — followed
     * by an instruction to run scripts/kora-payout-probe.ts. Internal tool
     * names and infrastructure reasoning, on a phone screen, for a problem
     * no customer can act on.
     */
    const advice =
        code === 'PROVIDER_UNAUTHORIZED'
            ? 'Two causes produce this and the message does not distinguish them: ' +
              'the calling IP is not whitelisted, or the account is not enabled for ' +
              'this operation. To tell them apart without moving money, send a ' +
              'deliberately malformed disburse payload (scripts/kora-payout-probe.ts ' +
              '--schema): a 422 means the IP is allowed on money-moving endpoints, so ' +
              'the cause is entitlement; a 401 means the IP.'
            : '';

    /**
     * The customer sentence for the PROVIDER_* family is OURS, not Kora's.
     *
     * Every PROVIDER_* code means our side is misconfigured or the provider
     * is refusing us — never anything the person sending money did. Passing
     * the provider's wording through blames them for our problem, and in the
     * 401 case it does so in the most alarming way available.
     */
    const isOurs = code.startsWith('PROVIDER_');

    /**
     * Entitlement is not a wait. "Please try again shortly" is true of an
     * outage, a rate limit and a bad gateway, and false of an account that
     * has never been enabled for the currency — there, it invites the user
     * to keep tapping a button that cannot succeed until somebody emails
     * Kora. Exactly the error the BUSINESS_503 note above describes, in the
     * copy rather than the classification.
     */
    const customerMsg = code === 'PROVIDER_NOT_ENTITLED'
        ? 'This payout route is not available on your account yet. Nothing has been taken from your balance.'
        : isOurs
        ? 'This payout route is temporarily unavailable. Nothing has been taken from your balance — please try again shortly.'
        : (message || 'The payout provider rejected the request.');

    throw new PayoutError(code, customerMsg, {
        /**
         * `providerStatus`, NOT `httpStatus`.
         *
         * This was `httpStatus: status`, and payout.controller does
         * `error.meta?.httpStatus ?? STATUS[error.code]` — so KORA's status
         * became OUR status. A Kora 401 was answered to the app as HTTP 401,
         * the mobile client turns any 401 into AUTH_ERROR, and the user was
         * told their session had expired and bounced to sign-in. Their
         * session was fine; our egress IP was not on Kora's allowlist.
         *
         * STATUS[] in the controller maps every PROVIDER_* code to 503 on
         * purpose — "a customer cannot fix a missing API key". That mapping
         * was being silently overridden by this one field.
         */
        providerStatus: status,
        detail: [detail, advice].filter(Boolean).join(' '),
    });
}

/* ═══════════════════════════════════════════════════════════════════════
   The confirmed read surface
   ═══════════════════════════════════════════════════════════════════════

   These three are live-verified end to end. Disbursement is deliberately
   NOT here yet: its payload has to come out of a 422 against a test key,
   and writing a mapper from their field table is what produced two green
   test suites that the live API refused.
   ═══════════════════════════════════════════════════════════════════════ */

export interface KoraBank {
    name: string;
    slug: string;
    /** The 3-digit legacy code. What their own list is keyed on. */
    code: string;
    country: string;
    /** The 6-digit NIBSS code. Differs from `code` for 92 of 285 NG banks. */
    nibss_bank_code: string | null;
}

/**
 * The bank list a beneficiary is built against. Public key.
 *
 * 285 entries for NG, so this is cached rather than fetched per request.
 */
export function listBanks(countryCode: string): Promise<KoraBank[]> {
    return koraRequest<KoraBank[]>({
        method: 'GET',
        path: `/api/v1/misc/banks?countryCode=${encodeURIComponent(countryCode)}`,
        auth: 'public',
        operation: 'listBanks',
    });
}

export interface KoraResolvedAccount {
    bank_name: string;
    bank_code: string;
    account_number: string;
    account_name: string;
}

/**
 * Name enquiry. Public key.
 *
 * ── Call this before every payout, not just when saving a beneficiary ──
 *
 * A transfer to a wrong-but-valid account number is not recoverable, and
 * this is the only thing standing in front of that. Bank details change,
 * accounts close, and a beneficiary saved six months ago is not evidence
 * about today.
 *
 * `bank` takes either the 3-digit or 6-digit code — Kora normalises and
 * echoes back whichever was sent.
 */
export function resolveAccount(bank: string, account: string): Promise<KoraResolvedAccount> {
    return koraRequest<KoraResolvedAccount>({
        method: 'POST',
        path: '/api/v1/misc/banks/resolve',
        auth: 'public',
        body: { bank, account },
        operation: 'resolveAccount',
    });
}

/** One currency's pots, as /api/v1/balances returns them. */
export interface KoraPot {
    pending_balance: number;
    available_balance: number;
    /** Present under USD only. The CARD float — not spendable by a payout. */
    issuing_balance?: number;
}

/**
 * Balances per currency. Secret key.
 *
 * ── available_balance, never issuing_balance ─────────────────────────
 *
 * A live account showed USD holding both: available_balance 1.81 beside
 * issuing_balance 12. They are different pots and the second one backs
 * issued cards. A payout preflight that read the wrong field would report
 * funds it cannot spend, and the transfer would fail after the user had
 * been told it would work.
 *
 * `payoutFloat()` below exists so no caller has to remember which.
 */
export function listBalances(): Promise<Record<string, KoraPot>> {
    return koraRequest<Record<string, KoraPot>>({
        method: 'GET',
        path: '/api/v1/balances',
        auth: 'secret',
        operation: 'listBalances',
    });
}

/**
 * What is actually available to pay out in one currency, as a decimal string.
 *
 * A string because every amount in this system is one: `Money.amount` never
 * becomes a float, and converting here to compare would reintroduce exactly
 * what that avoids. Kora sends these as JSON numbers, so this is the
 * boundary where that is corrected.
 */
export async function payoutFloat(currency: string): Promise<string | null> {
    const pots = await listBalances();
    const pot = pots[currency.toUpperCase()];
    if (!pot || typeof pot.available_balance !== 'number') return null;
    return pot.available_balance.toFixed(2);
}

/**
 * Destination countries supported for a currency. Public key.
 *
 * Their docs call this conditionally required before a payout, and say to
 * use the returned iso2 as `bank_country` in the payload. Worth checking
 * what the response actually names that field — a documented example used
 * `countryCode`, and where those disagree the response is right.
 */
export function listPayoutCountries(currencyCode: string): Promise<unknown> {
    return koraRequest<unknown>({
        method: 'GET',
        path: `/api/v1/misc/payout-countries-by-currency-code/${encodeURIComponent(currencyCode)}`,
        auth: 'public',
        operation: 'listPayoutCountries',
    });
}

/* ═══════════════════════════════════════════════════════════════════════
   Disbursement
   ═══════════════════════════════════════════════════════════════════════ */

/**
 * A transaction as Kora returns it. Shape confirmed from a live payout.
 *
 * Note the mixed types, which is why nothing here is parsed optimistically:
 * `amount` came back as the STRING "100.00" while `fee` came back as the
 * NUMBER 53.75, in the same response.
 */
interface KoraTransaction {
    reference?: string;
    batch_reference?: string | null;
    status?: unknown;
    /** A number on one response and a string on another. See toFeeString. */
    fee?: unknown;
    amount?: unknown;
    currency?: string;
    narration?: string;
    channel?: string;
    /** null while processing; set when it settles. */
    completion_date?: string | null;
    /** Their sentence, e.g. "Payout processing". */
    message?: string | null;
    /** Not present on a payout — the reference is the key. */
    id?: string;
}

/**
 * Send money. Secret key.
 *
 * ── Three things about this function that are not optional ───────────
 *
 * 1. IT NEVER RETRIES. Not on a timeout, not on a 5xx, not on a transport
 *    failure. A disburse that times out may well have been accepted, and a
 *    retry is how one transfer becomes two. Retrying is the CALLER's
 *    decision and it must reuse `req.reference` — Kora answers 409 on a
 *    repeat, which is the protection, and a fresh reference discards it.
 *
 * 2. A SUCCESSFUL CALL IS NOT A COMPLETED TRANSFER. Kora answers
 *    `processing` on initiation and settles later, so PROCESSING is the
 *    normal result here and nothing may tell a user the money has arrived.
 *
 * 3. The payload comes from the mapper, which validates locally and throws
 *    INVALID_REQUEST rather than letting a known-bad request reach a money
 *    endpoint.
 */
export async function disburse(req: PayoutRequest): Promise<PayoutResult> {
    const body = toDisbursePayload(req);

    clog.info('Kora disburse initiated', {
        reference: req.reference,
        currency: req.money.currency,
        amount: req.money.amount,
        destinationKind: req.destination.kind,
        // Deliberately NOT the account number or the mobile number. Those
        // are the recipient's details and a log is not the place for them;
        // the reference is enough to find the transfer at either end.
    });

    const data = await koraRequest<KoraTransaction>({
        method: 'POST',
        path: DISBURSE_PATH,
        auth: 'secret',
        body,
        operation: 'disburse',
    });

    const status = toPayoutStatus(data?.status);

    /**
     * ── This fee is PROVISIONAL and must not be recorded ─────────────
     *
     * Measured on a live ₦100 payout: the disburse response said fee 50.00
     * and the status lookup on the same reference said 53.75 — fifty plus
     * 7.5% VAT, added at settlement and not quoted at initiation.
     *
     * railFee.service learns from what was actually charged and tracks the
     * MAXIMUM on purpose, because an underestimate is absorbed by Vyre
     * silently while an overestimate is refunded visibly. Feeding it the
     * initiation figure would understate every NGN payout by the VAT and
     * lose that difference quietly, forever.
     *
     * So it is returned for logging and comparison, and the SETTLED fee
     * from findTransferByReference or the webhook is the one to record.
     */
    clog.info('Kora disburse accepted', {
        reference: req.reference,
        status,
        providerStatus: String(data?.status),
        quotedFee: toFeeString(data?.fee),
        note: 'quoted fee excludes VAT — record the settled fee, not this',
    });

    return {
        reference: data?.reference ?? req.reference,
        status,
        fee: toFeeString(data?.fee),
        feeIsProvisional: true,
        providerId: data?.id ?? null,
        message: null,
    };
}

const DISBURSE_PATH = '/api/v1/transactions/disburse';

/**
 * Find a transfer by OUR reference. Confirmed against a live payout.
 *
 * ── A correction worth recording ─────────────────────────────────────
 *
 * This file previously used the query form and carried a comment arguing
 * that `/api/v1/transactions/{reference}` takes KORA's own id rather than
 * ours, so it would report a real payout as missing. That reasoning was
 * wrong, and it was built on a single 404 observed before any transfer
 * existed: the 404 was a correct not-found, not evidence about the path.
 *
 * Once a payout existed, that path returned it keyed on our reference, as
 * one object:
 *
 *   { reference, batch_reference, status, amount, fee, currency,
 *     narration, channel, completion_date, message, customer, metadata }
 *
 * So it is the primary. The query form stays as a fallback — it answers
 * 200 with an empty `data` array for an unknown reference, which cannot be
 * confused with a transport failure, and that makes it the better check
 * when the direct path is ambiguous.
 *
 * `null` means no transfer exists for that reference. After a timeout that
 * is the one thing worth knowing before deciding anything.
 */
export async function findTransferByReference(
    reference: string,
): Promise<KoraTransaction | null> {
    const direct = `/api/v1/transactions/${encodeURIComponent(reference)}`;

    try {
        return await koraRequest<KoraTransaction>({
            method: 'GET',
            path: direct,
            auth: 'secret',
            operation: 'findTransferByReference',
        });
    } catch (e) {
        const err = e as PayoutError;

        /**
         * A definite "no such transfer" only. Anything else — a 401, a 5xx,
         * a timeout — is NOT evidence that the payout is absent, and must
         * not be flattened into null: a caller deciding whether to retry
         * would read that as "nothing happened".
         */
        if (err.code !== 'INVALID_DESTINATION' && err.code !== 'NOT_FOUND_AT_PROVIDER') {
            throw err;
        }

        // Second opinion. The list form distinguishes "no rows" from
        // "something went wrong" more clearly than a 404 does.
        const page = await koraRequest<{ data?: KoraTransaction[] }>({
            method: 'GET',
            path: `/api/v1/transactions?reference=${encodeURIComponent(reference)}`,
            auth: 'secret',
            operation: 'findTransferByReference.fallback',
        });

        const rows = page?.data;
        if (!Array.isArray(rows) || rows.length === 0) return null;

        /**
         * Impossible if idempotency holds — the reference IS the key and
         * Kora answers 409 on a repeat. If it ever happens it is a double
         * payment, and it must not be summarised away by quietly returning
         * the first row.
         */
        if (rows.length > 1) {
            clog.error('MORE THAN ONE transfer for one reference — possible double payment', {
                reference,
                count: rows.length,
            });
        }

        return rows[0];
    }
}

/**
 * The SETTLED fee for a reference, as a decimal string, or null while it is
 * still processing.
 *
 * This is the figure railFee.service should record — not the one disburse
 * returns. A live ₦100 payout quoted 50.00 and settled at 53.75.
 */
export async function settledFee(reference: string): Promise<string | null> {
    const tx = await findTransferByReference(reference);
    if (!tx) return null;
    if (toPayoutStatus(tx.status) === 'PROCESSING') return null;
    return toFeeString(tx.fee);
}

/** What /misc/mobile-money/resolve answers with. Measured shape, from docs. */
export interface KoraResolvedMobileMoney {
    mobile_money_operator: string;
    mobile_money_code: string;
    phone_number: string;
    account_name: string;
}

/**
 * Name enquiry for a mobile money wallet. Public key. GHS and KES only.
 *
 * ── THIS EXISTS, WHICH OVERTURNS AN EARLIER CONCLUSION ───────────────
 *
 * It was recorded in this codebase that mobile money could not be verified
 * at all — that Kora's disburse takes `mobile_number` alone, routes to the
 * operator from the number itself, never reports which, and offers no name
 * lookup. The first two are still true of DISBURSE. The conclusion drawn
 * from them was wrong: there is a separate misc endpoint that resolves a
 * wallet to its account holder, exactly as /misc/banks/resolve does for a
 * bank account.
 *
 * So momo gets the same safety net as a bank payout on these two
 * corridors, and a momo confirmation must show a name the operator
 * returned rather than telling the user that no such name exists.
 *
 * ── THE NUMBER FORMAT HERE IS NOT E.164 ──────────────────────────────
 *
 * The documented example sends `233548668726`: country code, then the
 * national number, and NO leading `+`. The response echoes the same form
 * back. Callers hold E.164 (`+233548668726`) because that is unambiguous
 * to store, so the `+` is stripped here, at the one place that knows this
 * endpoint's requirement.
 *
 * ⚠️ This says NOTHING about disburse. `mobile_number` on a payout is
 * still unmeasured, and the two must not be assumed equal — resolving a
 * number proves the wallet exists, not that the payout body is right.
 */
export function resolveMobileMoney(opts: {
    mobileMoneyCode: string;
    /** E.164 or bare; the `+` is removed before sending. */
    phoneNumber: string;
    /** GHS or KES. Kora documents no others. */
    currency: string;
}): Promise<KoraResolvedMobileMoney> {
    return koraRequest<KoraResolvedMobileMoney>({
        method: 'POST',
        path: '/api/v1/misc/mobile-money/resolve',
        auth: 'public',
        body: {
            mobileMoneyCode: opts.mobileMoneyCode,
            phoneNumber: opts.phoneNumber.replace(/^\+/, ''),
            currency: opts.currency,
        },
        operation: 'resolveMobileMoney',
    });
}

/** Mobile-money operators. GH for GHS, KE for KES. Public key. */
export function listMobileMoneyOperators(countryCode: string): Promise<unknown> {
    return koraRequest<unknown>({
        method: 'GET',
        path: `/api/v1/misc/mobile-money?countryCode=${encodeURIComponent(countryCode)}`,
        auth: 'public',
        operation: 'listMobileMoneyOperators',
    });
}
