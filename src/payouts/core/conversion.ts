// src/payouts/core/conversion.ts
//
// Converting between our own currency pots. Provider-neutral.
//
// ── Why this is two steps and not one ───────────────────────────────
//
// Because Kora's conversion is a quote and then an execute, and the quote
// EXPIRES — the rate response carries `expiry_in_seconds`. That is not an
// implementation detail that can be hidden behind a single `convert()`:
//
//   · the app has to show the user what they will receive BEFORE they
//     commit, which needs the quote on its own
//   · the rate can lapse between the two calls, so executing is allowed to
//     fail for a reason that is nobody's mistake
//   · a quote fetched and sat on is worthless, so something has to know
//     when it dies
//
// A one-call `convert(from, to, amount)` would have to fetch a fresh quote
// internally and execute it immediately, which means the rate the user was
// shown is never the rate they got. Nuvion's createFxQuote had the same
// two-step shape for the same reason.
//
// ── The sequencing hazard this introduces ───────────────────────────
//
// With Nuvion, FX happened INSIDE the payout: one call, atomic. Here they
// are separate, so a new failure mode exists that did not before —
// conversion succeeds, payout then fails, and we are holding currency we
// converted for a transfer that never went out.
//
// Nothing in this file solves that; it is the service layer's decision
// (convert back, hold and alert, or convert only after the payout is
// accepted). It is written here because the shape of these types is what
// makes that decision expressible at all.

/** Money, as everywhere else: a decimal string, never a float. */
export interface Money {
    amount: string;
    currency: string;
}

export type ConversionStatus = 'SUCCESS' | 'PROCESSING' | 'FAILED' | 'UNKNOWN';

/* ═══════════════════════════════════════════════════════════════════════
   The quote
   ═══════════════════════════════════════════════════════════════════════ */

export interface ConversionQuote {
    /**
     * What the execute call needs in order to honour this rate.
     *
     * OPAQUE — it came from the provider and nothing above the adapter
     * should parse, build or reuse it.
     *
     * ── MEASURED 9 Dec: Kora ECHOES the reference we send ────────────
     *
     * The rate request takes a `reference` of ours and the response returns
     * the same value. Confirmed by sending a known string and comparing.
     *
     * That is the single most useful fact about this integration, because
     * the execute call carries NO idempotency key of its own. Since the
     * handle is ours, the service layer can write it to the ledger BEFORE
     * calling execute — and a request that times out is then recoverable
     * with one lookup instead of a scan of history by amount and timestamp.
     *
     * The order matters and is the whole point: record, then call. Reading
     * it back off the response afterwards works when the response arrives,
     * which is exactly the case that does not need recovering.
     *
     * The adapter still reads it from the response rather than assuming the
     * echo, so a change in Kora's behaviour surfaces as a mismatch rather
     * than as a silently wrong handle.
     */
    rateReference: string;

    /**
     * The provider's rate, as a string. ITS BASIS IS NOT GUARANTEED.
     *
     * For USD→NGN it is destination units per source unit: 1 USD =
     * 1482.3981 NGN, confirmed against a real conversion. For KES→USD the
     * same field returned 131.639185 — shillings per dollar, the market
     * convention, which is the inverse.
     *
     * So this is a number to DISPLAY beside its pair, never one to compute
     * with. `to.amount` carries what actually arrives, taken from the
     * provider rather than derived, and that is the figure to use.
     */
    rate: string;

    /** What leaves the source pot. */
    from: Money;
    /** What the quote says arrives. Confirm against the execute response. */
    to: Money;

    /**
     * When the rate stops being honoured, computed locally from the
     * provider's `expiry_in_seconds` at the moment the quote was received.
     *
     * Computed rather than trusted as an absolute timestamp because a
     * duration and our own clock are a smaller thing to get wrong than
     * reconciling a provider timestamp's timezone — which is the kind of
     * detail that silently works for months and then does not.
     */
    expiresAt: Date;
    expiresInSeconds: number;
}

/** Cheap guard. The service layer should re-quote rather than hope. */
export function isQuoteExpired(quote: ConversionQuote, now: Date = new Date()): boolean {
    return quote.expiresAt.getTime() <= now.getTime();
}

/**
 * Whether there is enough of the quote left to be worth executing.
 *
 * A quote with two seconds on it will usually lose the race, and an
 * expiry-failed execute costs a round trip and a confusing error. Checking
 * for headroom instead of mere validity turns that into a re-quote.
 */
export function quoteHasHeadroom(
    quote: ConversionQuote,
    minimumSeconds = 5,
    now: Date = new Date(),
): boolean {
    return quote.expiresAt.getTime() - now.getTime() >= minimumSeconds * 1000;
}

/* ═══════════════════════════════════════════════════════════════════════
   The result
   ═══════════════════════════════════════════════════════════════════════ */

export interface ConversionResult {
    /**
     * The provider's handle on the completed conversion, for a later status
     * lookup. Null when the provider gave none.
     *
     * UNVERIFIED which reference `GET /conversions/:reference` expects —
     * the rate's, or one minted by the execute. The probe checks both.
     */
    reference: string | null;

    status: ConversionStatus;

    /** What actually arrived, as a decimal string. */
    convertedAmount: string | null;
    /** The rate actually applied, which may differ from the quoted one. */
    rate: string | null;

    from: Money;
    toCurrency: string;

    message: string | null;
}

/* ═══════════════════════════════════════════════════════════════════════
   Why a conversion is being made
   ═══════════════════════════════════════════════════════════════════════ */

/**
 * Not used by the provider — recorded by us.
 *
 * A conversion that happened to fund a specific payout is a different
 * event from treasury rebalancing, and telling them apart afterwards is
 * the difference between reconciling a customer's transfer and reading a
 * ledger by hand. The payout's reference belongs on the record at the
 * moment the conversion is made, because it cannot be recovered later.
 */
export type ConversionPurpose =
    | { kind: 'payout'; payoutReference: string }
    | { kind: 'treasury'; note?: string };
