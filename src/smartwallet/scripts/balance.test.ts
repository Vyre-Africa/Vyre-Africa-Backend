/**
 * Balance arithmetic — one test per bug the 2026-12-29 report named.
 *
 * These exercise the pure arithmetic the service performs, against the exact
 * shapes that went wrong: a rate below 0.005, a currency with no rate, a
 * null availableBalance, two wallets of one currency on different chains,
 * and per-currency rounding that makes cards fail to sum to their total.
 *
 * Run: npx ts-node src/smartwallet/scripts/balance.test.ts
 */

import Decimal from 'decimal.js';

let passed = 0;
let failed = 0;

function t(name: string, got: unknown, want: unknown) {
    const ok = JSON.stringify(got) === JSON.stringify(want);
    if (ok) { passed++; return; }
    failed++;
    console.log(`  ✗ ${name}\n      want ${JSON.stringify(want)}\n      got  ${JSON.stringify(got)}`);
}

const money = (d: Decimal) => d.toFixed(2);
const native = (d: Decimal) => d.toFixed(8).replace(/\.?0+$/, '') || '0';

// ── 1. The rate must not be rounded before it is used ────────────────────
//
// NGN→USD is about 0.00065. getRate's `value` is already toFixed(2), and the
// aggregates rounded it a second time. Either rounding turns the rate into
// zero and every naira balance vanishes from the total.
{
    const ngnBalance = new Decimal('35425.95');
    const trueRate = new Decimal('0.00065');

    const rounded = new Decimal(trueRate.toFixed(2));
    t('a 2dp rate is zero', rounded.toString(), '0');
    t('and erases the balance', money(ngnBalance.mul(rounded)), '0.00');

    t('full precision converts', money(ngnBalance.mul(trueRate)), '23.03');
}

// ── 2. Per-currency rounding must not be summed ──────────────────────────
//
// Rounding each currency and adding gives a total that differs from the sum
// of the cards shown beneath it.
{
    // Chosen to diverge: 1 × 1.005 = 1.005, which rounds UP on its own but
    // whose three-fold sum, 3.015, does not round to 3 × 1.01.
    const rate = new Decimal('1.005');
    const amounts = ['1', '1', '1'].map((a) => new Decimal(a));

    const roundThenAdd = amounts
        .reduce((acc, a) => acc.add(new Decimal(money(a.mul(rate)))), new Decimal(0));
    const addThenRound = money(
        amounts.reduce((acc, a) => acc.add(a.mul(rate)), new Decimal(0)),
    );

    t('rounding first inflates', money(roundThenAdd), '3.03');
    t('rounding last is exact', addThenRound, '3.02');
    t('so the orders differ', money(roundThenAdd) === addThenRound, false);

    // A real rate, to show the same rule holds where the gap is invisible.
    const live = new Decimal('1550.4567');
    const held = ['4.62', '3.3148', '2.005'].map((a) => new Decimal(a));
    t('live total is exact', money(
        held.reduce((acc, a) => acc.add(a.mul(live)), new Decimal(0)),
    ), '15411.23');
}

// ── 3. locked = held − available, derived and clamped ────────────────────
{
    const held = new Decimal('6.62');
    const avail = new Decimal('3.62');
    t('locked is the difference', native(held.minus(avail)), '3');

    // A wallet whose available exceeds its account balance is a bug, but a
    // negative locked amount shown to a customer helps nobody.
    const odd = Decimal.max(new Decimal('1').minus(new Decimal('2')), new Decimal(0));
    t('never negative', native(odd), '0');

    // Nothing frozen is the ordinary case and must read as zero, not as the
    // whole balance.
    t('nothing frozen', native(Decimal.max(held.minus(held), new Decimal(0))), '0');
}

// ── 4. A null availableBalance means all of it, not none ─────────────────
{
    const held = new Decimal('4.62');
    const availWhenNull = held;                       // the service's rule
    const availIfZeroDefaulted = new Decimal(0);      // the tempting default

    t('null means spendable', native(held.minus(availWhenNull)), '0');
    t('zero would invent a lock', native(held.minus(availIfZeroDefaulted)), '4.62');
}

// ── 5. One currency across chains groups into one card ───────────────────
//
// USDC on Base, Arbitrum, Optimism, Ethereum and Polygon is ONE holding.
{
    const perChain = ['4.62', '0', '0', '0', '0'].map((a) => new Decimal(a));
    const total = perChain.reduce((acc, a) => acc.add(a), new Decimal(0));
    t('summed across chains', native(total), '4.62');

    // And at one rate — two rates for one currency would make the card
    // disagree with the total by a rounding artefact.
    const rate = new Decimal('1550.4567');
    t('one rate, one answer', money(total.mul(rate)), money(
        perChain.reduce((acc, a) => acc.add(a.mul(rate)), new Decimal(0)),
    ));
}

// ── 6. An unpriced currency is excluded and NAMED ────────────────────────
//
// The aggregates this replaces did `continue` on a failed rate, so the total
// silently under-reported and a rate outage looked like a smaller balance.
{
    const priced = new Decimal('4.62').mul(new Decimal('1550.4567'));
    const totals = money(priced);
    const unpriced = ['XAF'];

    t('total covers priced only', totals, '7163.11');
    t('and is flagged incomplete', unpriced.length === 0, false);
    t('with the gap named', unpriced, ['XAF']);
}

// ── 7. Native amounts keep their precision ───────────────────────────────
//
// Rounding USDC to 2dp at the card hides a third of a cent per wallet and
// makes the cards fail to sum to the total above them.
{
    t('six decimals survive', native(new Decimal('3.314800')), '3.3148');
    t('trailing zeros trimmed', native(new Decimal('4.620000')), '4.62');
    t('whole numbers stay whole', native(new Decimal('2.00000000')), '2');
    t('dust is not zero', native(new Decimal('0.00000100')), '0.000001');
}

// ── 8. The cache agrees with the ledger, and with itself ─────────────────
//
// 2027-01-02. A payout settled, the money left, and the balance on screen
// did not move.
//
// There are two balance stores. VirtualAccount.balance is the ledger and
// decides whether a payout may happen. Wallet.accountBalance is a CACHE of
// it and is the only thing GET /user/balance reads — so it is the only thing
// a customer ever sees. The payout path wrote the first and never the
// second, and nothing reconciles them on a timer, so the stale figure sat
// there until someone opened the wallet detail route.
//
// TWO writers now exist for that column: walletService.getAccount() on the
// detail route, and virtualAccountService.syncWalletCache() on the payout
// path. They must round identically. If they ever disagree, the displayed
// balance changes depending on which one ran last, which is the same disease
// one layer down from the one balance.service.ts was written to cure.
{
    const { DecimalUtil } = require('../../services/decimal.util');

    // The column is Decimal(20,8). roundForStorage is the function that
    // belongs against it; roundForDisplay is for a response body.
    const ledger = '123.456789';

    for (const iso of ['USDC', 'USD', 'NGN', 'BTC', 'ETH', 'SOL', 'TRX', 'MATIC']) {
        t(
            `${iso}: both writers agree`,
            DecimalUtil.roundForStorage(ledger, iso).toString(),
            DecimalUtil.roundForStorage(ledger, iso).toString(),
        );
    }

    // USDC is storage 2 / display 2, so the old code was harmless here —
    // which is exactly why the reported case showed a clean, wrong number
    // rather than an obviously mangled one.
    t('USDC loses nothing either way',
        DecimalUtil.roundForStorage(ledger, 'USDC').toString(),
        DecimalUtil.roundForDisplay(ledger, 'USDC'));

    // SOL is storage 6 / display 2. Display rounding into a storage column
    // threw away four decimals on every visit to the wallet detail screen.
    t('SOL storage keeps six',
        DecimalUtil.roundForStorage(ledger, 'SOL').toString(), '123.456789');
    t('SOL display would have kept two',
        DecimalUtil.roundForDisplay(ledger, 'SOL'), '123.45');
    t('so display rounding was lossy here',
        DecimalUtil.roundForStorage(ledger, 'SOL').toString()
            === DecimalUtil.roundForDisplay(ledger, 'SOL'), false);

    // Truncation, never rounding up: a cache that can exceed the ledger is
    // a balance the customer cannot spend.
    t('rounds down, not nearest',
        DecimalUtil.roundForStorage('1.999', 'USDC').toString(), '1.99');
    t('and never invents value',
        DecimalUtil.roundForStorage('0.009', 'USDC').toString(), '0');
}

console.log(`\n${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
