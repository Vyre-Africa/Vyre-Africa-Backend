// src/payouts/config/pricing.config.ts
//
// What Vyre charges, how long a quote lives, and which rail each corridor
// prices off.
//
// ── Three settings, and one of them is coupled to another ────────────
//
// The fee and the quote TTL are one decision, not two. Vyre quotes a price
// and is then bound to it while the customer reads the screen, so a longer
// TTL is a kinder interface and a wider window in which the market can move
// against us. The fee is what pays for that window. Setting a generous TTL
// and a thin fee is the same mistake as writing an uncovered option.

import { dAdd, dCmp, dDiv, dMax, dMin, dMul } from '../core/decimal';
import config from '../../config/env.config';
import logger from '../../config/logger';
import { KORA_MIN_CONVERSION_USD } from './treasury.config';
import type { DestinationKind } from '../core/port';

/* ═══════════════════════════════════════════════════════════════════════
   Vyre's fee
   ═══════════════════════════════════════════════════════════════════════ */

/**
 * Carried over from the Nuvion-era config, unchanged, and still marked a
 * placeholder because it still is one.
 *
 * ── Read the curve before changing a number ──────────────────────────
 *
 *   $20   -> $2.00   10.0%
 *   $50   -> $2.00    4.0%
 *   $100  -> $2.00    2.0%     <- where 1% + $1 finally crosses the floor
 *   $500  -> $6.00    1.2%
 *   $2400 -> $25.00   ~1.0%    <- the cap binds from here up
 *
 * Everything under $100 pays the $2 minimum, so the floor — not the
 * percentage — is the whole price for most African remittance sizes. A
 * ₦50,000 transfer is about $33 and pays 6%.
 *
 * All decimal strings. A percentage in basis points for the same reason
 * pricing.ts uses them: 1% written as 0.01 invites a float.
 */
export const VYRE_PAYOUT_FEE = {
    percentageBps: 100,
    flatUsd: '1.00',
    minUsd: '2.00',
    maxUsd: '25.00',
} as const;

/**
 * Vyre's charge on a payout, in USD.
 *
 * Charged on the amount the customer SENDS, which is already USD — this is
 * a USD-denominated product, and the destination amount is derived from it
 * rather than the other way round. So no rate is needed here, and the fee
 * is identical across all four corridors.
 *
 * Fees are ADDITIVE: the recipient receives the full send amount's worth and
 * the fee is debited on top. `sendAmount + networkFee + vyreFee` is what
 * leaves the balance.
 */
export function vyreFeeUsd(sendAmountUsd: string): string {
    const pct = dDiv(String(VYRE_PAYOUT_FEE.percentageBps), '10000', 6, 'down');
    const raw = dAdd(dMul(sendAmountUsd, pct), VYRE_PAYOUT_FEE.flatUsd);

    // Rounded UP to the cent: Vyre's own charge, so the rounding is ours to
    // take rather than ours to give away.
    const rounded = dDiv(raw, '1', 2, 'up');

    return dMin(dMax(rounded, VYRE_PAYOUT_FEE.minUsd), VYRE_PAYOUT_FEE.maxUsd);
}

/** True when the floor is doing the work, so the UI can say so. */
export function isMinimumFee(sendAmountUsd: string): boolean {
    return dCmp(vyreFeeUsd(sendAmountUsd), VYRE_PAYOUT_FEE.minUsd) === 0;
}

/* ═══════════════════════════════════════════════════════════════════════
   The rate we show
   ═══════════════════════════════════════════════════════════════════════ */

/**
 * Markup on the rate shown to the customer. ZERO, deliberately.
 *
 * ── Why zero ─────────────────────────────────────────────────────────
 *
 * There are two ways to take a cut, and this product takes the second:
 *
 *   A  bury it in the rate      the customer sees a worse rate, no fee line
 *   B  charge an explicit fee   the customer sees the real rate and a fee
 *
 * B is what the app already does — three fee lines and a total — and it is
 * the easier one to defend. Someone comparing your rate against Google sees
 * the same number. A quietly worse rate is what people feel cheated by once
 * they notice, and they do notice.
 *
 * So the rate shown is Kora's, unmarked. `applyMargin(rate, 0)` returns it
 * untouched, which pricing.test.ts asserts.
 *
 * Raising this means the displayed rate is no longer the provider's, and
 * the customer is then paying twice — once in the fee, once in the rate.
 * That is a pricing decision, not a tuning knob.
 */
export const RATE_MARGIN_BPS = 0;

/**
 * The smallest transfer worth accepting, in USD.
 *
 * Two floors stack here and ours is the higher one:
 *
 *   Kora refuses a conversion at or below USD 2 — measured, the message is
 *   "You can only convert an amount above USD 2".
 *
 *   But at $2 our own fee is $2, which is 100% of the transfer. At $20 it is
 *   10%. Neither is good; 10% is at least explicable.
 *
 * So this is a product decision rather than a technical limit, and it is
 * tied to the fee curve: the minimum transfer and the minimum fee have to be
 * set together or the smallest allowed transfer is absurd.
 */
/**
 * ── Overridable, and clamped ─────────────────────────────────────────
 *
 * MIN_SEND_AMOUNT_USD in the environment lowers this so a dev environment can
 * be tested with real money without $20 a go. Production leaves it unset and
 * gets $20.00.
 *
 * It CANNOT be set below what Kora will convert, because every payout
 * converts USD→local: a lower value would not be a smaller minimum, it would
 * be a payout that fails after the customer's funds are already held. So a
 * value below KORA_MIN_CONVERSION_USD is clamped up and logged.
 *
 * That floor is $1.00, MEASURED 13 Dec — 1.00 returns a rate, 0.99 is
 * refused. It was '2.01' for a day, from a remembered "above USD 2" that the
 * live API does not reproduce, and that stale figure was used to tell someone
 * a $1 payout was impossible. $1 works.
 *
 * What the clamp does NOT fix is the fee. At $1 the fee is still $2.00
 * (VYRE_PAYOUT_FEE.minUsd), so the customer pays $3.00 to send $1 — 200%.
 * That is tolerable for a test against your own wallet and indefensible as a
 * product. Lowering this below about $20 for real customers means lowering
 * minUsd in the same change, which is the warning the comment above already
 * carries.
 */
function resolveMinSend(): string {
    const configured = (config.payout.MIN_SEND_AMOUNT_USD || '').trim();

    if (!/^\d{1,12}(\.\d{1,6})?$/.test(configured) || Number(configured) <= 0) {
        logger.warn(
            `MIN_SEND_AMOUNT_USD is not a positive decimal ("${configured}"); using 20.00`,
        );
        return '20.00';
    }

    if (dCmp(configured, KORA_MIN_CONVERSION_USD) < 0) {
        logger.warn(
            `MIN_SEND_AMOUNT_USD=${configured} is below Kora's conversion floor `
            + `(${KORA_MIN_CONVERSION_USD}); clamped to ${KORA_MIN_CONVERSION_USD}. `
            + 'Every payout converts USD to the destination currency, and Kora '
            + 'refuses a conversion below that floor — measured, not assumed.',
        );
        return KORA_MIN_CONVERSION_USD;
    }

    return configured;
}

export const MIN_SEND_AMOUNT_USD = resolveMinSend();

/* ═══════════════════════════════════════════════════════════════════════
   How long a quote lives
   ═══════════════════════════════════════════════════════════════════════ */

/**
 * Vyre's own TTL, which is NOT Kora's.
 *
 * Kora's rate expires in 30 seconds — measured on every pair. That is about
 * as long as reading a confirmation screen takes, so a pass-through TTL
 * would show one number and charge another after the customer had already
 * tapped.
 *
 * 120 seconds instead: long enough to read and confirm, short enough that
 * the market cannot move far. At execution a FRESH Kora rate is fetched, and
 * the gap between that and the rate shown is what the margin covers.
 */
export const QUOTE_TTL_SECONDS = 120;

/**
 * Re-quote rather than execute with less than this left.
 *
 * A quote with three seconds on it will usually lose the race to the
 * network, and an expiry failure after the customer has committed is a worse
 * experience than a refreshed number before they do.
 */
export const QUOTE_MIN_HEADROOM_SECONDS = 5;

/* ═══════════════════════════════════════════════════════════════════════
   Which rail a corridor prices off
   ═══════════════════════════════════════════════════════════════════════ */

/**
 * Corridor to rail name, for railFee.service.
 *
 * ── Why this is a map and not a fee table ────────────────────────────
 *
 * Because railFee.service already is the fee table, and a better one than
 * anything written here would be. It learns real charges from
 * TransferRequest.actualFeeUsd, keeps a 20-observation window, expires
 * observations after 120 days, and seeds an unmeasured rail from the highest
 * MEASURED value in its family so a first payout is priced safely and
 * corrects downward. A second table beside it would drift, and the one that
 * drifts is the one nobody is reading.
 *
 * So all that is needed is the corridor's rail name. The numbers come from
 * there:
 *
 *     nip       MEASURED $0.04   <- and Kora settled ₦53.75, which is
 *                                   $0.036. The existing measurement was
 *                                   already right.
 *     rtc       MEASURED $0.63
 *     ke_momo   FAMILY_PRIOR $3.54, borrowed from AFRICAN_BANK
 *     gh_momo   FAMILY_PRIOR $3.54, same
 *
 * ── The two momo rails need adding to railFee.service ────────────────
 *
 * FAMILY_OF has mpesa, mtn, vodafone, airtel and tigo individually, which
 * assumes the operator is known. With Kora it is NOT: the operator is routed
 * from the phone number and we cannot see it before sending. So a generic
 * per-country momo rail is the honest label, and both need an entry in
 * FAMILY_OF as 'MOMO' — without one they fall to UNKNOWN_RAIL_USD, which is
 * $7 and would be frozen on every Kenyan payout.
 */
export const RAIL_FOR_CORRIDOR: Record<string, string> = {
    'NGN:bank': 'nip',
    'ZAR:bank': 'rtc',
    'KES:mobileMoney': 'ke_momo',
    'GHS:mobileMoney': 'gh_momo',
};

export function railForCorridor(currency: string, kind: DestinationKind): string | null {
    return RAIL_FOR_CORRIDOR[`${currency.toUpperCase()}:${kind}`] ?? null;
}

/**
 * Caveats worth showing beside a specific rail rather than in general.
 *
 * Kept short enough to read on a phone. The momo note is the one that
 * matters: the figure is a prior borrowed from bank rails, so it is a
 * ceiling and the refund mechanic applies.
 */
export const RAIL_NOTES: Record<string, string> = {
    nip: 'Measured on a real transfer.',
    rtc: 'Measured, though South African banks vary.',
    ke_momo:
        'Not yet measured on this rail. Charged as a ceiling, and anything unused is returned to your balance.',
    gh_momo:
        'Not yet measured on this rail. Charged as a ceiling, and anything unused is returned to your balance.',
};
