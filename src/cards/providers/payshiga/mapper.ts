// src/cards/providers/payshiga/mapper.ts
//
// Payshiga's shapes into ours.
//
// ── Confirmed against a real card ────────────────────────────────────
//
// Field names below come from an actual POST /cards/generate and the GET
// that followed, not from the documentation — which describes neither
// response. The surprises are worth stating, because each one would have
// been a silent mis-map:
//
//   isVirtual   a BOOLEAN, not a `type` string. There is no type field.
//   cardNo      the PAN. Not `pan`, not `cardNumber`.
//   name        the cardholder name, sitting under the most generic key
//               on the object.
//   balance     a plain number with `currency` beside it, so Money has to
//               be assembled from two fields.
//   frozenAt    set at creation, to the same timestamp as createdAt, on a
//               card nobody froze. It cannot be read as "this card is
//               frozen" — see toStatus.
//
// And what is NOT there: no expiry, in any spelling, on either the masked
// or the decrypted response. No CVV either. Both are presumably populated
// once the card leaves PENDING, which is the state every observation so far
// was made in.
//
import type {
    Card,
    CardBrand,
    CardType,
    CardSecrets,
    CardStatus,
    CardTransaction,
    Money,
    ProviderCustomer,
} from '../../core/types';
import { money } from '../../core/types';

/** First present, non-empty value among several candidate keys. */
function pick<T = any>(src: Record<string, any>, keys: string[]): T | null {
    for (const k of keys) {
        const v = src?.[k];
        if (v !== undefined && v !== null && v !== '') return v as T;
    }
    return null;
}

/**
 * JSON number to decimal string, at the boundary and nowhere else.
 *
 * `String(n)` rather than `n.toFixed(2)`: the number of minor units is a
 * property of the currency, and fixing it at two is wrong for JPY and for
 * most crypto. Downstream formatting already knows the currency; this only
 * has to avoid introducing float error of its own.
 */
const dec = (n: unknown): string => {
    if (typeof n === 'number' && Number.isFinite(n)) return String(n);
    if (typeof n === 'string' && n.trim() !== '') return n;
    return '0';
};

/**
 * Payshiga's card status vocabulary.
 *
 * PENDING is confirmed: a freshly generated card reports it, and in that
 * state it has no number, no balance and no manageable existence — lock,
 * unlock and label all answer 404 "Card not found". So PENDING is not a
 * cosmetic staging label, it means the card does not really exist yet.
 *
 * The rest are still inferred. A locked card's status could not be observed
 * because locking a PENDING card is impossible, so the FROZEN list is a
 * guess and should be confirmed once a card reaches ACTIVE.
 *
 * Anything unrecognised becomes PENDING rather than ACTIVE, deliberately. A
 * card wrongly shown as PENDING is a support question; one wrongly shown as
 * ACTIVE declines at a checkout, in public.
 */
function toStatus(raw: unknown): CardStatus {
    const s = String(raw ?? '').toUpperCase();
    if (['ACTIVE', 'ENABLED', 'LIVE', 'SUCCESS', 'APPROVED'].includes(s)) return 'ACTIVE';
    if (['LOCKED', 'FROZEN', 'DISABLED', 'INACTIVE', 'BLOCKED'].includes(s)) return 'FROZEN';
    if (['TERMINATED', 'CLOSED', 'DELETED', 'CANCELLED', 'CANCELED'].includes(s)) return 'TERMINATED';
    return 'PENDING';
}

function toBrand(raw: unknown): CardBrand {
    return String(raw ?? '').toUpperCase() === 'MASTERCARD' ? 'MASTERCARD' : 'VISA';
}

const toDate = (raw: unknown): Date => {
    const d = raw ? new Date(String(raw)) : new Date();
    return Number.isNaN(d.getTime()) ? new Date() : d;
};

/**
 * Expiry, from whichever shape it arrives in.
 *
 * Card APIs disagree about this more than about anything else: separate
 * month and year fields, a combined "MM/YY", or an ISO date. A two-digit
 * year is widened to four by century rather than by a magic number, so this
 * does not quietly break in 2100 the way `2000 + yy` does.
 */
function toExpiry(src: Record<string, any>): { month: number | null; year: number | null } {
    const m = pick<number | string>(src, ['expiryMonth', 'expMonth', 'expiry_month', 'month']);
    const y = pick<number | string>(src, ['expiryYear', 'expYear', 'expiry_year', 'year']);

    if (m != null && y != null) {
        const yr = Number(y);
        return {
            month: Number(m) || null,
            year: yr < 100 ? Math.floor(new Date().getFullYear() / 100) * 100 + yr : yr || null,
        };
    }

    const combined = pick<string>(src, ['expiry', 'expiryDate', 'expiration']);
    if (typeof combined === 'string' && combined.includes('/')) {
        const [mm, yy] = combined.split('/').map((p) => Number(p.trim()));
        return {
            month: mm || null,
            year: yy < 100 ? Math.floor(new Date().getFullYear() / 100) * 100 + yy : yy || null,
        };
    }

    return { month: null, year: null };
}

export function toCard(
    raw: Record<string, any>,
    ctx: { userId: string; vyreCardId: string; currency: string },
): Card {
    const { month, year } = toExpiry(raw);

    // The card's own currency, not the caller's. A request for one currency
    // can be answered with a card in another, and every amount shown against
    // it afterwards depends on getting this right.
    const currency = String(raw.currency ?? ctx.currency).toUpperCase();

    return {
        id: ctx.vyreCardId,
        userId: ctx.userId,
        provider: 'payshiga',
        providerCardId: String(raw.id ?? ''),

        status: toStatus(raw.status),
        brand: toBrand(raw.brand),

        // A boolean, not a string. There is no `type` on the object at all,
        // and `isVirtual: false` is the only thing that would ever indicate
        // a physical card — a product Payshiga has not built yet.
        type: raw.isVirtual === false ? 'PHYSICAL' : 'VIRTUAL',

        label: raw.label ?? null,

        // Null until the card leaves PENDING. Rendering it as "••••" rather
        // than an empty gap is the UI's job; the absence is real.
        last4: raw.last4 ?? (typeof raw.cardNo === 'string' ? raw.cardNo.slice(-4) : null),

        // Payshiga returns no first_six. The BIN can only be sliced off the
        // full number, which is null until a card leaves PENDING — so this
        // is null for most of a Payshiga card's observable life.
        firstSix: typeof raw.cardNo === 'string' && raw.cardNo.length >= 6
            ? raw.cardNo.slice(0, 6)
            : null,
        expiryMonth: month,
        expiryYear: year,

        // `balance` is a bare number and `currency` is a sibling, so Money
        // is assembled from two fields rather than read from one.
        balance: money(dec(raw.balance), currency),
        createdAt: toDate(raw.createdAt),

        // NOT derived from `frozenAt`.
        //
        // That field is populated at creation, with the same timestamp as
        // createdAt, on a card nobody has touched. Treating it as "this card
        // is frozen" would mark every newly issued card frozen the moment it
        // appears. Status is the only thing that says.
        terminatedAt: null,
        terminationReason: null,
    };
}

/**
 * The decrypted card.
 *
 * Returns null when no PAN came back, rather than an object with empty
 * strings — a reveal that silently produces a blank card is worse than one
 * that reports it could not read it, because the user retries a thing that
 * will never work.
 */
export function toSecrets(raw: Record<string, any>): CardSecrets | null {
    // `cardNo` is the confirmed name. The others stay as fallbacks only
    // because no card has yet been observed in a state where this field is
    // populated — it was null on every PENDING read.
    const pan = pick<string>(raw, ['cardNo', 'cardNumber', 'pan', 'number']);
    const cvv = pick<string>(raw, ['cvv', 'cvv2', 'cvc', 'securityCode']);
    const { month, year } = toExpiry(raw);

    if (!pan || !cvv || !month || !year) return null;

    return {
        pan: String(pan).replace(/\s+/g, ''),
        cvv: String(cvv),
        expiryMonth: month,
        expiryYear: year,
        // `name` — confirmed, and the most generic key on the object.
        cardHolderName: pick<string>(raw, ['name', 'cardHolderName', 'nameOnCard']) ?? undefined,
    };
}

/**
 * KYC outcome.
 *
 * A rejection is NOT a transport error — Payshiga answers 201 with
 * `status: "REJECTED"` and a reason — so it must not be mapped to a
 * CardError. The caller needs to show the user why, and a thrown error loses
 * that reason on the way up.
 */
export function toCustomer(raw: Record<string, any>): ProviderCustomer {
    const status = String(raw?.status ?? '').toUpperCase();
    return {
        providerCustomerId: String(raw?.id ?? ''),
        status: status === 'APPROVED' ? 'APPROVED' : status === 'REJECTED' ? 'REJECTED' : 'PENDING',
        reason: raw?.reason ?? null,
        // Undocumented, present on a real 201.
        ...(typeof raw?.existing === 'boolean' ? { alreadyExisted: raw.existing } : {}),
    };
}

/**
 * ── The customer response, from a live create ─────────────────────────
 *
 * Confirmed field names, so this one is not guessing:
 *
 *   id email secondaryEmail firstName lastName city state country zipCode
 *   line1 line2 phoneNumber house dateOfBirth idType idNumber document
 *   document2 imageURL reference createdAt status businessId reason
 *   bvnVid ninVid businessName rcNumber existing
 *
 * Three things worth knowing beyond the names:
 *
 *   `status: "APPROVED"` came back for a Nigerian customer sent WITHOUT a
 *   bvn, so the documented "conditionally required for NG" is not enforced.
 *   Card issuance does not need a BVN step.
 *
 *   `bvnVid` and `ninVid` exist and were null. They are where a verified
 *   BVN or NIN lands once supplied, which is worth having if a later
 *   compliance requirement needs evidence of which was checked.
 *
 *   `house` came back populated ("KMQ") on a request that did not send one,
 *   so Payshiga assigns it. Do not treat it as an echo of our input.
 *
 *   The profile image key is `imageURL`, not `profileImage` — the request
 *   field and the response field have different names.
 */

/**
 * One row from /transactions.
 *
 * Only rows with a `cardId` belong to a card at all — the same endpoint
 * carries deposits, swaps and bill payments, which have nothing to do with
 * cards and must not end up in a card's history.
 */
export function toCardTransaction(raw: Record<string, any>, vyreCardId: string): CardTransaction | null {
    if (!raw?.cardId) return null;

    const currency = String(raw.currency ?? 'NGN').toUpperCase();
    const status = String(raw.status ?? '').toUpperCase();

    return {
        id: String(raw.id),
        cardId: vyreCardId,
        direction: String(raw.type ?? '').toUpperCase() === 'CREDIT' ? 'CREDIT' : 'DEBIT',
        status:
            status === 'SUCCESS' || status === 'SUCCESSFUL' || status === 'COMPLETED'
                ? 'SUCCESS'
                : status === 'DECLINED'
                  ? 'DECLINED'
                  : status === 'REVERSED'
                    ? 'REVERSED'
                    : status === 'FAILED'
                      ? 'FAILED'
                      : 'PENDING',
        amount: money(dec(raw.amount), currency),
        fee: money(dec(raw.fee), currency),
        chargedAmount: null,
        description: raw.description ?? raw.narrative ?? null,
        reason: raw.reason ?? null,
        reference: String(raw.reference ?? raw.id),
        occurredAt: toDate(raw.createdAt),
    };
}

export type Money_ = Money; // re-exported for the adapter's convenience