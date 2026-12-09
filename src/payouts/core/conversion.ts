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
     * ── Unverified, and it matters ────────────────────────────────────
     *
     * Kora's rate request takes a `reference` of our own AND its response
     * returns a `reference`. Their documentation does not say whether the
     * second echoes the first or is a new value Kora mints. If we control
     * it, it is a handle we can reconcile and retry against; if Kora mints
     * it, it must be read from the response and stored before executing.
     *
     * The probe's `--convert` stage answers this by sending a reference we
     * chose and comparing. Until then the adapter reads it from the
     * response, which is correct either way.
     */
    rateReference: string;

    /** Units of `to.currency` per one unit of `from.currency`, as a string. */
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