// src/payouts/core/quote.test.ts
//
// Run:  npx ts-node src/payouts/core/quote.test.ts
//
// No database, no provider. Every function under test is pure, which is why
// they live in quote.ts rather than in the service.
//
// Two things get the property treatment: the debit always covers the amount
// plus every fee, and Vyre's fee never leaves the configured band. Both are
// invariants that a sign error or a rounding slip breaks silently, with every
// number still looking plausible.

import { dAdd, dCmp, dSub } from './decimal';
import { PayoutError } from './errors';
import type { DestinationKind } from './port';
import {
    buildFeeLines,
    rejectionError,
    rejectionFor,
    secondsRemaining,
    type FeeInput,
} from './quote';
import { isMinimumFee, VYRE_PAYOUT_FEE, vyreFeeUsd } from '../config/pricing.config';

/**
 * Declared locally so this file needs no ambient node types — the same
 * reason the other test files do it.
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

function eq<T>(actual: T, expected: T, what: string): void {
    if (JSON.stringify(actual) !== JSON.stringify(expected)) {
        throw new Error(`${what}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
    }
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

function fees(over: Partial<FeeInput> = {}): FeeInput {
    return {
        sendAmountUsd: '30.00',
        vyreFeeUsd: '2.00',
        networkFeeUsd: '0.04',
        networkMeasured: true,
        ...over,
    };
}

/* ═══════════════════════════════════════════════════════════════════════
   1. Vyre's fee
   ═══════════════════════════════════════════════════════════════════════ */

console.log('\nvyreFeeUsd');

check('the documented curve', () => {
    // The table in pricing.config, asserted so the comment cannot drift
    // from the code.
    eq(vyreFeeUsd('20'), '2.00', '$20');
    eq(vyreFeeUsd('50'), '2.00', '$50');
    eq(vyreFeeUsd('100'), '2.00', '$100');
    eq(vyreFeeUsd('500'), '6.00', '$500');
    eq(vyreFeeUsd('2400'), '25.00', '$2400');
    eq(vyreFeeUsd('100000'), '25.00', 'very large');
});

check('$100 is exactly where the floor stops binding', () => {
    // 1% + $1 = $2 at precisely $100, so this is the hinge of the whole
    // curve and worth pinning.
    eq(vyreFeeUsd('100'), '2.00', 'at 100');
    ok(isMinimumFee('99.99'), 'below 100 the floor applies');
    ok(dCmp(vyreFeeUsd('100.01'), '2.00') > 0, 'above 100 it does not');
});

check('never below the floor or above the cap', () => {
    for (const amount of ['0.01', '1', '7.77', '30', '99.99', '100', '1234.56', '99999']) {
        const fee = vyreFeeUsd(amount);
        ok(dCmp(fee, VYRE_PAYOUT_FEE.minUsd) >= 0, `${amount}: ${fee} below the floor`);
        ok(dCmp(fee, VYRE_PAYOUT_FEE.maxUsd) <= 0, `${amount}: ${fee} above the cap`);
    }
});

check('monotonic — a bigger transfer never costs less', () => {
    let previous = '0';
    for (const amount of ['0.01', '1', '50', '100', '150', '500', '1000', '2400', '5000']) {
        const fee = vyreFeeUsd(amount);
        ok(dCmp(fee, previous) >= 0, `fee fell: ${amount} -> ${fee} after ${previous}`);
        previous = fee;
    }
});

check('always two decimal places', () => {
    // It is a USD charge on a statement, so "2" is wrong where "2.00" is
    // right, and a bare integer is how a UI ends up printing "$2".
    for (const amount of ['30', '100', '500', '2400']) {
        const fee = vyreFeeUsd(amount);
        ok(/^\d+\.\d{2}$/.test(fee), `${amount} -> ${fee} is not 2dp`);
    }
});

/* ═══════════════════════════════════════════════════════════════════════
   2. The lines
   ═══════════════════════════════════════════════════════════════════════ */

console.log('\nbuildFeeLines');

check('the worked example', () => {
    // $30 to Nigeria: measured rail, minimum Vyre fee.
    const t = buildFeeLines(fees());
    eq(t.lines.map((l) => l.key), ['amount', 'network', 'vyre'], 'order');
    eq(t.lines[0]!.amountUsd, '30.00', 'amount');
    eq(t.lines[1]!.amountUsd, '0.04', 'network');
    eq(t.lines[2]!.amountUsd, '2.00', 'vyre');
    eq(t.totalFeeUsd, '2.04', 'fees');
    eq(t.totalDebitUsd, '32.04', 'debit');
    ok(t.exact, 'measured rail is exact');
    eq(t.refundNote, undefined, 'no refund note when exact');
});

check('fees are ADDITIVE, not deducted', () => {
    // The recipient gets the full send amount's worth. Deducting instead
    // would quietly shortchange them against the number they typed.
    const t = buildFeeLines(fees());
    eq(t.lines[0]!.amountUsd, '30.00', 'the amount line is untouched by fees');
    ok(dCmp(t.totalDebitUsd, '30.00') > 0, 'the debit exceeds the amount');
});

check('an unmeasured rail is estimated and carries the refund promise', () => {
    const t = buildFeeLines(fees({ networkMeasured: false, networkFeeUsd: '3.54' }));
    eq(t.lines[1]!.confidence, 'estimated', 'network confidence');
    ok(!t.exact, 'not exact');
    ok(!!t.refundNote && /returned to your balance/i.test(t.refundNote), 'refund note present');
});

check("Vyre's line is always measured", () => {
    // It is our own formula, not a guess about someone else's pricing.
    const t = buildFeeLines(fees({ networkMeasured: false }));
    eq(t.lines[2]!.confidence, 'measured', 'vyre confidence');
});

check('notes appear only when supplied', () => {
    const bare = buildFeeLines(fees());
    eq(bare.lines[1]!.note, undefined, 'no network note');
    eq(bare.lines[2]!.note, undefined, 'no vyre note');

    const noted = buildFeeLines(fees({ networkNote: 'Measured on a real transfer.', minimumFeeNote: 'Minimum applies.' }));
    eq(noted.lines[1]!.note, 'Measured on a real transfer.', 'network note');
    eq(noted.lines[2]!.note, 'Minimum applies.', 'vyre note');
});

check('a zero network fee is fine', () => {
    // book-transfer measured at zero, and it must not read as missing.
    const t = buildFeeLines(fees({ networkFeeUsd: '0' }));
    eq(t.lines[1]!.amountUsd, '0.00', 'network');
    eq(t.totalDebitUsd, '32.00', 'debit');
});

check('rejects junk rather than coercing it', () => {
    throwsPayout(() => buildFeeLines(fees({ sendAmountUsd: '' })), 'decimal string');
    throwsPayout(() => buildFeeLines(fees({ networkFeeUsd: 'abc' })), 'decimal string');
    throwsPayout(() => buildFeeLines(fees({ vyreFeeUsd: '-1' })), 'not be negative');
    throwsPayout(() => buildFeeLines(fees({ sendAmountUsd: '0' })), 'positive');
});

/* ═══════════════════════════════════════════════════════════════════════
   3. THE PROPERTY — the debit always covers everything
   ═══════════════════════════════════════════════════════════════════════ */

console.log('\nproperty: the frozen debit covers the amount and every fee');

/**
 * `totalDebitUsd` is the figure frozen on the customer's balance. If it ever
 * comes to less than the amount plus the fees, Vyre has funded the shortfall
 * out of its own float — silently, with every line on the screen still
 * adding up to something that looks right.
 *
 * Rounding is the way that happens: three lines each rounded independently,
 * then summed. The invariant is what catches it.
 */
check('debit >= amount + network + vyre, across the grid', () => {
    const amounts = ['0.01', '0.99', '1', '7.77', '30', '99.99', '100', '100.01', '333.33', '2400', '99999'];
    const networks = ['0', '0.001', '0.04', '0.63', '3.54', '6.89', '15'];
    let cases = 0;

    for (const sendAmountUsd of amounts) {
        for (const networkFeeUsd of networks) {
            for (const networkMeasured of [true, false]) {
                const t = buildFeeLines({
                    sendAmountUsd,
                    vyreFeeUsd: vyreFeeUsd(sendAmountUsd),
                    networkFeeUsd,
                    networkMeasured,
                });
                cases += 1;

                const sum = dAdd(dAdd(t.lines[0]!.amountUsd, t.lines[1]!.amountUsd), t.lines[2]!.amountUsd);
                if (dCmp(t.totalDebitUsd, sum) < 0) {
                    throw new Error(
                        `debit ${t.totalDebitUsd} < lines ${sum} for ${sendAmountUsd} / ${networkFeeUsd}`,
                    );
                }

                // And the fee total is the two fee lines, nothing else.
                const feeSum = dAdd(t.lines[1]!.amountUsd, t.lines[2]!.amountUsd);
                if (dCmp(t.totalFeeUsd, feeSum) < 0) {
                    throw new Error(`fee total ${t.totalFeeUsd} < ${feeSum}`);
                }

                // The debit minus the amount is exactly the fees.
                const implied = dSub(t.totalDebitUsd, t.lines[0]!.amountUsd);
                if (dCmp(implied, t.totalFeeUsd) !== 0) {
                    throw new Error(`debit - amount = ${implied}, but totalFeeUsd = ${t.totalFeeUsd}`);
                }
            }
        }
    }

    console.log(`       (${cases} combinations)`);
});

/* ═══════════════════════════════════════════════════════════════════════
   4. Spending a quote
   ═══════════════════════════════════════════════════════════════════════ */

console.log('\nrejectionFor');

const MINE = 'user_1';
function stored(over: Partial<{
    userId: string;
    status: string;
    expiresAt: Date;
    destinationCurrency: string;
    destinationKind: string;
}> = {}) {
    return {
        userId: MINE,
        status: 'ACTIVE',
        expiresAt: new Date(Date.now() + 60_000),
        destinationCurrency: 'NGN',
        destinationKind: 'bank',
        ...over,
    };
}

const ASKED = { userId: MINE, destinationCurrency: 'NGN', destinationKind: 'bank' as DestinationKind };

check('a good quote is spendable', () => {
    eq(rejectionFor(stored(), ASKED), null, 'rejection');
});

check('missing', () => eq(rejectionFor(null, ASKED), 'NOT_FOUND', 'rejection'));

check("someone else's quote reads as NOT_YOURS", () => {
    eq(rejectionFor(stored({ userId: 'user_2' }), ASKED), 'NOT_YOURS', 'rejection');
});

check("ownership is checked BEFORE expiry", () => {
    // Otherwise the error distinguishes an expired quote from a live one
    // belonging to someone else, which is information about another account.
    const other = stored({ userId: 'user_2', expiresAt: new Date(Date.now() - 1) });
    eq(rejectionFor(other, ASKED), 'NOT_YOURS', 'rejection');
});

check('consumed', () => {
    eq(rejectionFor(stored({ status: 'CONSUMED' }), ASKED), 'ALREADY_USED', 'rejection');
});

check('expired', () => {
    eq(rejectionFor(stored({ expiresAt: new Date(Date.now() - 1) }), ASKED), 'EXPIRED', 'rejection');
});

check('expiry is inclusive at the boundary', () => {
    const now = new Date();
    eq(rejectionFor(stored({ expiresAt: now }), ASKED, now), 'EXPIRED', 'rejection');
});

check('a quote cannot be spent on a different corridor', () => {
    // Without this, a quote priced for a Naira bank transfer could be spent
    // on a Kenyan wallet at the Naira rate.
    eq(
        rejectionFor(stored(), { ...ASKED, destinationCurrency: 'KES' }),
        'WRONG_CORRIDOR',
        'different currency',
    );
    eq(
        rejectionFor(stored(), { ...ASKED, destinationKind: 'mobileMoney' }),
        'WRONG_CORRIDOR',
        'different kind',
    );
});

check('the currency comparison is case-insensitive on the way in', () => {
    eq(rejectionFor(stored(), { ...ASKED, destinationCurrency: 'ngn' }), null, 'rejection');
});

console.log('\nrejectionError');

check('every reason produces a PayoutError', () => {
    for (const r of ['NOT_FOUND', 'NOT_YOURS', 'EXPIRED', 'ALREADY_USED', 'WRONG_CORRIDOR'] as const) {
        const e = rejectionError(r);
        ok(e instanceof PayoutError, `${r} should be a PayoutError`);
        ok(e.message.length > 0, `${r} should have a message`);
    }
});

check("NOT_YOURS tells the customer nothing about another account", () => {
    // Same sentence as NOT_FOUND. The distinction lives in the detail, for
    // the operator, not in what the caller is told.
    eq(rejectionError('NOT_YOURS').message, rejectionError('NOT_FOUND').message, 'customer-facing message');
    ok(!!rejectionError('NOT_YOURS').meta.detail, 'but the operator detail says which it was');
});

check('expired and already-used say different things', () => {
    // They send the customer to different places: one re-quotes, the other
    // checks their activity before trying again.
    ok(
        rejectionError('EXPIRED').message !== rejectionError('ALREADY_USED').message,
        'these must not collapse into one message',
    );
    ok(/expired/i.test(rejectionError('EXPIRED').message), 'expired says so');
    ok(/already/i.test(rejectionError('ALREADY_USED').message), 'already-used says so');
});

console.log('\nsecondsRemaining');

check('counts down and floors at zero', () => {
    const now = new Date();
    eq(secondsRemaining(new Date(now.getTime() + 120_000), now), 120, '120s');
    eq(secondsRemaining(new Date(now.getTime() + 1_500), now), 1, 'rounds down');
    eq(secondsRemaining(new Date(now.getTime() - 60_000), now), 0, 'never negative');
});

/* ── report ──────────────────────────────────────────────────────────── */

console.log(`\n${pass} passed, ${failures.length} failed\n`);
if (failures.length) {
    for (const f of failures) console.log(`  - ${f}`);
    process.exit(1);
}
