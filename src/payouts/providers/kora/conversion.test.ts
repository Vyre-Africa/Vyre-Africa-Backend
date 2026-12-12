// src/payouts/providers/kora/conversion.test.ts
//
// Run:  npx ts-node payouts/providers/kora/conversion.test.ts
//
// No network. Two things are tested here and both are things that would
// otherwise be found in production:
//
//   · decimal arithmetic on money, where binary floating point is wrong
//     in ways that look right until a user reads the figure
//   · the expiry guard in front of a MONEY-MOVING call, where the whole
//     point is that it fires before the request leaves
//
// The wire mapping itself is not tested: it is written from documentation
// that has been wrong three times on this provider, so a test asserting it
// would only prove the docs were copied faithfully. That is what the
// `--convert` probe is for, against the live API.

import { isQuoteExpired, quoteHasHeadroom, type ConversionQuote } from '../../core/conversion';
import { PayoutError } from '../../core/errors';
import { decimalMultiply, executeConversion } from './conversion';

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

function check(name: string, fn: () => void | Promise<void>): void {
    try {
        const r = fn();
        if (r instanceof Promise) throw new Error('use checkAsync for async tests');
        pass += 1;
        console.log(`  ok   ${name}`);
    } catch (e: unknown) {
        failures.push(`${name}: ${e instanceof Error ? e.message : String(e)}`);
        console.log(`  FAIL ${name}`);
        console.log(`       ${e instanceof Error ? e.message : String(e)}`);
    }
}

const asyncChecks: Array<() => Promise<void>> = [];
function checkAsync(name: string, fn: () => Promise<void>): void {
    asyncChecks.push(async () => {
        try {
            await fn();
            pass += 1;
            console.log(`  ok   ${name}`);
        } catch (e: unknown) {
            failures.push(`${name}: ${e instanceof Error ? e.message : String(e)}`);
            console.log(`  FAIL ${name}`);
            console.log(`       ${e instanceof Error ? e.message : String(e)}`);
        }
    });
}

function eq<T>(actual: T, expected: T, what: string): void {
    if (JSON.stringify(actual) !== JSON.stringify(expected)) {
        throw new Error(`${what}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
    }
}

function ok(cond: boolean, what: string): void {
    if (!cond) throw new Error(what);
}

function quote(over: Partial<ConversionQuote> = {}): ConversionQuote {
    return {
        rateReference: 'kora-rate-abc123',
        rate: '1538.46',
        from: { amount: '100', currency: 'USD' },
        to: { amount: '153846', currency: 'NGN' },
        expiresInSeconds: 30,
        expiresAt: new Date(Date.now() + 30_000),
        ...over,
    };
}

/* ═══════════════════════════════════════════════════════════════════════
   1. Decimal arithmetic
   ═══════════════════════════════════════════════════════════════════════ */

console.log('\ndecimalMultiply');

check('whole numbers', () => eq(decimalMultiply('100', '20'), '2000', 'product'));

check('a realistic USD->NGN rate', () => eq(decimalMultiply('100', '1538.46'), '153846', 'product'));

check('0.1 x 3 — the case this function exists for', () => {
    // Number('0.1') * Number('3') is 0.30000000000000004. Shown to a user
    // converting their money, that is not a rounding nit; it is a figure
    // that destroys confidence in the number next to it.
    eq(decimalMultiply('0.1', '3'), '0.3', 'product');
    ok(0.1 * 3 !== 0.3, 'and floating point really does get this wrong');
});

check('both sides fractional', () => eq(decimalMultiply('1.5', '2.5'), '3.75', 'product'));

check('a tiny rate', () => eq(decimalMultiply('1000', '0.0001'), '0.1', 'product'));

check('trailing zeros are stripped, not left dangling', () => {
    eq(decimalMultiply('2.50', '2'), '5', 'product');
    eq(decimalMultiply('1.10', '1.10'), '1.21', 'product');
});

check('a long rate keeps every digit', () => {
    // 1 / 0.00065 as Kora might send it. No rounding here: the rounding
    // decision belongs to whoever displays or reconciles the figure, not
    // to the transport.
    eq(decimalMultiply('3', '1538.4615384615386'), '4615.3846153846158', 'product');
});

check('zero', () => {
    eq(decimalMultiply('0', '1538.46'), '0', 'product');
    eq(decimalMultiply('100', '0'), '0', 'product');
});

/* ═══════════════════════════════════════════════════════════════════════
   2. Expiry
   ═══════════════════════════════════════════════════════════════════════ */

console.log('\nquote expiry');

check('a fresh quote is not expired', () => {
    ok(!isQuoteExpired(quote()), 'should be live');
});

check('a lapsed quote is expired', () => {
    ok(isQuoteExpired(quote({ expiresAt: new Date(Date.now() - 1000) })), 'should be expired');
});

check('expiry is inclusive at the boundary', () => {
    // A quote expiring exactly now is treated as gone rather than usable.
    // The alternative is a race decided by milliseconds, on a call that
    // moves money.
    const now = new Date();
    ok(isQuoteExpired(quote({ expiresAt: now }), now), 'the boundary counts as expired');
});

check('headroom rejects a quote with seconds left', () => {
    // Technically valid, practically useless: a two-second quote will
    // usually lose the race, and an expiry-failed execute costs a round
    // trip and a confusing error for the user.
    const q = quote({ expiresAt: new Date(Date.now() + 2000) });
    ok(!isQuoteExpired(q), 'still valid...');
    ok(!quoteHasHeadroom(q), '...but not worth executing');
});

check('headroom accepts a comfortable quote', () => {
    ok(quoteHasHeadroom(quote({ expiresAt: new Date(Date.now() + 30_000) })), 'should have headroom');
});

check('the headroom window is configurable', () => {
    const q = quote({ expiresAt: new Date(Date.now() + 10_000) });
    ok(quoteHasHeadroom(q, 5), '5s window: fine');
    ok(!quoteHasHeadroom(q, 20), '20s window: not fine');
});

/* ═══════════════════════════════════════════════════════════════════════
   3. The guard in front of the money-moving call
   ═══════════════════════════════════════════════════════════════════════ */

console.log('\nexecuteConversion guards');

/**
 * These assert the request NEVER LEAVES. No HTTP mock is installed, so if a
 * guard failed to fire the call would attempt a real request — and with no
 * credentials configured `koraRequest` throws PROVIDER_CREDENTIALS, which
 * is a different code from the one asserted. So a silently removed guard
 * fails this test rather than passing it by accident.
 */
checkAsync('refuses an expired rate before sending', async () => {
    let caught: unknown;
    try {
        await executeConversion(quote({ expiresAt: new Date(Date.now() - 1) }), { name: 'Jane Doe' });
    } catch (e) {
        caught = e;
    }

    ok(caught instanceof PayoutError, `expected PayoutError, got ${String(caught)}`);
    const err = caught as PayoutError;
    eq(err.code, 'INVALID_REQUEST', 'code');
    ok(/expired/i.test(err.message), `message should say expired, got: ${err.message}`);
    ok(
        !/KORA_SECRET_KEY/.test(err.message),
        'a credentials error here would mean the guard let the request through',
    );
});

checkAsync('refuses a quote with no rate reference', async () => {
    let caught: unknown;
    try {
        await executeConversion(quote({ rateReference: '' }), { name: 'Jane Doe' });
    } catch (e) {
        caught = e;
    }

    ok(caught instanceof PayoutError, `expected PayoutError, got ${String(caught)}`);
    eq((caught as PayoutError).code, 'INVALID_REQUEST', 'code');
    ok(
        !/KORA_SECRET_KEY/.test((caught as PayoutError).message),
        'again: a credentials error would mean the request was attempted',
    );
});

/* ── report ──────────────────────────────────────────────────────────── */

void (async () => {
    for (const c of asyncChecks) await c();

    console.log(`\n${pass} passed, ${failures.length} failed\n`);
    if (failures.length) {
        for (const f of failures) console.log(`  - ${f}`);
        process.exit(1);
    }
})();
