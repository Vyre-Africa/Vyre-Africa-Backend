// src/payouts/config/treasury.config.ts
//
// How much to convert, and when.
//
// ── The question this file answers ───────────────────────────────────
//
// A payout needs the destination currency in Kora's pot. Two ways to have
// it: hold a float of each currency, or convert USD on demand. Conversion
// was measured at 1087ms to execute and spendable 704ms later, so on-demand
// is fast enough for the critical path and a float is an optimisation rather
// than a requirement.
//
// What follows is therefore not "how to be fast" but "how much to convert
// when the pot is short", and the numbers below are POLICY, not
// measurements. They are the ones in this file that a person should argue
// with.

/**
 * The smallest amount Kora will convert. MEASURED 13 Dec, USD→NGN:
 *
 *     0.50   422  "One or more fields are invalid"
 *     0.99   422  "One or more fields are invalid"
 *     1      200  rate returned          <- inclusive floor
 *     1.00   200  rate returned
 *
 * ⚠ THIS WAS WRONG UNTIL 13 Dec. It read '2.01', on a recorded message of
 * "You can only convert an amount above USD 2" that this probe could not
 * reproduce — the live API accepts exactly 1.00. The stale figure was then
 * used to tell someone that a $1 payout was impossible and to clamp
 * MIN_SEND_AMOUNT_USD at $2.01, blocking amounts Kora accepts. A remembered
 * provider limit is not a measured one; re-probe before trusting this.
 *
 * It still bites at the small end. A payout whose pot is short by 50 Naira
 * needs about $0.03 of conversion and Kora will not do it, so a tiny
 * shortfall forces a conversion ~30× its size. That is the real reason the
 * buffer below exists: not efficiency, but that the alternative is refusal.
 */
export const KORA_MIN_CONVERSION_USD = '1.00';

/**
 * The largest amount Kora will convert in one call. MEASURED 13 Dec:
 *
 *     9999    200  rate returned
 *     10000   200  rate returned         <- inclusive ceiling
 *     10001   400  AA027 "You can only convert an amount between USD 1 and USD 10000"
 *     1000000 400  AA027  (same)
 *
 * Note the two ends fail DIFFERENTLY: under the floor is a 422 field
 * validation, over the ceiling is a 400 with Kora's own code AA027. Anything
 * classifying provider errors by status alone will read them as unrelated.
 *
 * ⚠ NOTHING ENFORCED THIS BEFORE 13 Dec. A payout above $10,000 passed our
 * quote, held the customer's funds, and then failed at conversion inside the
 * worker — funds frozen for a limit we knew about and never checked. The
 * quote path now refuses it up front, before any hold.
 */
export const KORA_MAX_CONVERSION_USD = '10000.00';

/**
 * Convert this much more than the shortfall, as a fraction.
 *
 * ── Why over-convert at all ──────────────────────────────────────────
 *
 * Three reasons, in order of how much they matter:
 *
 *   1. The conversion is quoted in USD and the shortfall is in the
 *      destination currency, so the USD figure is derived through a rate
 *      that moves. Converting the exact derived amount leaves the pot a
 *      fraction short when the rate ticks between quote and execute, and a
 *      disburse that fails for being one Naira short has already shown the
 *      customer a success screen.
 *   2. Each conversion is a round trip. Converting a little extra means the
 *      next small payout in that currency needs none at all.
 *   3. Kora's minimum, above.
 *
 * 2% is a guess. The right value is whatever makes the conversion count per
 * payout tend toward less than one, and that is measurable once there is
 * traffic: the log line in convertShortfall carries both figures.
 */
export const CONVERSION_BUFFER_FRACTION = '0.02';

/**
 * Treat the pot as covering the payout only if it clears the amount by
 * this fraction.
 *
 * Without it, a pot holding exactly the recipient amount looks sufficient
 * and the disburse then fails on Kora's own fee, which is debited from the
 * same pot and is NOT known in advance — quoted 50.00 and settled 53.75 on
 * the first live payout, a 7.5% VAT difference that appeared only at
 * settlement.
 */
export const POT_HEADROOM_FRACTION = '0.03';

/**
 * How long a payout may sit PROCESSING before a person is told.
 *
 * ── This is not polling, and it is not a fallback outcome ────────────
 *
 * The webhook is the authority on whether money moved. But a webhook that
 * never arrives leaves a customer's funds frozen with nothing watching, and
 * Kora stops retrying after 72 hours — so silence is a state this system can
 * actually end up in.
 *
 * The sweeper therefore FLAGS and does not decide. It reads no provider
 * status and writes no outcome: completing would credit a recipient who may
 * not have been paid, failing would refund a customer whose recipient may
 * have been. Six hours is long enough that a slow corridor is not mistaken
 * for a lost one.
 */
export const STALE_PAYOUT_MS = 6 * 60 * 60 * 1000;

export const CONVERSION_CUSTOMER_NAME = 'Vyre Africa';
