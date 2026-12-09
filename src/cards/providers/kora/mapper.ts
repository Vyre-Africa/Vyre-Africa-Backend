// src/cards/providers/kora/mapper.ts
//
// Kora's shapes into ours.
//
// Unlike the previous provider, these field names come from documented
// response examples rather than from probing a live account — so they are
// well-founded but not yet confirmed against a real call. The probe is what
// confirms them.

import type {
    Card,
    CardBrand,
    CardSecrets,
    CardStatus,
    CardTransaction,
    CustomerIdentity,
    ProviderCustomer,
} from '../../core/types';
import { money } from '../../core/types';
import type { KoraCardholderPayload } from './client';

/* ═══════════════════════════════════════════════════════════════════════
   The cardholder payload
   ═══════════════════════════════════════════════════════════════════════ */

/**
 * Raw base64 into the data URL Kora actually wants.
 *
 * Their field table says `identity.image` is "String - Base64", which reads
 * as raw base64 and is not what the API accepts. The live validator:
 *
 *   "Invalid image, must be a valid base64 string with data url format,
 *    e.g. data:image/<png|jpeg|jpg>;base64,<base64String>"
 *
 * So the MIME type has to travel with the bytes. It is detected from the
 * base64 itself rather than carried alongside, because that works for every
 * source — an image fetched from Didit, one recompressed by sharp, one a
 * caller already had — without threading a content type through three
 * layers that do not otherwise care.
 *
 * The prefixes are deterministic: a JPEG's first three bytes are FF D8 FF,
 * which base64 always renders as `/9j/`, and a PNG's eight-byte signature
 * always renders as `iVBORw0KGgo`.
 *
 * Idempotent — a value that is already a data URL is returned untouched, so
 * a caller that has done this itself is not double-wrapped.
 */
export function toImageDataUrl(base64: string): string {
    const value = base64.trim();
    if (!value) return '';
    if (/^data:image\/(png|jpe?g);base64,/i.test(value)) return value;

    const clean = value.replace(/\s+/g, '');
    const mime = clean.startsWith('/9j/')
        ? 'image/jpeg'
        : clean.startsWith('iVBORw0KGgo')
          ? 'image/png'
          : // Unrecognised. JPEG is the better guess — it is what phone
            // cameras produce and what sharp is told to output here — and
            // Kora's own error names the formats it accepts, so a wrong guess
            // fails loudly rather than silently.
            'image/jpeg';

    return `data:${mime};base64,${clean}`;
}

/**
 * Assemble the cardholder request.
 *
 * Pure, and out here rather than inline in the adapter for one reason: it is
 * the most error-prone object in the integration — nineteen fields, two
 * nested objects, three of them conditional — and inline inside a method that
 * makes an HTTP call, it could only be checked by making one.
 *
 * ── Both documented shapes, from one function ─────────────────────────
 *
 * Kora's table marks `identity.image` (base64) AND three `_reference` fields
 * all Required, which cannot both be the live rule: the base64 covers only
 * the front of the document while the references cover front, back and a
 * selfie, so one is a strict subset of the other and almost certainly a
 * version left in the table.
 *
 * So this sends whichever it is given, with the distinction carried by
 * `undefined` versus a value:
 *
 *   undefined     the key is absent from the JSON entirely. The request is
 *                 the base64-only shape.
 *   ''            the key is sent, empty. A deliberate test of whether the
 *                 references are enforced at all.
 *   'DV-abc123'   sent as given. The references shape.
 *
 * Absent and empty are different requests and may validate differently,
 * which is the whole reason the two are distinguishable here.
 *
 * `identity.image` is always included, because we can always produce it and
 * because sending both satisfies whichever field their validator actually
 * reads. That is the cheapest available answer to a question their
 * documentation does not settle.
 */
export function toCardholderPayload(
    identity: CustomerIdentity,
    args: {
        /** Base64 of the document front. Empty when we had no URL. */
        imageBase64: string;
        useBvn: boolean;
        countryIdentityNumber: string;
        /** Pre-resolved alpha-2, both of them. */
        addressCountry: string;
        documentCountry: string;
        koraIdType: 'nin' | 'voters_card' | 'drivers_license' | 'passport';
    },
): KoraCardholderPayload {
    const refs = identity.imageReferences ?? {};

    return {
        first_name: identity.firstName,
        last_name: identity.lastName,
        email: identity.email,
        // `phone_number`, not `phone`, and not conditional — confirmed
        // required against the live validator, which ignores `phone`
        // entirely. The adapter guards for its presence.
        phone_number: identity.phoneNumber,
        // Guarded by the adapter, never defaulted — a guessed gender
        // contradicts the submitted document about half the time it is
        // guessed, which is precisely what an identity check looks for.
        gender: identity.gender as 'male' | 'female',
        date_of_birth: identity.dateOfBirth,
        ...(refs.selfie !== undefined ? { selfie_reference: refs.selfie } : {}),
        address: {
            street: identity.address.line1,
            city: identity.address.city,
            state: identity.address.state,
            country: args.addressCountry,
            zip_code: identity.address.zipCode,
        },
        country_identity: {
            // Driven by which number we hold rather than by the country. A
            // Nigerian with a BVN gets `bvn`; one with only a NIN gets
            // `national_id`, which their docs scope to non-Nigerians and
            // never actually forbid here.
            type: args.useBvn ? 'bvn' : 'national_id',
            number: args.countryIdentityNumber,
            country: args.addressCountry,
        },
        identity: {
            // `nin` is in Kora's own enum for this block, so a NIN slip is a
            // valid document whatever country_identity ends up carrying.
            type: args.koraIdType,
            number: identity.idNumber as string,
            // A data URL, not raw base64 — see toImageDataUrl.
            image: toImageDataUrl(args.imageBase64),
            ...(refs.idFront !== undefined ? { id_front_reference: refs.idFront } : {}),
            ...(refs.idBack !== undefined ? { id_back_reference: refs.idBack } : {}),
            // The DOCUMENT's issuing country, not the address's.
            country: args.documentCountry,
        },
    };
}

/**
 * JSON number to decimal string, at the boundary and nowhere else.
 *
 * Kora sends fees like `0.005` — fractions of a cent, on a USD card. Carried
 * as a float and summed over a few hundred transactions, that is exactly the
 * pattern where the error becomes visible in a balance a customer can see.
 */
const dec = (n: unknown): string => {
    if (typeof n === 'number' && Number.isFinite(n)) return String(n);
    if (typeof n === 'string' && n.trim() !== '') return n;
    return '0';
};

const toDate = (raw: unknown): Date => {
    const d = raw ? new Date(String(raw)) : new Date();
    return Number.isNaN(d.getTime()) ? new Date() : d;
};

/**
 * Kora's card statuses: active, pending, suspended, deactivated, terminated,
 * expired — documented as the filter values on GET /api/v1/cards and repeated
 * in the webhook status list.
 *
 * `deactivated` and `suspended` both mean frozen. Their own docs use the two
 * interchangeably — the status endpoint takes `deactivate` and answers
 * `"status": "suspended"` — so both map to FROZEN rather than one of them
 * falling through to PENDING.
 *
 * Anything unrecognised becomes PENDING, deliberately. A card wrongly shown
 * as PENDING is a support question; one wrongly shown as ACTIVE declines at
 * a checkout, in public.
 */
function toStatus(raw: unknown): CardStatus {
    switch (String(raw ?? '').toLowerCase()) {
        case 'active':
            return 'ACTIVE';
        case 'suspended':
        case 'deactivated':
        case 'inactive':
            return 'FROZEN';
        case 'terminated':
            return 'TERMINATED';
        case 'expired':
            return 'EXPIRED';
        default:
            return 'PENDING';
    }
}

/** Kora uses lowercase on the wire; VERVE is not offered. */
function toBrand(raw: unknown): CardBrand {
    return String(raw ?? '').toLowerCase() === 'mastercard' ? 'MASTERCARD' : 'VISA';
}

/**
 * Expiry, which Kora reports inconsistently.
 *
 * The card-details response shows `"expiry_year": "2023"` while the creation
 * webhook shows `"expiry_year": "25"` for the same field. Both are quoted
 * strings, so neither type nor name distinguishes them — only the length.
 *
 * Widened by century rather than by adding 2000, so this does not quietly
 * break in 2100 the way the obvious version does.
 */
function toExpiry(raw: Record<string, any>): { month: number | null; year: number | null } {
    const m = Number(raw.expiry_month);
    const rawYear = Number(raw.expiry_year);

    if (!Number.isFinite(m) || !Number.isFinite(rawYear)) return { month: null, year: null };

    const year =
        rawYear < 100 ? Math.floor(new Date().getFullYear() / 100) * 100 + rawYear : rawYear;

    return { month: m || null, year: year || null };
}

/**
 * A card, with the secrets removed.
 *
 * Kora's card-details endpoint returns `pan` and `cvv` in the same body as
 * everything else — there is no masked variant and no decrypt flag. So this
 * function reads only the safe fields and never copies the sensitive ones,
 * which is what keeps `Card` an object that can be logged, cached and stored.
 *
 * `toSecrets` is the only other reader of that response, and the only place
 * a PAN is allowed to exist.
 */
export function toCard(
    raw: Record<string, any>,
    ctx: { userId: string; vyreCardId: string },
): Card {
    const { month, year } = toExpiry(raw);

    return {
        id: ctx.vyreCardId,
        userId: ctx.userId,
        provider: 'kora',

        // Kora identifies cards by `reference` — ours, supplied at creation —
        // rather than by an id of its own. Every later call takes it, so it
        // is what belongs in providerCardId.
        providerCardId: String(raw.reference ?? ''),

        status: toStatus(raw.status),
        brand: toBrand(raw.brand),

        // Only virtual is issuable today, but the field is read rather than
        // hardcoded so a card issued later reports itself honestly.
        type: String(raw.type ?? 'virtual').toLowerCase() === 'physical' ? 'PHYSICAL' : 'VIRTUAL',

        // Kora has no label concept. Labels live on our own row.
        label: null,

        last4: raw.last_four ?? null,
        firstSix: raw.first_six ?? null,
        expiryMonth: month,
        expiryYear: year,

        // USD throughout — Kora issues nothing else — but read rather than
        // assumed, so a future currency does not silently mislabel amounts.
        balance: money(dec(raw.balance), String(raw.currency ?? 'USD')),
        createdAt: toDate(raw.date_created),
        terminatedAt: null,
        terminationReason: null,
    };
}

/**
 * PAN, CVV, expiry.
 *
 * Returns null when the card has not provisioned — a pending card has no
 * number, and an object full of empty strings is worse than an honest
 * failure because the user retries something that cannot work.
 */
export function toSecrets(raw: Record<string, any>): CardSecrets | null {
    const { month, year } = toExpiry(raw);
    if (!raw?.pan || !raw?.cvv || !month || !year) return null;

    return {
        pan: String(raw.pan).replace(/\s+/g, ''),
        cvv: String(raw.cvv),
        expiryMonth: month,
        expiryYear: year,
        cardHolderName:
            raw.holder_name ??
            [raw.card_holder?.first_name, raw.card_holder?.last_name].filter(Boolean).join(' ') ??
            undefined,
    };
}

/**
 * The cardholder.
 *
 * Kora's documented response echoes the submitted fields and shows no
 * status, so there is no KYC verdict to read — unlike the previous provider,
 * which answered APPROVED or REJECTED inline. Treated as APPROVED on a
 * successful call, and the probe should confirm whether a reference field
 * exists under another name.
 */
export function toCardholder(raw: Record<string, any>): ProviderCustomer {
    return {
        providerCustomerId: String(raw?.reference ?? raw?.id ?? raw?.card_holder_reference ?? ''),
        status: 'APPROVED',
        reason: null,
    };
}

/**
 * One row from the per-card events endpoint.
 *
 * These are lifecycle events — Creation, Funding, deactivation, activation,
 * termination — with a `reason` and a `creator`, not a merchant ledger. They
 * carry no amount and no currency, which means the events endpoint answers
 * "what happened to this card" and NOT "what was spent on it".
 *
 * Spending comes from the transaction webhooks, which do carry amount, fee
 * and card_balance. So a complete history needs both sources: events for the
 * lifecycle, webhooks for the money.
 */
export function toCardEvent(raw: Record<string, any>, vyreCardId: string): CardTransaction | null {
    if (!raw?.reference) return null;

    const name = String(raw.event ?? '').toLowerCase();
    const isCredit = name.includes('funding') || name.includes('refund') || name.includes('reversal');

    return {
        id: String(raw.reference),
        cardId: vyreCardId,
        direction: isCredit ? 'CREDIT' : 'DEBIT',
        status: 'SUCCESS',
        // No amounts on this endpoint. Zero rather than a guess — and the
        // reason the money has to come from the webhook stream.
        amount: money('0', 'USD'),
        fee: money('0', 'USD'),
        chargedAmount: null,
        description: raw.event ?? null,
        reason: raw.reason ?? null,
        reference: String(raw.reference),
        occurredAt: toDate(raw.date),
    };
}