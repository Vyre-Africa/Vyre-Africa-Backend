// src/payouts/core/pricing.test.ts
//
// Run:  npx ts-node payouts/core/pricing.test.ts
//
// Two kinds of test here, and the second is the important one.
//
// The named cases check specific arithmetic. The PROPERTY test sweeps a
// grid of rates, amounts and margins and asserts the one thing that must
// hold everywhere: Vyre's revenue on a quote is never negative.
//
// That property is the real protection. A margin applied in the wrong
// direction throws nothing, logs nothing and produces numbers that all look
// plausible — it just pays customers to use the product, on every
// transaction. Only an invariant checked across many inputs catches it, and
// it keeps catching it in branches nobody has written yet.

import { dAdd, dCmp, dDiv, dMul, dRound, dSub } from './decimal';
import { PayoutError } from './errors';
import {
    applyMargin,
    assertQuoteIsProfitable,
    minSourceAmount,
    quantizationLossBps,
    quoteFromRecipient,
    quoteFromSource,
} from './pricing';

/**
 * Declared locally so this file needs no ambient node types.
 *
 * `process.exit` is the only node global these tests touch, and whether it
 * resolves depends on a tsconfig `types` field this file cannot see: the
 * same command type-checked routing.test.ts and rejected pricing.test.ts
 * with TS2591 in the same repo, because each gets whatever @types happen to
 * reach it through its imports. A test file that fails to compile for a
 * reason unrelated to what it tests is worse than useless.
 *
 * Module-scoped, so it shadows rather than clashes where the global does
 * exist.
 */
declare const process: { exit(code: number): never };

let pass = 0;
const failures: string[] = [];

function check(name: string, fn: () => void): void {
    try {
        fn();
        pass += 1;
        console.log(`  ok   ${name}`);
    } catch (e: unknown) {
        failures.push(`${name}: ${e instanceof Error ? e.message : String(e)}`);
        console.log(`  FAIL ${name}`);
        console.log(`       ${e instanceof Error ? e.message : String(e)}`);
    }
}

function eq(actual: string, expected: string, what: string): void {
    if (actual !== expected) throw new Error(`${what}: expected ${expected}, got ${actual}`);
}

function ok(cond: boolean, what: string): void {
    if (!cond) throw new Error(what);
}

function throwsPayout(fn: () => unknown, needle: string): void {
    let caught: unknown;
    try {
        fn();
    } catch (e) {
        caught = e;
    }
    ok(caught instanceof PayoutError, `expected PayoutError, got ${String(caught)}`);
    const m = (caught as PayoutError).message;
    ok(m.toLowerCase().includes(needle.toLowerCase()), `message should mention "${needle}", got: ${m}`);
}

/* ═══════════════════════════════════════════════════════════════════════
   1. Decimal arithmetic
   ═══════════════════════════════════════════════════════════════════════ */

console.log('\ndecimal');

check('multiplication is exact', () => {
    eq(dMul('0.1', '3'), '0.3', 'product');
    ok(0.1 * 3 !== 0.3, 'and floating point gets this wrong');
    eq(dMul('1538.46', '100'), '153846', 'product');
    eq(dMul('1.1', '1.1'), '1.21', 'product');
});

check('division rounds the way it is told', () => {
    eq(dDiv('10', '3', 4, 'down'), '3.3333', 'down');
    eq(dDiv('10', '3', 4, 'up'), '3.3334', 'up');
    eq(dDiv('10', '3', 4, 'half-up'), '3.3333', 'half-up');
    eq(dDiv('2', '3', 2, 'half-up'), '0.67', 'half-up rounds up at .666');
});

check('exact division does not round', () => {
    eq(dDiv('10', '4', 4, 'up'), '2.5000', 'no spurious increment');
    eq(dDiv('10', '2', 2, 'up'), '5.00', 'no spurious increment');
});

check('rounding pads to the requested places', () => {
    // "5" in a two-decimal currency reads "5.00" wherever it is shown.
    eq(dRound('5', 2), '5.00', 'padded');
    eq(dRound('5.1', 2), '5.10', 'padded');
    eq(dRound('5.999', 2, 'down'), '5.99', 'truncated');
    eq(dRound('5.991', 2, 'up'), '6.00', 'rounded up');
});

check('zero-decimal currencies', () => {
    // XOF, XAF, RWF, UGX all have 0 minor units.
    eq(dRound('1234.9', 0, 'down'), '1234', 'down');
    eq(dRound('1234.1', 0, 'up'), '1235', 'up');
});

check('rejects junk rather than coercing it', () => {
    // Number('') is 0, and a silent zero in a money path converts nothing,
    // pays nothing, and looks like it worked.
    throwsPayout(() => dMul('', '1'), 'not a decimal');
    throwsPayout(() => dMul('1,000', '1'), 'not a decimal');
    throwsPayout(() => dMul('abc', '1'), 'not a decimal');
    throwsPayout(() => dDiv('1', '0', 2), 'division by zero');
});

/* ═══════════════════════════════════════════════════════════════════════
   2. Margin direction
   ═══════════════════════════════════════════════════════════════════════ */

console.log('\nmargin direction');

check('the customer rate is always LOWER than the provider rate', () => {
    // destination-per-source, so fewer naira per dollar for the customer.
    const r = applyMargin('1500', 100);
    ok(dCmp(r, '1500') < 0, `expected < 1500, got ${r}`);
    eq(r, '1485.0000000000', '1% off 1500');
});

check('it is (1 - bps), not divided by (1 + bps)', () => {
    // 1500/1.01 = 1485.148…, which is not 1% of the rate and is
    // systematically in the customer's favour.
    const r = applyMargin('1500', 100);
    ok(dCmp(r, '1485.15') < 0, `should be 1485, not 1485.148…, got ${r}`);
});

check('zero margin passes the rate through untouched', () => {
    eq(applyMargin('1538.4615384615386', 0), '1538.4615384615386', 'unchanged');
});

check('a units mix-up is refused', () => {
    // 1% typed as 10000 instead of 100 would zero the recipient's amount
    // and still look like arithmetic.
    throwsPayout(() => applyMargin('1500', 10_000), '100%');
    throwsPayout(() => applyMargin('1500', 50_000), '100%');
});

check('a negative margin is refused', () => {
    throwsPayout(() => applyMargin('1500', -100), 'non-negative');
});

check('a zero or negative provider rate is refused', () => {
    throwsPayout(() => applyMargin('0', 100), 'positive');
    throwsPayout(() => applyMargin('-1500', 100), 'positive');
});

/* ═══════════════════════════════════════════════════════════════════════
   3. Quoting forward and backward
   ═══════════════════════════════════════════════════════════════════════ */

console.log('\nquoting');

check('from source: $30 at 1500 with 1%', () => {
    const q = quoteFromSource('30', '1500', 100, 2);
    eq(q.customerRate, '1485.0000000000', 'customer rate');
    eq(q.recipientAmount, '44550.00', 'recipient gets');
    ok(dCmp(q.marginAmount, '0') > 0, `margin should be positive, got ${q.marginAmount}`);
    // 30 - 44550/1500 = 30 - 29.70 = 0.30, which is 1% of 30.
    // Trimmed, not padded: dSub returns the exact minimal representation,
    // which is what should be stored. Formatting is a display concern.
    eq(q.marginAmount, '0.3', 'margin in USD');
});

check('from recipient: ₦50,000 at 1500 with 1%', () => {
    const q = quoteFromRecipient('50000', '1500', 100, 2);

    /**
     * 50000 / 1485 = 33.670033670…, and 'up' means ceiling, so ANY
     * remainder past two places bumps the cent: 33.68, not 33.67.
     *
     * I expected 33.67 writing this, which is the mistake worth recording.
     * 'half-up' would give 33.67 and is friendlier by about a cent — but it
     * can leave Vyre a fraction short, and at zero margin that makes the
     * revenue invariant false. 'up' is what keeps "margin >= 0" true for
     * EVERY input including bps=0, so it stays.
     */
    eq(q.sourceAmount, '33.68', 'customer pays');
    ok(dCmp(q.marginAmount, '0') > 0, `margin should be positive, got ${q.marginAmount}`);
});

check('the recipient amount rounds DOWN', () => {
    // Rounding up would hand over a fraction Vyre has not been paid for.
    const q = quoteFromSource('1', '1500.999', 0, 2);
    eq(q.recipientAmount, '1500.99', 'truncated, not 1501.00');
});

check('the source amount rounds UP', () => {
    // Rounding down would leave Vyre short of the recipient's amount.
    const q = quoteFromRecipient('100', '3', 0, 2);
    // 100/3 = 33.333…
    eq(q.sourceAmount, '33.34', 'rounded up');
});

check('zero-decimal destination currency', () => {
    // UGX has no minor unit, so a fractional shilling cannot be delivered.
    const q = quoteFromSource('10', '3700.5', 100, 0);
    ok(!q.recipientAmount.includes('.'), `should be whole, got ${q.recipientAmount}`);
});

check('a non-positive amount is refused', () => {
    throwsPayout(() => quoteFromSource('0', '1500', 100, 2), 'positive');
    throwsPayout(() => quoteFromSource('-10', '1500', 100, 2), 'positive');
    throwsPayout(() => quoteFromRecipient('0', '1500', 100, 2), 'positive');
});

check('a tiny transfer still does not lose money', () => {
    // The dangerous end: rounding is largest relative to the amount here,
    // so if any rounding went the wrong way this is where it shows.
    const q = quoteFromSource('0.01', '1500', 100, 2);
    ok(dCmp(q.marginAmount, '0') >= 0, `margin should not be negative, got ${q.marginAmount}`);
    assertQuoteIsProfitable(q);
});

/* ═══════════════════════════════════════════════════════════════════════
   4. THE PROPERTY — revenue is never negative
   ═══════════════════════════════════════════════════════════════════════ */

console.log('\nproperty: Vyre never pays the customer to transact');

/**
 * The real test.
 *
 * A margin applied in the wrong direction throws nothing and logs nothing;
 * every number still looks plausible. Only an invariant checked across many
 * inputs catches that — and it goes on catching it in branches nobody has
 * written yet.
 */
const RATES = ['1', '0.0025', '3', '1500', '1538.4615384615386', '3700.5', '18.75', '0.000641'];
const AMOUNTS = ['0.01', '1', '7.77', '30', '999.99', '50000', '1234567.89'];
const MARGINS = [0, 1, 25, 100, 250, 500, 1500, 9999];
const DECIMALS = [0, 2];

check('quoteFromSource: margin >= 0 across the grid', () => {
    let cases = 0;

    for (const rate of RATES) {
        for (const amount of AMOUNTS) {
            for (const bps of MARGINS) {
                for (const dec of DECIMALS) {
                    const q = quoteFromSource(amount, rate, bps, dec);
                    cases += 1;

                    if (dCmp(q.marginAmount, '0') < 0) {
                        throw new Error(
                            `NEGATIVE MARGIN: rate=${rate} amount=${amount} bps=${bps} dec=${dec} ` +
                                `-> recipient=${q.recipientAmount} margin=${q.marginAmount}`,
                        );
                    }

                    // And the customer rate is never better than the provider's.
                    if (bps > 0 && dCmp(q.customerRate, rate) > 0) {
                        throw new Error(`customer rate ${q.customerRate} beats provider ${rate}`);
                    }
                }
            }
        }
    }

    ok(cases === RATES.length * AMOUNTS.length * MARGINS.length * DECIMALS.length, 'all cases ran');
    console.log(`       (${cases} combinations)`);
});

check('quoteFromRecipient: margin >= 0 across the grid', () => {
    let cases = 0;

    for (const rate of RATES) {
        for (const amount of AMOUNTS) {
            for (const bps of MARGINS) {
                for (const dec of DECIMALS) {
                    const q = quoteFromRecipient(amount, rate, bps, dec);
                    cases += 1;

                    if (dCmp(q.marginAmount, '0') < 0) {
                        throw new Error(
                            `NEGATIVE MARGIN: rate=${rate} recipient=${amount} bps=${bps} dec=${dec} ` +
                                `-> source=${q.sourceAmount} margin=${q.marginAmount}`,
                        );
                    }
                }
            }
        }
    }

    console.log(`       (${cases} combinations)`);
});

check('a bigger margin never earns less', () => {
    // Monotonicity. Catches a margin that is applied but then partly
    // cancelled by a rounding step — which a sign-only test would miss.
    for (const rate of RATES) {
        for (const amount of ['30', '999.99', '50000']) {
            let previous = '-1';
            for (const bps of [0, 1, 25, 100, 250, 500]) {
                const q = quoteFromSource(amount, rate, bps, 2);
                if (previous !== '-1' && dCmp(q.marginAmount, previous) < 0) {
                    throw new Error(
                        `margin went DOWN as bps went up: rate=${rate} amount=${amount} ` +
                            `bps=${bps} margin=${q.marginAmount} < previous ${previous}`,
                    );
                }
                previous = q.marginAmount;
            }
        }
    }
});

check('round-tripping never favours the customer', () => {
    /**
     * Quote forward, then quote the resulting recipient amount backward.
     *
     * The two directions must agree closely enough that neither is an
     * arbitrage against Vyre. Coming back CHEAPER by more than one minor
     * unit would mean a customer could get a better price by phrasing the
     * same transfer the other way round.
     *
     * An earlier version of this test had an empty conditional and a few
     * `void` statements, so it asserted nothing at all and passed. One
     * minor unit of slack is the real tolerance — rounding has to land
     * somewhere.
     */
    let cases = 0;

    for (const rate of RATES) {
        for (const amount of ['30', '999.99', '50000']) {
            for (const bps of [0, 100, 500]) {
                const forward = quoteFromSource(amount, rate, bps, 2);
                if (dCmp(forward.recipientAmount, '0') <= 0) continue;

                const back = quoteFromRecipient(forward.recipientAmount, rate, bps, 2);
                cases += 1;

                // How much cheaper the reverse quote is. Negative means dearer,
                // which is harmless.
                const cheaperBy = dSub(amount, back.sourceAmount);

                /**
                 * The tolerance is NOT a flat 0.01.
                 *
                 * Forward quoting rounds the recipient's amount down to a
                 * whole destination minor unit, and at a low rate that unit
                 * is worth a lot of source currency — one cent is ₦4 at
                 * ₦400/$. So the honest slack is one destination minor unit
                 * expressed in SOURCE terms, plus one source minor unit for
                 * the reverse rounding.
                 *
                 * A flat 0.01 flagged rate=0.0025 as a failure, and it was
                 * right to: ₦30 -> $0.07 -> ₦28 is a real 6.7% overcharge.
                 * That is a minimum-transfer problem, covered by
                 * minSourceAmount below, not a tolerance to widen blindly.
                 */
                const destMinorUnitInSource = dDiv('0.01', forward.customerRate, 8, 'up');
                const tolerance = dAdd(destMinorUnitInSource, '0.01');

                if (dCmp(cheaperBy, tolerance) > 0) {
                    throw new Error(
                        `reverse quote is cheaper by ${cheaperBy} (tolerance ${tolerance}): ` +
                            `rate=${rate} bps=${bps} ` +
                            `${amount} -> ${forward.recipientAmount} -> ${back.sourceAmount}`,
                    );
                }
            }
        }
    }

    ok(cases > 0, 'cases ran');
    console.log(`       (${cases} round trips)`);
});

console.log('\nquantization — the minimum honest transfer');

check('the ₦30 case the property test found', () => {
    // ₦30 at ₦400/$ delivers $0.075, which rounds down to $0.07. The
    // customer sent ₦30 and received ₦28 of value, and Vyre kept the
    // difference — so the revenue invariant holds and nothing else catches
    // it. A 667 bps overcharge, silently.
    const loss = quantizationLossBps('30', '0.0025', 0, 2);
    ok(loss > 600, `expected a large loss, got ${loss} bps`);
});

check('the same corridor is fine at a sane amount', () => {
    const loss = quantizationLossBps('50000', '0.0025', 0, 2);
    ok(loss <= 10, `expected under 10 bps, got ${loss} bps`);
});

check('minSourceAmount derives the threshold', () => {
    // 0.01 x 10000 / (0.0025 x 10) = ₦4,000 to hold the loss under 0.1%.
    eq(minSourceAmount('0.0025', 2, 10), '4000.00', 'NGN->USD floor at 10 bps');
});

check('the derived threshold actually holds', () => {
    // The real check: the number it hands back must satisfy the bound it
    // claims, for every rate in the grid.
    for (const rate of RATES) {
        for (const dec of [0, 2]) {
            for (const maxBps of [1, 10, 50]) {
                const floor = minSourceAmount(rate, dec, maxBps);
                const loss = quantizationLossBps(floor, rate, 0, dec);
                if (loss > maxBps) {
                    throw new Error(
                        `floor ${floor} for rate=${rate} dec=${dec} claims <=${maxBps} bps but loses ${loss}`,
                    );
                }
            }
        }
    }
});

check('a high rate needs almost no minimum', () => {
    // At ₦1500/$ one kobo is a vanishing amount of dollar, so the floor is
    // tiny — this problem only bites when the destination unit is coarse
    // relative to the source.
    const floor = minSourceAmount('1500', 2, 10);
    ok(dCmp(floor, '1') < 0, `expected well under 1, got ${floor}`);
});

check('a stricter bound demands a bigger minimum', () => {
    const loose = minSourceAmount('0.0025', 2, 50);
    const strict = minSourceAmount('0.0025', 2, 1);
    ok(dCmp(strict, loose) > 0, `${strict} should exceed ${loose}`);
});

check('an exact division loses nothing', () => {
    eq(String(quantizationLossBps('30', '1500', 0, 2)), '0', 'no loss');
});

/* ═══════════════════════════════════════════════════════════════════════
   5. The backstop
   ═══════════════════════════════════════════════════════════════════════ */

console.log('\nassertQuoteIsProfitable');

check('passes a good quote', () => {
    assertQuoteIsProfitable(quoteFromSource('30', '1500', 100, 2));
});

check('refuses an upside-down quote', () => {
    // Hand-built, because the functions above cannot produce one. This is
    // the guard for whoever adds a fee or a promotional rate later.
    throwsPayout(
        () =>
            assertQuoteIsProfitable({
                providerRate: '1500',
                customerRate: '1600',
                sourceAmount: '30',
                recipientAmount: '48000',
                marginAmount: '-2.00',
                marginBps: 0,
            }),
        'lose money',
    );
});

/* ── report ──────────────────────────────────────────────────────────── */

console.log(`\n${pass} passed, ${failures.length} failed\n`);
if (failures.length) {
    for (const f of failures) console.log(`  - ${f}`);
    process.exit(1);
}
