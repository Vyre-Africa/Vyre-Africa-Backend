// src/cards/providers/kora/client.ts
//
// HTTP, auth, and the translation of Kora's failures into ours.
//
// Nothing above this file sees an axios error, a status code or a Kora
// message. The adapter gets Result<T> and that is all.

import axios, { AxiosInstance } from 'axios';
import config from '../../../config/env.config';
import clog from '../../core/log';
import { cardError, err, ok, type CardError, type Result } from '../../core/errors';

/**
 * ── Auth ──────────────────────────────────────────────────────────────
 *
 * "This endpoint is protected by secret key authentication. When calling
 * it, make sure to append your secret key to the authorization headers."
 *
 * That says Authorization and nothing about a prefix, so the whole header
 * VALUE comes from config: set KORA_SECRET_KEY to `sk_live_…` or to
 * `Bearer sk_live_…` once confirmed. One env change, no deploy.
 *
 * Learned the expensive way on the previous provider, where the docs said
 * "authorization header", the 401 said "Invalid Api Key", and the answer was
 * a third thing entirely — indistinguishable from a bad key until the right
 * header was guessed.
 *
 * ── KORA_BASE_URL must include /merchant ──────────────────────────────
 *
 * Their identity endpoints are documented in full as
 * `https://api.korapay.com/merchant/api/v1/identities/...`, while the card
 * pages give paths as `/api/v1/cards` with no host. So the base is
 * `https://api.korapay.com/merchant` and the card paths hang off it.
 *
 * Set this to `https://api.korapay.com` and every call 404s. `toCardError`
 * now says so out loud for any call that names no card, because the
 * alternative — reading that 404 as "card not found" — sends somebody
 * looking for a missing card that was never created.
 */
/**
 * `Bearer <key>`, now CONFIRMED.
 *
 * Their general API reference says it plainly — "Every endpoint requires some
 * form of authentication using a bearer token header" — which the card pages
 * never mentioned. The live 401 said "no authorization token found" rather
 * than "invalid", because a bare key is not a token it recognises at all.
 *
 * The prefix is added here rather than left to the env var, because the env
 * var version only works for as long as everyone remembers to type it, and
 * forgetting produces a 401 that reads like a bad key. Tolerating a key that
 * already carries the prefix means both forms work and neither is a trap.
 */
function authHeader(): string {
    const key = String(config.kora.KORA_SECRET_KEY ?? '').trim();
    if (!key) return '';
    return /^bearer\s/i.test(key) ? key : `Bearer ${key}`;
}

/**
 * The confirmed base, with a default.
 *
 * `https://api.korapay.com/merchant` is what their own reference states and
 * what a live call confirmed: that path answered with a Kora envelope while
 * the bare host returned a 200 from something that was not the API at all.
 *
 * Defaulted rather than left to the environment because an unset
 * KORA_BASE_URL put `undefined` into axios, and every call then failed with
 * "Invalid URL" — which looks like a network fault or a bad key and is
 * neither. There is one host for both modes (Kora separates test from live by
 * KEY, not by hostname), so a default cannot silently point a sandbox run at
 * production.
 *
 * `||`, not `??`: an unset env var arrives as an empty string, which `??`
 * passes straight through. That exact mistake cost a debugging session on the
 * probe, where seven auth candidates all failed before leaving the machine.
 */
const KORA_BASE = (config.kora.KORA_BASE_URL || '').trim() || 'https://api.korapay.com/merchant';

const koraApi: AxiosInstance = axios.create({
    baseURL: KORA_BASE,
    headers: {
        Authorization: authHeader(),
        'Content-Type': 'application/json',
    },
    timeout: 20000,
    // IPv4. The last provider's host resolved to AAAA records with no route
    // from the office network, and half of every timeout was spent on
    // addresses that could never answer.
    family: 4,
});

/**
 * ── The envelope ──────────────────────────────────────────────────────
 *
 * Every Kora response is { status, message, data }.
 *
 * `status` is not the HTTP status. A 200 carrying a false `status` is a
 * failure, which is the shape that catches people out: axios resolves, the
 * code reads `data`, and the data is whatever a failed call returns.
 *
 * ── And it is not reliably a boolean ──────────────────────────────────
 *
 * Their own reference documents it as `string` in the field table, shows
 * `"status": "true"` QUOTED in the success example, and `"status": false`
 * UNQUOTED in the error example on the same page. All three disagree.
 *
 * This matters in the dangerous direction. A strict `status === false` check
 * — which is what this file had — misses a string `"false"` entirely, so a
 * failed call sails through as a success and the caller reads whatever `data`
 * a failure carries. On a card endpoint that means treating a card that was
 * never created as though it were.
 *
 * So `isFailure` accepts either form, and the type admits both rather than
 * asserting a shape the vendor contradicts.
 */
interface KoraEnvelope<T> {
    status: boolean | string;
    message: string;
    data: T;
}

/** True only for an explicit false, in either form. */
function isFailure(status: unknown): boolean {
    if (status === false) return true;
    if (typeof status === 'string') return status.trim().toLowerCase() === 'false';
    return false;
}

/**
 * The reason a validation failed, as deep as Kora puts it.
 *
 * Their top-level `message` for a 400 is the constant string "Invalid request
 * data", which says nothing. The useful part is per-field, in `data`:
 *
 *   { "status": false, "message": "Invalid request data",
 *     "data": { "amount": { "message": "amount is required", … } } }
 *
 * Flattened to "amount: amount is required" so the real reason reaches a log
 * and a probe instead of a generic sentence that sends somebody reading the
 * wrong part of the payload.
 */
function fieldErrors(data: unknown): string {
    if (!data || typeof data !== 'object' || Array.isArray(data)) return '';

    const parts: string[] = [];

    for (const [field, detail] of Object.entries(data as Record<string, unknown>)) {
        if (detail && typeof detail === 'object') {
            const d = detail as { message?: unknown; customErrorMessage?: unknown };
            const msg = d.message ?? d.customErrorMessage;
            if (typeof msg === 'string' && msg) parts.push(`${field}: ${msg}`);
        } else if (typeof detail === 'string' && detail) {
            parts.push(`${field}: ${detail}`);
        }
    }

    return parts.join('; ');
}

/**
 * Calls whose path contains a card reference.
 *
 * Only for these can a 404 honestly be read as "no such card". Listed
 * explicitly rather than inferred from the context string, so adding a call
 * is a decision about what its 404 means rather than an accident of naming.
 */
const CARD_SCOPED = new Set([
    'getCard',
    'fundCard',
    'withdrawFromCard',
    'setCardStatus',
    'terminateCard',
    'listCardEvents',
]);

function toCardError(context: string, error: any): CardError {
    const httpStatus: number | undefined = error?.response?.status;

    /**
     * The per-field reason, where there is one, because the top-level message
     * for a 400 is the constant "Invalid request data".
     *
     * Without this, every validation failure in the logs looks identical and
     * the actual field is one level down in a payload nobody thinks to open.
     */
    const detail = fieldErrors(error?.response?.data?.data);
    const topMessage: string =
        error?.response?.data?.message ?? error?.message ?? 'Unknown error';
    const providerMessage = detail ? `${topMessage} (${detail})` : topMessage;

    // Message only. A card response from Kora carries `pan` and `cvv` in
    // plain text, and the error path is exactly where nobody checks.
    clog.error(`Kora [${context}] failed`, { httpStatus, providerMessage });

    const base = { providerMessage, httpStatus };

    if (!httpStatus) {
        return cardError('PROVIDER_UNAVAILABLE', 'Cards are briefly unavailable. Try again in a moment.', base);
    }

    /**
     * ── 401 and 403 are different problems ───────────────────────────
     *
     * Their own table draws the line: 401 is "an invalid secret key, public
     * key or an improperly formed authorization header", while 403 is
     * "permission has not been granted to the resource".
     *
     * These were handled together, and the cost was immediate: a live 403
     * reading "Merchant does not have access to card issuance, please contact
     * support" produced the log line "KORA REJECTED OUR CREDENTIALS — check
     * the header" for an account whose credentials were working. The fix was
     * an email to Kora; the log pointed at an env var.
     */
    if (httpStatus === 403) {
        clog.error(
            'KORA HAS NOT ENABLED CARD ISSUING ON THIS ACCOUNT. The key is fine and the payload ' +
                'reached them — this is an entitlement. Ask Kora to enable card issuance for the ' +
                `merchant account. Their message: "${providerMessage}"`,
        );
        return cardError(
            'PROVIDER_NOT_ENTITLED',
            'Cards are not available on your account yet.',
            base,
        );
    }

    if (httpStatus === 401) {
        clog.error(
            'KORA REJECTED OUR CREDENTIALS — the header must be "Authorization: Bearer <key>". ' +
                'The client adds the prefix, so check KORA_SECRET_KEY is the right key for this mode ' +
                '(test keys and live keys are not interchangeable).',
        );
        return cardError('UNAUTHENTICATED', 'Cards are briefly unavailable. Try again in a moment.', base);
    }

    /**
     * 409 — already done.
     *
     * Their reference: "This indicates that an action meant to be performed
     * has already been carried out. Verify or query the transaction to confirm
     * the status."
     *
     * Which makes it the idempotency-collision signal, and NOT an error in the
     * ordinary sense. A retried card creation carrying the same reference
     * lands here, and the correct response is to go and fetch the thing that
     * already exists rather than to tell the user their request was invalid —
     * which is where an unclassified 4xx would have put it.
     *
     * Mapped to ALREADY_EXISTS so the service can act on it. Treating it as a
     * validation failure would mean a timeout followed by a retry reports
     * failure for a card that was successfully created.
     */
    if (httpStatus === 409) {
        clog.warn(`Kora [${context}] 409 — this action was already carried out`, base);
        return cardError('ALREADY_EXISTS', 'That has already been done.', base);
    }

    /**
     * ── A 404 means two very different things ─────────────────────────
     *
     * On a call that NAMES a card, it means that card does not exist. On a
     * call that does not — creating a cardholder, creating a card, listing —
     * there is no card to be missing, so a 404 is almost always the PATH.
     *
     * Worth separating because the wrong base URL is a live hazard here.
     * Kora's identity endpoints are documented at
     * `api.korapay.com/merchant/api/v1/...`, so KORA_BASE_URL has to include
     * `/merchant`. Set to `https://api.korapay.com` instead, every call 404s
     * — and mapped blindly, the integration reports "We could not find that
     * card" for a card it was just asked to create. That is a day spent on
     * the wrong question.
     */
    if (httpStatus === 404) {
        if (CARD_SCOPED.has(context)) {
            return cardError('CARD_NOT_FOUND', 'We could not find that card.', base);
        }

        clog.error(
            `KORA 404 ON ${context} — this call names no card, so suspect the PATH. ` +
                'KORA_BASE_URL should include /merchant, e.g. https://api.korapay.com/merchant',
            base,
        );
        return cardError(
            'PROVIDER_UNAVAILABLE',
            'Cards are briefly unavailable. Try again in a moment.',
            base,
        );
    }

    if (httpStatus === 429) {
        return cardError('RATE_LIMITED', 'Too many requests. Give it a moment.', base);
    }

    if (httpStatus >= 500) {
        return cardError('PROVIDER_UNAVAILABLE', 'Cards are briefly unavailable. Try again in a moment.', base);
    }

    // 4xx with a message. The issuing balance is the one worth separating:
    // it is OUR float, not the customer's money, and no amount of retrying
    // by them will help.
    if (/insufficient/i.test(providerMessage) && /issuing|balance/i.test(providerMessage)) {
        clog.error('KORA ISSUING BALANCE SHORT — card creation and funding will keep failing', {
            providerMessage,
        });
        return cardError('BUSINESS_WALLET_SHORT', 'Cards are briefly unavailable. Try again shortly.', base);
    }

    return cardError('INVALID_REQUEST', providerMessage, base);
}

async function request<T>(
    context: string,
    fn: () => Promise<{ data: KoraEnvelope<T> }>,
): Promise<Result<T>> {
    try {
        const res = await fn();
        const body = res.data;

        // A 2xx with a false `status` is a failure, in either the boolean or
        // the string form. See the envelope note above for why both.
        if (body && isFailure(body.status)) {
            const detail = fieldErrors((body as { data?: unknown }).data);
            const message = detail ? `${body.message} (${detail})` : body.message;

            clog.warn(`Kora [${context}] returned a false status`, { message });
            return err<T>(
                cardError('INVALID_REQUEST', body.message || 'That did not work.', {
                    providerMessage: message,
                }),
            );
        }

        return ok((body?.data ?? body) as T);
    } catch (e: any) {
        return err<T>(toCardError(context, e));
    }
}

/* ═══════════════════════════════════════════════════════════════════════
   Cardholders
   ═══════════════════════════════════════════════════════════════════════ */

export interface KoraCardholderPayload {
    first_name: string;
    last_name: string;
    email: string;

    /**
     * `phone_number`, and REQUIRED. Both of which contradict their docs.
     *
     * Their field table calls it `phone` and marks it Optional. The live
     * validator says otherwise: an empty body answers "phone_number is
     * required", and a body carrying `phone` gets the same complaint — so the
     * documented name is simply ignored.
     *
     * This was `phone?: string` here, which means every cardholder create
     * would have failed with a 422 naming a field we believed we were
     * sending. The sort of bug that survives a careful code review, because
     * the code matches the documentation exactly.
     */
    phone_number: string;
    gender: 'male' | 'female';
    date_of_birth: string;
    /**
     * Optional in OUR type, Required in their table.
     *
     * Deliberate, and it is what lets one adapter serve both of the shapes
     * their documentation describes: omitted here means the key is absent
     * from the JSON entirely, so the request carries `identity.image` alone.
     * Supplied — including as an empty string — means it is sent as given.
     *
     * Absent and empty are different requests and may validate differently,
     * which is exactly the thing worth being able to control.
     */
    selfie_reference?: string;
    address: {
        street: string;
        city: string;
        state: string;
        country: string;
        zip_code: string;
    };
    country_identity: {
        /** `bvn` for Nigeria, `national_id` elsewhere. */
        type: string;
        number: string;
        /** ISO-3166 alpha-2. */
        country: string;
    };
    identity: {
        type: 'nin' | 'voters_card' | 'drivers_license' | 'passport';
        number: string;
        /** Base64 of the document. */
        image: string;
        /** Optional here for the reason given on selfie_reference above. */
        id_front_reference?: string;
        id_back_reference?: string;
        country: string;
    };
}

export const createCardholder = (payload: KoraCardholderPayload) =>
    request<Record<string, any>>('createCardholder', () =>
        koraApi.post('/api/v1/cardholders', payload),
    );

/* ═══════════════════════════════════════════════════════════════════════
   Balances
   ═══════════════════════════════════════════════════════════════════════ */

/**
 * CONFIRMED against the live account: `GET /api/v1/balances`.
 *
 * Not `/api/v1/cards/balance`, which 404s with "Card not found" — because
 * `/api/v1/cards/:reference` matched it and read "balance" as a card
 * reference. Worth knowing as a route shape: anything appended to
 * `/api/v1/cards/` is treated as a card id.
 *
 * The response is keyed by currency:
 *
 *   { "NGN": { pending_balance, available_balance },
 *     "USD": { pending_balance, available_balance, issuing_balance } }
 *
 * `issuing_balance` appears under USD and nowhere else, which is the clearest
 * confirmation yet that the card float is a single central USD pot — and that
 * USD is the only currency cards can be issued in.
 */
export const getBalances = () =>
    request<Record<string, Record<string, number>>>('getBalances', () =>
        koraApi.get('/api/v1/balances'),
    );

/**
 * The card float, as a decimal string.
 *
 * Separate from `available_balance`, and the distinction matters: the
 * available balance is the merchant wallet, while `issuing_balance` is the pot
 * that card creation and funding draw down. A healthy wallet with an empty
 * issuing balance fails every card operation, and the 422 it produces reads
 * like a validation error — which is how three wrong theories got chased on
 * the previous provider before "the float is empty" turned out to be it.
 *
 * Returns null when the field is absent rather than 0, because "we could not
 * read it" and "it is empty" warrant different responses: one is a monitoring
 * gap, the other is an operational alert.
 */
export async function issuingBalance(): Promise<Result<string | null>> {
    const res = await getBalances();
    if (!res.ok) return res;

    const usd = res.value?.USD;
    const raw = usd?.issuing_balance;

    if (typeof raw !== 'number' || !Number.isFinite(raw)) {
        clog.warn('Kora balances carried no USD.issuing_balance', {
            currencies: Object.keys(res.value ?? {}),
        });
        return ok(null);
    }

    return ok(String(raw));
}

/* ═══════════════════════════════════════════════════════════════════════
   Document verification — the closest thing to an image upload
   ═══════════════════════════════════════════════════════════════════════ */

/**
 * ⚠ A LEAD, not a confirmed answer to the reference question.
 *
 * Kora never documented what `selfie_reference`, `id_front_reference` and
 * `id_back_reference` are or where they come from. This endpoint is the only
 * documented Kora call that takes an image and gives back a reference, which
 * makes it the strongest candidate by a distance.
 *
 * Two things recommend it:
 *
 *   `document_front` accepts "a public HTTPS image URL or Base64 JPEG/PNG
 *   data URI" — both of which we already have, so no new capture is needed
 *   either way.
 *
 *   It returns `data.reference` as a `DV-` string, which is the shape a
 *   `_reference` field wants.
 *
 * And one thing argues against it: a verification covers the front AND back
 * together and yields ONE reference, while the card payload asks for three
 * separate ones. So either the card API wants the same DV reference in all
 * three fields, or there is a per-image upload nobody has published. That
 * mismatch is exactly why this is wired up as a client call and NOT yet
 * joined to `ensureCustomer` — guessing would build a multi-step identity
 * flow on an inference.
 *
 * Also note the shape of the flow if this is right: verification is
 * ASYNCHRONOUS. The create returns `status: "processing"`, and the verdict
 * arrives on `identity.document_verification.completed` as one of
 * `authentic`, `suspicious`, `tampered` or `failed`. Cardholder creation
 * would then be two phases with a wait between them, which is a real design
 * change rather than an extra field.
 */
export interface KoraDocumentVerificationPayload {
    /** The document number. 3–64 characters. */
    id: string;
    /** ISO alpha-2, lowercase in their example (`ng`). */
    country: string;
    /** Narrower than the card API's enum — no voters_card here. */
    type: 'passport' | 'drivers_license' | 'national_id';
    /** Public HTTPS URL, or a `data:image/jpeg;base64,…` URI. */
    document_front: string;
    /** Required for two-sided documents. */
    document_back?: string;
    /** Compared against what they extract, so send them when known. */
    first_name?: string;
    last_name?: string;
    /** YYYY-MM-DD. */
    date_of_birth?: string;
    /** With country code, leading `+`. */
    phone?: string;
    /** Must be true. Their field, their wording. */
    verification_consent: boolean;
    requester?: { first_name: string; last_name: string };
}

/**
 * `idempotencyKey` is worth always passing.
 *
 * A document verification is a billable identity check, and a retry after a
 * timeout without one is a second charge for the same document — the same
 * mistake the previous provider's ₦50 KYC fee made expensive.
 */
export const createDocumentVerification = (
    payload: KoraDocumentVerificationPayload,
    idempotencyKey?: string,
) =>
    request<Record<string, any>>('createDocumentVerification', () =>
        koraApi.post('/api/v1/identities/verifications/documents', payload, {
            ...(idempotencyKey ? { headers: { 'idempotency-key': idempotencyKey } } : {}),
        }),
    );

export const getDocumentVerification = (reference: string) =>
    request<Record<string, any>>('getDocumentVerification', () =>
        koraApi.get(`/api/v1/identities/verifications/documents/${reference}`),
    );

/* ═══════════════════════════════════════════════════════════════════════
   Cards
   ═══════════════════════════════════════════════════════════════════════ */

export interface KoraCreateCardPayload {
    /** USD only — Kora issues nothing else. */
    currency: string;
    amount: number;
    card_holder_reference: string;
    /** Ours. The idempotency handle. */
    reference: string;
    /** Only `virtual` is issuable. */
    type: 'virtual' | 'physical';
    /** Lowercase on the wire. */
    brand: 'visa' | 'mastercard';
}

export const createCard = (payload: KoraCreateCardPayload) =>
    request<Record<string, any>>('createCard', () => koraApi.post('/api/v1/cards', payload));

/**
 * The full card — INCLUDING `pan` and `cvv`.
 *
 * Kora has no decrypt flag and no masked variant: this single endpoint is
 * both "show me the card" and "show me the secrets". That is why the adapter
 * strips the sensitive fields in getCard and only revealCard passes them
 * through. Without that, the port's distinction between a loggable object
 * and a PAN would exist in name only.
 *
 * Every caller of this function is handling cardholder data and is in PCI
 * scope. There are two of them, both in the adapter, and there should never
 * be a third.
 */
export const getCardRaw = (cardReference: string) =>
    request<Record<string, any>>('getCard', () => koraApi.get(`/api/v1/cards/${cardReference}`));

export const listCards = (params?: {
    status?: string;
    type?: string;
    start_date?: string;
    end_date?: string;
}) => request<any>('listCards', () => koraApi.get('/api/v1/cards', { params }));

export const fundCard = (cardReference: string, body: {
    reference: string;
    amount: number;
    description?: string;
}) => request<Record<string, any>>('fundCard', () =>
    koraApi.post(`/api/v1/cards/${cardReference}/fund`, body),
);

export const withdrawFromCard = (cardReference: string, body: {
    reference: string;
    amount: number;
    description?: string;
}) => request<Record<string, any>>('withdrawFromCard', () =>
    koraApi.post(`/api/v1/cards/${cardReference}/withdraw`, body),
);

/**
 * Activate or suspend.
 *
 * ⚠ TWO THINGS TO CONFIRM against a real call.
 *
 * The path. This endpoint and the events one are documented under `/api/i/`
 * while everything else is `/api/v1/`. Probably a typo in their docs, but
 * guessing wrong gives a 404 that reads like a missing card. KORA_STATUS_PATH
 * exists so it can be corrected without a deploy.
 *
 * The verb. Their parameter table says `action` is `activate` or
 * `deactivate`; the sample request immediately below it sends `suspend`.
 * One of the two is wrong, and the failure is a 400 rather than anything
 * dangerous, so `deactivate` is used — it is the documented enum — and
 * KORA_SUSPEND_ACTION overrides it if the sample turns out to be right.
 */
const STATUS_PATH = config.kora.KORA_STATUS_PATH ?? '/api/i';

export const setCardStatus = (cardReference: string, action: string, reason: string) =>
    request<Record<string, any>>('setCardStatus', () =>
        koraApi.patch(`${STATUS_PATH}/cards/${cardReference}/status`, { action, reason }),
    );

export const terminateCard = (cardReference: string, reason: string, initiator?: string) =>
    request<Record<string, any>>('terminateCard', () =>
        koraApi.patch(`/api/v1/cards/${cardReference}/terminate`, {
            reason,
            ...(initiator ? { initiator } : {}),
        }),
    );

/**
 * Per-card event history.
 *
 * The capability Payshiga lacked entirely. With this, a card's history can
 * be RECONCILED against the provider rather than merely accumulated from
 * webhooks — which means a missed delivery is recoverable instead of a
 * permanently missing row.
 */
export const listCardEvents = (cardReference: string, params?: {
    start_date?: string;
    end_date?: string;
    page?: number;
    limit?: number;
}) => request<any>('listCardEvents', () =>
    koraApi.get(`${STATUS_PATH}/cards/${cardReference}/events`, { params }),
);