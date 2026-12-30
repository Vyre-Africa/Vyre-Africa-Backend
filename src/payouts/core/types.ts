// src/payouts/core/types.ts
//
// The vocabulary above the provider. Nothing here says "Kora".
//
// ── Money is a decimal string, everywhere ───────────────────────────
//
// Never a number. The same rule the card module follows, for the same
// reason: binary floating point cannot represent 0.1, and a cent lost per
// transfer is a reconciliation problem nobody enjoys. Conversion happens at
// the adapter boundary and nowhere above it.
//
// Kora accepts a numeric STRING on `destination.amount` — measured, not
// assumed: `"abc"` was refused with "must be a number" while `"9516251"`
// passed. So the string survives all the way to the wire and the adapter
// does not convert at all.

export interface Money {
    /** A decimal string: "100", "100.50". Never a float. */
    amount: string;
    /** ISO code. The DESTINATION's currency — see the note on PayoutRequest. */
    currency: string;
}

/* ═══════════════════════════════════════════════════════════════════════
   Destinations
   ═══════════════════════════════════════════════════════════════════════ */

/**
 * A discriminated union, because the three destinations share almost
 * nothing and a single flat shape with everything optional would make the
 * compiler useless exactly where mistakes cost money.
 *
 * Measured against the live API on 2 Dec:
 *
 *   bank, NGN     { bank, account }                          — that is ALL
 *   bank, USD     ten fields including a full address block
 *   mobileMoney   { mobile_number }                          — that is ALL
 *   crypto        { network, destination_address }
 */
export type PayoutDestination =
    | BankDestination
    | MobileMoneyDestination
    | CryptoDestination;

export interface BankDestination {
    kind: 'bank';

    /**
     * The bank identifier. Kora accepts EITHER the 3-digit legacy code or
     * the 6-digit NIBSS code and normalises internally — measured: Access
     * Bank resolved identically on 044 and 000014, echoing back whichever
     * was sent. 92 of 285 Nigerian banks have differing values in those two
     * columns, so this mattered: saved beneficiaries need no remapping.
     */
    bank: string;
    account: string;

    /**
     * ── Everything below is USD/international only ────────────────────
     *
     * The NGN corridor requires none of it, and Kora rejects these fields
     * outright on a currency whose sub-schema has no place for them. The
     * mapper therefore branches on currency rather than on presence, and
     * refuses to build a USD payload that is missing any of them rather
     * than sending a partial one and reading the 422.
     */
    accountName?: string;
    bankName?: string;
    beneficiaryType?: 'individual' | 'corporate';
    accountType?: 'savings' | 'checking';
    accountNumberType?: 'account_number' | 'iban';
    paymentMethod?: 'AbaRouting' | 'BicSwift';
    routingNumber?: string;

    /**
     * Listed as required when the bank_account block was empty, but their
     * docs say it applies only to BicSwift. With an empty block Kora cannot
     * evaluate that condition, so "required" there may be an artefact of
     * the probe rather than the real rule. UNCONFIRMED — the first real
     * AbaRouting payout settles it.
     */
    intermediaryRoutingNumber?: string;

    address?: PayoutAddress;
}

/**
 * Required in full for USD. Six fields, all of them.
 *
 * Worth noting against the Nuvion history: there, the African rails needed
 * an address that Nuvion did not validate, which produced the
 * ADDRESS_PLACEHOLDER_CURRENCIES arrangement and a comment warning that an
 * auditor would eventually ask why every Kenyan beneficiary shared one
 * address. Kora asks for no address on the African rails at all, so that
 * question goes away rather than being inherited. It applies here, on USD,
 * where the recipient's real address is genuinely needed.
 */
export interface PayoutAddress {
    country: string;
    state: string;
    city: string;
    zipCode: string;
    street: string;
    /** The whole thing as one line. Kora wants it alongside the parts. */
    fullAddress: string;
}

export interface MobileMoneyDestination {
    kind: 'mobileMoney';

    /**
     * Who the wallet belongs to.
     *
     * Measured at Yellow Card on 2026-12-30: a Kenyan M-PESA payout was
     * refused with `missing required properties (["accountName"])`. Their
     * destination schema documents the field as conditional — "required
     * fields vary by payout rail and country" — and KE momo is one of the
     * rails that wants it.
     *
     * Optional on the type because Kora's NGN momo corridor does not ask
     * for it and adding a required field would break every existing
     * caller. The Yellow Card mapper refuses without it, which is a better
     * error than theirs: it names the field before a request is built
     * rather than after one is rejected.
     */
    accountName?: string;

    /**
     * ⚠️ CORRECTED 17 Dec. This said Kora requires NO operator field and
     * infers the network from the number. That was WRONG, and it cost
     * several failed disburses to find out. Kora's own payout
     * documentation:
     *
     *   "For a successful mobile money payout, you need to input the
     *    mobile money operator slug of the transaction in the
     *    mobile_money.operator field."
     *
     * Without it the API answers 400 "One or more fields are invalid" with
     * NO field named — which reads like a structural problem and is
     * actually a missing required key.
     *
     * ── The limits, which the operator now resolves ──────────────────
     *
     * Measured 10 Dec, /misc/mobile-money?countryCode=KE:
     *
     *     SAFARICOM  0001   min 10   max 150,000
     *     AIRTEL     0002   min 10   max 150,000
     *     EQUITEL    0003   min 10   max 100,000
     *     T-Kash     63907  min 50   max 200,000
     *     Telcom     97     min 50   max 200,000
     *
     * The ceilings differ by a factor of two and the floors by five — and
     * since the operator is now NAMED rather than inferred, the limits that
     * apply are known before sending. The intersection no longer has to be
     * used as a stand-in for not knowing.
     */
    mobileNumber: string;

    /**
     * Kora's operator slug: `safaricom-ke`, `mtn-gh`, `airtel-ke`, and so
     * on, from GET /api/v1/misc/mobile-money?countryCode=.
     *
     * The SLUG, not the numeric mobileMoneyCode. Resolve takes the code and
     * disburse takes the slug — two identifiers for the same operator, and
     * they are not interchangeable. The payment detail stores the slug in
     * `scheme`.
     */
    operator?: string;
}

export interface CryptoDestination {
    kind: 'crypto';
    /** Kora's network code, e.g. 'ETH', 'TRON'. Their enum, not ours. */
    network: string;
    destinationAddress: string;
}

/* ═══════════════════════════════════════════════════════════════════════
   The request
   ═══════════════════════════════════════════════════════════════════════ */

export interface PayoutCustomer {
    name: string;
    /**
     * Must be a real address — Kora validates the format and answers
     * "destination.customer.email must be a valid email". Checked before
     * sending, because a malformed one costs a round trip to learn
     * something the caller already knew.
     */
    email: string;

    /**
     * International format, e.g. +2348031234567.
     *
     * Measured at Yellow Card on 2026-12-30: a send was refused with
     * `PaymentValidationError — missing phone in sender`. Kora has never
     * asked for one, which is why this field did not exist.
     *
     * Optional on the type so existing Kora callers are unaffected; the
     * Yellow Card mapper refuses without it.
     */
    phone?: string;

    /**
     * ── Sender KYC, for providers that carry travel-rule data ────────
     *
     * Yellow Card validates these one per round trip: a send was refused
     * for `missing phone in sender`, then `missing dob in sender`, on
     * 2026-12-30. Their sender schema also carries address, idNumber and
     * idType, which are the fields a travel-rule record is made of.
     *
     * This is the ORIGINATING PARTY's data — the person whose money is
     * moving — not the platform's. Yellow Card offers businessName and
     * businessId separately for an institutional sender, which is a
     * different filing.
     *
     * All optional: Kora asks for none of them, and the Yellow Card mapper
     * refuses on the ones it has measured as required rather than on the
     * whole set.
     */

    /** ISO 8601, YYYY-MM-DD. Converted per provider — Yellow Card wants MM/DD/YYYY. */
    dob?: string;

    /** Residential address, free text. */
    address?: string;

    /** ISO-3166 alpha-2 of the SENDER, which is not the payout's country. */
    country?: string;

    /** e.g. the 11-digit BVN. */
    idNumber?: string;

    /** e.g. BVN, NIN, PASSPORT. */
    idType?: string;
}

export interface PayoutRequest {
    /**
     * Unique, non-empty, and REUSED ON RETRY.
     *
     * This is the idempotency key, and Kora answers 409 — "already carried
     * out" — when a reference arrives twice. That is the behaviour to rely
     * on, not to work around: a retry with a fresh reference is how a
     * transfer goes out twice, and unlike a failed card issuance there is
     * nothing downstream that makes the second one obviously wrong.
     *
     * Empty is rejected outright ("reference is not allowed to be empty"),
     * so this is validated here rather than discovered at the API.
     */
    reference: string;

    /**
     * ── The destination's currency. There is no source currency. ──────
     *
     * Kora exposes no from_currency, source_currency, fx or quote field on
     * disburse — checked across every destination type and several
     * currencies. `crypto` even refuses GHS outright. So Kora debits the
     * pot matching THIS currency: the payout call itself does no
     * conversion.
     *
     * That does NOT mean Kora cannot convert. It does, through a separate
     * operation that moves money between our own pots, which runs BEFORE
     * the payout rather than inside it. So a Naira payout still spends the
     * Naira pot — the pot is just refillable from another currency.
     *
     * Two steps rather than Nuvion's one (createFxQuote let a USD float pay
     * out anything directly), and the sequencing matters: a conversion that
     * succeeds and a payout that then fails leaves the money converted.
     */
    money: Money;

    destination: PayoutDestination;
    customer: PayoutCustomer;
    /** Shown to the recipient where the rail carries one. */
    narration?: string;

    /**
     * ISO-3166 alpha-2, for a currency that spans several countries.
     *
     * XOF is legal tender in five countries Yellow Card serves and XAF in
     * three, and they are not one rail: a Senegalese mobile wallet and an
     * Ivorian bank account sit behind one currency code. `resolveCorridor`
     * refuses a multi-country currency that names none, because choosing
     * one would mean choosing a country to send money to.
     *
     * Optional because a single-country currency answers for itself —
     * `currencies.ts` carries `countries` per currency, and where that
     * list has one entry it IS the country. Supplying one there is
     * harmless; the provider will refuse a genuine mismatch with better
     * information than we have.
     */
    country?: string;
}

/* ═══════════════════════════════════════════════════════════════════════
   The result
   ═══════════════════════════════════════════════════════════════════════ */

/**
 * Kora's own words: a transfer is `processing` on initiation and becomes
 * success or failed later. So nothing here is final at creation time, and
 * the webhook or a status poll is what settles it.
 */
export type PayoutStatus = 'PROCESSING' | 'SUCCESS' | 'FAILED' | 'REVERSED' | 'UNKNOWN';

export interface PayoutResult {
    /** Our reference, echoed. The join key on both sides. */
    reference: string;
    status: PayoutStatus;
    /**
     * What the provider charged, as a decimal string.
     *
     * Feeds railFee.service's learning loop, which already corrects its
     * estimates from real charges and deliberately tracks the maximum —
     * because an underestimate is absorbed by Vyre silently while an
     * overestimate is refunded visibly. That loop survives the provider
     * swap; only the rail keys change.
     */
    fee: string | null;

    /**
     * True when `fee` came from the initiation response rather than from
     * settlement — in which case it is a QUOTE and may be too low.
     *
     * Measured: a live ₦100 payout was quoted 50.00 at initiation and
     * settled at 53.75, the difference being 7.5% VAT that the first
     * response did not mention. Recording the quote would understate every
     * NGN payout and Vyre would absorb the gap silently, which is the exact
     * failure railFee.service exists to prevent.
     */
    feeIsProvisional?: boolean;

    /** Provider's own id, where it gives one distinct from the reference. */
    providerId: string | null;
    /** Their sentence, for a log or a support conversation. */
    message: string | null;
}
