// src/payouts/core/pricing.ts
//
// Turning Kora's rate into the rate Vyre shows the customer.
//
// ── The one thing this file must never get wrong ────────────────────
//
// The margin has to move the rate in Vyre's favour, in BOTH directions of
// quoting, and so does every rounding decision. Invert it in one branch and
// Vyre pays the customer to use the product — on every transaction, with
// nothing to surface it. No exception is thrown, no log line appears, the
// numbers simply all look plausible.
//
// So the invariant is asserted directly, as a property, over a grid of
// rates, amounts and margins: Vyre's revenue on a quote is never negative.
// That single test catches a sign error in any branch, including branches
// added later.
//
// ── Vyre's rate is a PRICE, not a pass-through ──────────────────────
//
// The customer accepts a number and Vyre is then bound to it. What Vyre
// actually pays Kora is settled separately — possibly from a local buffer
// converted hours earlier at a different rate, possibly by converting on
// the spot.
//
// That gap is deliberate and it is what the margin funds:
//
//   · the quote's TTL, during which the market can move and Vyre is
//     committed while the customer reads the screen
//   · the window between the customer accepting and the conversion
//     actually happening
//   · Vyre's actual revenue
//
// Which means the margin is not a pricing preference, it is a risk budget.
// A longer TTL needs a wider margin, and the two numbers belong together —
// see config/pricing.config.ts.

import { dCmp, dDiv, dMul, dSub, isDecimal } from './decimal';
import { PayoutError } from './errors';

/** Basis points. 100 bps = 1%. */
export type Bps = number;

export interface Quoted {
    /** Kora's rate: destination units per one source unit. */
    providerRate: string;
    /** What the customer is shown and held to. Always worse for them. */
    customerRate: string;
    /** What the customer parts with. */
    sourceAmount: string;
    /** What the recipient gets. */
    recipientAmount: string;
    /**
     * Vyre's gross take, in SOURCE currency.
     *
     * Recorded rather than recomputed later: it is revenue, and re-deriving
     * it from a rate that has since moved gives a different number. The
     * card module's fee handling learned the same lesson — a figure that
     * matters is stored at the moment it is true.
     */
    marginAmount: string;
    marginBps: Bps;
}

function assertBps(bps: Bps): void {
    if (!Number.isFinite(bps) || bps < 0) {
        throw new PayoutError('INVALID_REQUEST', `Margin must be a non-negative number of basis points, got ${bps}`);
    }
    if (bps >= 10_000) {
        /**
         * 10,000 bps is 100%, which would make the customer rate zero and
         * the recipient's amount zero. Guarded because a units mix-up — 1%
         * entered as 10000 instead of 100 — would otherwise produce a quote
         * that takes everything and still looks like arithmetic.
         */
        throw new PayoutError('INVALID_REQUEST', `Margin of ${bps} bps is >= 100%. Basis points: 100 bps = 1%.`);
    }
}

function assertRate(rate: string): void {
    if (!isDecimal(rate)) {
        throw new PayoutError('INVALID_REQUEST', `Not a decimal rate: "${rate}"`);
    }
    if (dCmp(rate, '0') <= 0) {
        throw new PayoutError('PROVIDER_PATH', `A provider rate must be positive, got "${rate}"`);
    }
}

/* ═══════════════════════════════════════════════════════════════════════
   The margin
   ═══════════════════════════════════════════════════════════════════════ */

/**
 * The customer's rate: fewer destination units per source unit.
 *
 * ── The direction, spelled out, because it is the bug ─────────────────
 *
 * The rate is quoted as destination-per-source — 1 USD = 1500 NGN. The
 * customer must receive LESS naira per dollar than Kora gives Vyre, so the
 * rate goes DOWN:
 *
 *     1500 NGN/USD at 100 bps  →  1485 NGN/USD
 *
 * The tempting mistake is dividing by (1 + bps) instead of multiplying by
 * (1 - bps). Those differ — 1500/1.01 = 1485.148… against 1485 — and only
 * one of them is 1% of the rate. The difference is small per transaction
 * and it is systematically in the customer's favour.
 *
 * ── Precision ────────────────────────────────────────────────────────
 *
 * Kept at 10 decimal places and NOT rounded to the currency's minor unit.
 * The rate is an intermediate value; rounding it here and then multiplying
 * compounds the error into the amount, which is the figure that matters.
 * Rounding happens once, at the end, on the amount.
 */
export function applyMargin(providerRate: string, bps: Bps): string {
    assertRate(providerRate);
    assertBps(bps);

    if (bps === 0) return providerRate;

    const keep = dDiv(String(10_000 - bps), '10000', 10, 'down');
    // 'down' on the rate is also in Vyre's favour: a smaller customer rate.
    return dDiv(dMul(providerRate, keep), '1', 10, 'down');
}

/* ═══════════════════════════════════════════════════════════════════════
   Quoting, in both directions
   ═══════════════════════════════════════════════════════════════════════ */

/**
 * "I want to send $30 — how much naira arrives?"
 *
 * The recipient's amount rounds DOWN to the destination currency's minor
 * unit. Rounding up would hand over a fraction Vyre has not been paid for.
 *
 * ── Confirmed against Kora, 9 Dec ────────────────────────────────────
 *
 * A live conversion of $1 at 1482.398062 credited ₦1482.39, not ₦1482.40 —
 * so Kora truncates to the minor unit too, rather than rounding half-up.
 *
 * That matters more than it looks: it means the figure Vyre shows a
 * customer and the figure Kora actually credits agree exactly. Rounding
 * the other way here would have produced a one-kobo discrepancy on a large
 * share of transfers, each one a support conversation about a number that
 * is almost right.
 */
export function quoteFromSource(
    sourceAmount: string,
    providerRate: string,
    bps: Bps,
    destinationDecimals: number,
): Quoted {
    assertRate(providerRate);
    assertBps(bps);
    if (!isDecimal(sourceAmount) || dCmp(sourceAmount, '0') <= 0) {
        throw new PayoutError('INVALID_REQUEST', `The amount to send must be positive, got "${sourceAmount}"`);
    }

    const customerRate = applyMargin(providerRate, bps);
    const recipientAmount = dDiv(dMul(sourceAmount, customerRate), '1', destinationDecimals, 'down');

    return {
        providerRate,
        customerRate,
        sourceAmount,
        recipientAmount,
        marginAmount: marginOn(sourceAmount, recipientAmount, providerRate),
        marginBps: bps,
    };
}

/**
 * "I want them to receive ₦50,000 — what do I pay?"
 *
 * The direction most people actually think in, and the one where the
 * margin is easiest to invert: here the customer's payment goes UP, not
 * down.
 *
 * The source amount rounds UP to the source currency's minor unit. Rounding
 * down would leave Vyre short of the recipient's amount by a fraction.
 */
export function quoteFromRecipient(
    recipientAmount: string,
    providerRate: string,
    bps: Bps,
    sourceDecimals: number,
): Quoted {
    assertRate(providerRate);
    assertBps(bps);
    if (!isDecimal(recipientAmount) || dCmp(recipientAmount, '0') <= 0) {
        throw new PayoutError('INVALID_REQUEST', `The amount to deliver must be positive, got "${recipientAmount}"`);
    }

    const customerRate = applyMargin(providerRate, bps);
    // Divide, because the rate is destination-per-source and we are going
    // backwards. 'up' so the customer covers it in full.
    const sourceAmount = dDiv(recipientAmount, customerRate, sourceDecimals, 'up');

    return {
        providerRate,
        customerRate,
        sourceAmount,
        recipientAmount,
        marginAmount: marginOn(sourceAmount, recipientAmount, providerRate),
        marginBps: bps,
    };
}

/**
 * Vyre's gross take in source currency: what the customer paid, less what
 * it costs Vyre at the provider's rate to deliver the recipient's amount.
 *
 * Computed from the two AMOUNTS rather than from the rates, so it reflects
 * what actually happens — including every rounding decision, each of which
 * is small and in Vyre's favour and would otherwise be invisible.
 *
 * Eight decimal places: the figure is per-transaction revenue that gets
 * summed over very many transactions, so truncating it to the source
 * currency's two places would quietly discard most of it on small
 * transfers.
 */
function marginOn(sourceAmount: string, recipientAmount: string, providerRate: string): string {
    const costInSource = dDiv(recipientAmount, providerRate, 8, 'up');
    return dSub(sourceAmount, costInSource);
}

/* ═══════════════════════════════════════════════════════════════════════
   Quantization — the smallest transfer that is not a rip-off
   ═══════════════════════════════════════════════════════════════════════ */

/**
 * The smallest source amount at which rounding is negligible.
 *
 * ── Why this is needed, found by a property test ──────────────────────
 *
 * The recipient's amount must round DOWN to a whole minor unit, and at a
 * low rate one minor unit of the destination is worth a LOT of source
 * currency. At ₦400/$ one cent is ₦4, so:
 *
 *     ₦30  ->  $0.075  ->  rounds down to  $0.07
 *
 * The customer sent ₦30 and was delivered ₦28 of value. Vyre keeps the
 * difference, so the revenue invariant still holds — which is exactly why
 * nothing catches this. It is not a loss, it is a silent 6.7% overcharge,
 * and it gets worse the smaller the transfer.
 *
 * Rounding cannot fix it: a minor unit is the smallest deliverable thing.
 * The fix is a MINIMUM, and this derives it.
 *
 * ── The derivation ───────────────────────────────────────────────────
 *
 * Worst-case loss is one destination minor unit, u = 10^-decimals. As a
 * fraction of what the customer sent:
 *
 *     loss / (source x rate)  <=  maxLossBps / 10000
 *
 * Rearranged:
 *
 *     source  >=  u x 10000 / (rate x maxLossBps)
 *
 * At ₦400/$, 2 decimals, 10 bps (0.1%): 0.01 x 10000 / (0.0025 x 10)
 * = ₦4,000. So a Naira-to-Dollar transfer below about ₦4,000 cannot be
 * priced honestly to a tenth of a percent, and should be refused rather
 * than quietly rounded.
 *
 * Belongs in config as `minPerPayout` per corridor, computed from a live
 * rate rather than hardcoded — the threshold moves with the rate, and a
 * figure written down once will be wrong after the next devaluation.
 */
export function minSourceAmount(
    providerRate: string,
    destinationDecimals: number,
    maxLossBps: Bps = 10,
): string {
    assertRate(providerRate);
    if (!Number.isFinite(maxLossBps) || maxLossBps <= 0) {
        throw new PayoutError('INVALID_REQUEST', `maxLossBps must be positive, got ${maxLossBps}`);
    }

    const minorUnit = dDiv('1', String(10 ** destinationDecimals), destinationDecimals + 2, 'up');
    const denominator = dMul(providerRate, String(maxLossBps));

    // 'up', so the minimum is never understated.
    return dDiv(dMul(minorUnit, '10000'), denominator, 2, 'up');
}

/**
 * How much of the customer's money rounding will eat, in basis points.
 *
 * For showing a warning, or for refusing. Returns 0 when the division is
 * exact.
 */
export function quantizationLossBps(
    sourceAmount: string,
    providerRate: string,
    bps: Bps,
    destinationDecimals: number,
): number {
    const q = quoteFromSource(sourceAmount, providerRate, bps, destinationDecimals);
    const exact = dMul(sourceAmount, q.customerRate);
    const lost = dSub(exact, q.recipientAmount);

    if (dCmp(lost, '0') <= 0 || dCmp(exact, '0') <= 0) return 0;

    // Rounded up and returned as a number: this is a threshold check, not a
    // figure that gets stored or paid.
    return Number(dDiv(dMul(lost, '10000'), exact, 2, 'up'));
}

/* ═══════════════════════════════════════════════════════════════════════
   The guard
   ═══════════════════════════════════════════════════════════════════════ */

/**
 * Refuses a quote that loses money.
 *
 * A backstop, not the primary defence — the arithmetic above is correct and
 * tested. But it is correct TODAY, and the next person to add a fee, a
 * promotional rate or a rounding tweak gets a thrown error instead of a
 * slow leak nothing reports.
 *
 * Deliberately a hard failure rather than a warning. A quote that is
 * upside-down should never reach a customer, and a warning in a log is not
 * a thing that stops it.
 */
export function assertQuoteIsProfitable(q: Quoted): void {
    if (dCmp(q.marginAmount, '0') < 0) {
        throw new PayoutError(
            'INVALID_REQUEST',
            'Refusing a quote that would lose money — this is a pricing bug, not a user error.',
            {
                detail:
                    `provider ${q.providerRate}, customer ${q.customerRate}, ` +
                    `${q.sourceAmount} -> ${q.recipientAmount}, margin ${q.marginAmount} at ${q.marginBps} bps`,
            },
        );
    }
}
