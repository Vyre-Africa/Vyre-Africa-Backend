// src/cards/core/types.ts
//
// The domain. Nothing in this file knows a provider exists.
//
// Everything above the adapter layer — services, controllers, workers, the
// mobile API — speaks these types and only these types. The moment a
// Payshiga field name leaks into a service signature, swapping providers
// stops being a config change and becomes a refactor, which is the whole
// thing this folder exists to prevent.

/* ═══════════════════════════════════════════════════════════════════════
   Money
   ═══════════════════════════════════════════════════════════════════════ */

/**
 * A decimal STRING, not a number.
 *
 * Payshiga returns `amount: 10` and `fee: 0` as JSON numbers, which is the
 * normal thing for an API to do and the wrong thing to carry around. Two
 * reasons it is converted at the adapter boundary and never after:
 *
 *   A float cannot hold a decimal cent exactly, and card balances are
 *   summed from many small charges — exactly the pattern where the error
 *   accumulates visibly.
 *
 *   The rest of this codebase is already on Decimal (DecimalUtil, Prisma
 *   Decimal columns), and a card balance that disagrees with the ledger by
 *   a rounding step is worse than one that is plainly broken.
 */
export type Decimal = string;

export interface Money {
    amount: Decimal;
    /** ISO-4217, uppercase. */
    currency: string;
}

export const money = (amount: Decimal, currency: string): Money => ({
    amount,
    currency: currency.toUpperCase(),
});

/* ═══════════════════════════════════════════════════════════════════════
   Card
   ═══════════════════════════════════════════════════════════════════════ */

/**
 * ── Why PENDING exists ────────────────────────────────────────────────
 *
 * Issuing is not always synchronous. Payshiga returns a card from
 * /cards/generate and then ALSO fires `virtualcard.created.success`, which
 * means the row can exist before the provider considers it live. A card
 * shown as ACTIVE that declines on first use is worse than one that says it
 * is still being set up.
 *
 * ── Why EXPIRED is separate from TERMINATED ───────────────────────────
 *
 * Both are final and neither can be undone, but they are different news.
 * An expired card reached the end of its validity and is replaced as a
 * matter of course; a terminated one was killed, sometimes by the provider
 * itself. Collapsing them would have the UI offer "get a new one" to
 * somebody whose card was shut down for fraud.
 *
 * Both also return the remaining balance to the issuing float, which is a
 * real ledger movement — a card that dies holding $40 must not simply show
 * zero and lose the money in the gap.
 *
 * ── Why TERMINATED is separate from FROZEN ────────────────────────────
 *
 * FROZEN is reversible, TERMINATED is not, and on Payshiga a card can reach
 * TERMINATED without anyone asking: repeated declines kill it permanently
 * (`virtualcard.transaction.declined.terminated`, which even reports the
 * balance at the moment it died). Collapsing the two into one "inactive"
 * state would let the UI offer an unfreeze that can never work.
 */
export type CardStatus = 'PENDING' | 'ACTIVE' | 'FROZEN' | 'TERMINATED' | 'EXPIRED';

/**
 * VERVE is Nigeria's domestic scheme — confirmed from Payshiga's own
 * validation error, which lists VISA, MASTERCARD, VERVE. Worth having: a
 * Verve card is cheaper to run and accepted everywhere locally, while it is
 * useless for the international checkout a dollar card exists for.
 */
export type CardBrand = 'VISA' | 'MASTERCARD' | 'VERVE';

/**
 * Modelled before it exists, deliberately.
 *
 * Payshiga has not built physical cards yet — confirmed with them, and their
 * generate endpoint says the same ("type must be one of the following
 * values: virtual"). A domain that cannot express a physical card would need
 * changing in every layer on the day one ships; this way only the adapter
 * does.
 *
 * The two are not interchangeable in the UI. A physical card has a delivery
 * address, a shipping state and a PIN, and none of those exist for a virtual
 * one — so the screens will need to know which they are looking at well
 * before the backend can issue one.
 */
export type CardType = 'VIRTUAL' | 'PHYSICAL';

export interface Card {
    /** Vyre's id. The provider's lives in providerCardId. */
    id: string;
    userId: string;

    provider: ProviderName;
    /** The provider's own id. Opaque above the adapter layer. */
    providerCardId: string;

    status: CardStatus;
    brand: CardBrand;
    type: CardType;
    /** User-chosen, for telling several cards apart. */
    label: string | null;

    /** Display only — the full number never lives in this type. */
    last4: string | null;

    /**
     * The BIN. Not sensitive, and genuinely useful.
     *
     * Six digits identify the issuer and scheme but not the card, so this is
     * safe to store, log and show. It is what lets a UI pick the right
     * artwork without a PAN anywhere near it, and what lets a support agent
     * identify which card somebody means.
     */
    firstSix: string | null;
    expiryMonth: number | null;
    expiryYear: number | null;

    balance: Money;
    createdAt: Date;
    /** Set only on TERMINATED, with the reason if the provider gave one. */
    terminatedAt: Date | null;
    terminationReason: string | null;
}

/**
 * PAN, CVV, expiry. The reveal payload.
 *
 * Deliberately NOT part of `Card`, so that nothing can return it by
 * accident. The only legitimate journey for this type is provider → service
 * → HTTP response → user's screen, and then gone.
 *
 * Never log it. Never cache it — not in Redis, not in a TanStack query on
 * the client. Never persist it in any column, however encrypted. And keep it
 * out of scope where an exception could be thrown, because Sentry captures
 * local variables in a stack frame.
 */
export interface CardSecrets {
    pan: string;
    cvv: string;
    expiryMonth: number;
    expiryYear: number;
    /** The name embossed on the card, where the provider supplies one. */
    cardHolderName?: string;
}

/* ═══════════════════════════════════════════════════════════════════════
   Transactions
   ═══════════════════════════════════════════════════════════════════════ */

export type CardTransactionDirection = 'CREDIT' | 'DEBIT';

export type CardTransactionStatus = 'PENDING' | 'SUCCESS' | 'DECLINED' | 'REVERSED' | 'FAILED';

export interface CardTransaction {
    id: string;
    cardId: string;

    direction: CardTransactionDirection;
    status: CardTransactionStatus;

    amount: Money;
    fee: Money;

    /**
     * What the user actually paid, when it differs from `amount`.
     *
     * Payshiga's `virtualcard.transaction.crossborder` carries both `amount`
     * and `chargedAmount` — the second includes the conversion fee. Showing
     * only `amount` on a cross-border purchase understates the cost, and the
     * user reconciling against their balance will find the gap.
     */
    chargedAmount: Money | null;

    /** Merchant or narrative, as the provider described it. */
    description: string | null;
    /** Why a decline or failure happened, when the provider says. */
    reason: string | null;

    /** The provider's reference. The idempotency handle for reconciliation. */
    reference: string;
    occurredAt: Date;
}

/* ═══════════════════════════════════════════════════════════════════════
   Customers
   ═══════════════════════════════════════════════════════════════════════ */

/**
 * A provider-side identity, created once per user and reused for every card.
 *
 * Worth storing on the user row rather than deriving: on Payshiga a create
 * runs a live KYC check at ₦50 a time, billed to the business wallet. Doing
 * it twice costs twice and can leave one person holding two customer records.
 */
export interface ProviderCustomer {
    providerCustomerId: string;
    status: 'APPROVED' | 'PENDING' | 'REJECTED';
    /** Populated when REJECTED. Shown to the user, so keep it readable. */
    reason: string | null;

    /**
     * The provider recognised this person and returned the existing record
     * rather than creating one.
     *
     * Payshiga reports it as `existing: false` on a fresh create, which is
     * undocumented and more useful than it looks: it means a repeated
     * create is safe, and it tells us whether the \u20a650 KYC fee was actually
     * charged. Without it, a retry after a timeout is indistinguishable from
     * a duplicate, and reconciling the business wallet means guessing.
     *
     * Optional because a provider that does not say leaves it undefined,
     * which is honestly different from false.
     */
    alreadyExisted?: boolean;
}

export interface CustomerIdentity {
    email: string;
    firstName: string;
    lastName: string;
    /** E.164. */
    phoneNumber: string;
    /** YYYY-MM-DD. */
    dateOfBirth: string;

    address: {
        line1: string;
        line2?: string;
        house?: string;
        city: string;
        state: string;
        /** ISO-2, e.g. NG. */
        country: string;
        zipCode: string;
    };

    /**
     * Required by Kora, which takes `male` or `female` and nothing else.
     *
     * Optional here and NOT defaulted by the adapter, which is a deliberate
     * change from how this started. A default is wrong twice over: it is
     * wrong about a person, and it is wrong in a way the provider may catch
     * anyway, since a gender that contradicts the submitted document is
     * exactly what an identity check looks for. Better to ask.
     *
     * Didit supplies it as `gender`, valued `M`, `F` or `U`. `U` means the
     * document did not show one, so it cannot be mapped and has to be asked —
     * there is no third value to send.
     */
    gender?: 'male' | 'female';

    idType?: 'NIN' | 'PASSPORT' | 'DRIVER_LICENSE' | 'VOTER_CARD';
    idNumber?: string;

    /**
     * The country that ISSUED the document, alpha-2.
     *
     * Not the same field as `address.country`, and Kora asks for both
     * separately: `identity.country` is "the country as specified on the
     * identity document" while `address.country` is where the person lives.
     * They differ for anyone holding a foreign passport — a Nigerian resident
     * with a UK passport is GB on one and NG on the other — and sending the
     * address country for both is the easy mistake.
     *
     * Didit gives it as `issuing_state`, which is alpha-3, so it needs
     * `toAlpha2()` before it goes anywhere near a provider.
     *
     * Falls back to the address country when absent, which is right far more
     * often than not and is at least a value the provider will accept.
     */
    documentCountry?: string;

    /** URLs, not uploads — both sides of the document where there are two. */
    documentUrl?: string;
    documentBackUrl?: string;
    profileImageUrl?: string;

    /**
     * The document front as base64, when the caller already has the bytes.
     *
     * Preferred over `documentUrl` where both are present, because there is
     * no reason to fetch something already in hand.
     *
     * Added because the adapter could only produce `identity.image` by
     * downloading from `documentUrl` through an allowlist — which made the
     * cardholder call impossible to exercise without a Didit URL and a
     * configured host. A provider adapter that cannot be run end to end
     * outside production is one whose mapping stays unverified until a real
     * customer meets it.
     *
     * It also saves a round trip for any caller that has the bytes for
     * another reason, which is the usual case once an upload step exists.
     */
    documentImageBase64?: string;

    /**
     * Handles to images already uploaded to the provider.
     *
     * The "upload first, then reference it" pattern, which Kora uses for all
     * three of its image fields: `selfie_reference`,
     * `identity.id_front_reference` and `identity.id_back_reference` are
     * Required and none of them takes bytes. Only `identity.image` does.
     *
     * On the domain type rather than cast onto it inside the adapter, which
     * is what this replaced. A cast to a shape the type does not have is not a
     * placeholder — it is a field nothing can ever populate, which is how
     * three Required values came to be sent as empty strings on every call.
     *
     * Still unfillable today: Kora's upload endpoint is not in the public
     * documentation. The difference is that the adapter now says so by name
     * instead of letting the provider reject it as a validation error.
     */
    imageReferences?: {
        selfie?: string;
        idFront?: string;
        idBack?: string;
    };

    /* ── Country-level identity ────────────────────────────────────────
       Separate from the ID DOCUMENT above, and providers treat it that
       way: Kora's cardholder payload has an `identity` block for the
       document and a `country_identity` block for the registry number
       behind it. One of the two below fills the second block.          */

    /**
     * Nigerian bank verification number.
     *
     * The documented choice for a Nigerian cardholder on both providers
     * evaluated. Kora's `country_identity.type` lists `bvn` and marks
     * `national_id` as being "for non-Nigerian cardholder".
     *
     * Vyre holds none. The Dojah route that collected it is retired and Didit
     * does not produce one, so filling this means a new screen asking for a
     * number people are reasonably wary of typing into an app.
     */
    bvn?: string;

    /**
     * Nigerian national identification number.
     *
     * Here because it is obtainable where the BVN is not: Didit's
     * `id_verifications[]` already carries the document number off a NIN slip
     * or national ID card, so the cardholder payload can be filled from a
     * verification the user has already completed, with no new input at all.
     * That is the prize, and it is worth one probe call to find out.
     *
     * ⚠ Whether Kora ACCEPTS it as `country_identity` for a Nigerian
     * cardholder is unconfirmed. Their documentation scopes `national_id` to
     * non-Nigerians, and separately never states that BVN is mandatory — so
     * the question is open rather than answered, and an adapter sending this
     * for country NG is reading a documented path's absence as permission.
     * One sandbox call settles it; see the note in the Kora adapter.
     *
     * Kora also requires the ID to show a date of birth, and says Nigerians
     * whose NIN slip does not can use the digital slip from the NINAuth app.
     * Worth knowing before it arrives as a wave of failed verifications.
     */
    nin?: string;
}

/* ═══════════════════════════════════════════════════════════════════════
   Provider identity
   ═══════════════════════════════════════════════════════════════════════ */

/**
 * Every provider the system knows about.
 *
 * A union rather than a string, so that adding one is a compile error
 * everywhere it needs handling instead of a runtime surprise in whichever
 * switch statement was forgotten.
 */
export type ProviderName = 'kora' | 'payshiga' | 'contro';

/** Written on every card row so the right adapter can be chosen later. */
export interface ProviderRef {
    provider: ProviderName;
    providerCardId: string;
}