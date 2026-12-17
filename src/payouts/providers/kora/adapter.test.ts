// src/payouts/providers/kora/adapter.test.ts
//
// Run:  npx ts-node payouts/providers/kora/adapter.test.ts
//
// ── What this file is actually for ──────────────────────────────────
//
// The adapter DECLARES what Kora supports. The mapper BUILDS the payload.
// Those are two separate statements of the same fact, and nothing has so far
// tied them together — so a corridor could sit in `supports`, pass routing,
// reach the mapper and throw there. Routing would have said yes and the
// money would not have moved.
//
// This walks every corridor the adapter claims and proves the mapper builds
// a payload for it. No network: toDisbursePayload is pure.

import { corridor, type DestinationKind } from '../../core/port';
import type { PayoutAddress, PayoutDestination, PayoutRequest } from '../../core/types';
import { koraPayoutProvider } from './adapter';
import { toDisbursePayload } from './mapper';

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

function ok(cond: boolean, what: string): void {
    if (!cond) throw new Error(what);
}

const ADDRESS: PayoutAddress = {
    country: 'US',
    state: 'NY',
    city: 'New York',
    zipCode: '10001',
    street: '1 Example Street',
    fullAddress: '1 Example Street, New York, NY 10001, US',
};

/** A destination of the given kind, filled in as completely as that kind needs. */
function destinationFor(kind: DestinationKind, currency: string): PayoutDestination {
    // The operator slug is REQUIRED on disburse (measured 17 Dec) and the
    // slug differs by country, so the fixture follows the currency.
    if (kind === 'mobileMoney') {
        return {
            kind: 'mobileMoney',
            mobileNumber: currency === 'KES' ? '254712345678' : '233501234567',
            operator: currency === 'KES' ? 'safaricom-ke' : 'mtn-gh',
        };
    }
    if (kind === 'crypto') return { kind: 'crypto', network: 'TRON', destinationAddress: 'TXxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx' };

    if (currency === 'USD') {
        return {
            kind: 'bank',
            bank: 'CHASE',
            account: '000123456789',
            accountName: 'Jane Doe',
            bankName: 'JPMorgan Chase',
            beneficiaryType: 'individual',
            accountType: 'checking',
            accountNumberType: 'account_number',
            paymentMethod: 'AbaRouting',
            routingNumber: '021000021',
            address: ADDRESS,
        };
    }

    return { kind: 'bank', bank: '044', account: '0123456789' };
}

function requestFor(currency: string, kind: DestinationKind): PayoutRequest {
    return {
        reference: `test-${currency}-${kind}`,
        money: { amount: '100', currency },
        destination: destinationFor(kind, currency),
        customer: { name: 'Jane Doe', email: 'jane@example.com' },
        narration: 'test',
    };
}

/* ═══════════════════════════════════════════════════════════════════════
   1. Every declared corridor must be buildable
   ═══════════════════════════════════════════════════════════════════════ */

console.log('\nevery declared corridor builds a payload');

const { supports, proven } = koraPayoutProvider.capabilities;

for (const kind of ['bank', 'mobileMoney', 'crypto'] as DestinationKind[]) {
    for (const currency of supports[kind]) {
        check(`${currency} -> ${kind}`, () => {
            const payload = toDisbursePayload(requestFor(currency, kind)) as {
                destination?: { type?: string; amount?: string; currency?: string; [k: string]: unknown };
                reference?: string;
            };

            ok(!!payload.destination, 'should have a destination block');
            ok(payload.destination!.currency === currency, `currency should be ${currency}`);
            // Measured: Kora takes a numeric STRING here, and "abc" is
            // refused with "must be a number". So the string survives.
            ok(typeof payload.destination!.amount === 'string', 'amount should stay a string');
            ok(payload.reference === `test-${currency}-${kind}`, 'reference should be echoed');

            const expectedType =
                kind === 'bank' ? 'bank_account' : kind === 'mobileMoney' ? 'mobile_money' : 'crypto';
            ok(
                payload.destination!.type === expectedType,
                `type should be ${expectedType}, got ${String(payload.destination!.type)}`,
            );
        });
    }
}

/* ═══════════════════════════════════════════════════════════════════════
   2. The NGN payload has nothing extra in it
   ═══════════════════════════════════════════════════════════════════════ */

console.log('\nthe proven corridor');

check('NGN bank sends exactly { bank, account }', () => {
    // Measured, and the reason the address question was answered no: the
    // NGN sub-schema has no place for a name or an address, and Kora
    // rejects extras as "not allowed" rather than ignoring them. So an
    // extra field here is a 422 on a real transfer, not a harmless one.
    const payload = toDisbursePayload(requestFor('NGN', 'bank')) as {
        destination: { bank_account: Record<string, unknown> };
    };
    const keys = Object.keys(payload.destination.bank_account).sort();
    ok(keys.length === 2, `expected 2 keys, got ${keys.join(',')}`);
    ok(keys[0] === 'account' && keys[1] === 'bank', `expected [account,bank], got ${keys.join(',')}`);
});

check('NGN is the only proven corridor, and it is in supports', () => {
    ok(proven.length === 1, `expected 1 proven corridor, got ${proven.length}`);
    ok(proven[0] === corridor('NGN', 'bank'), `expected NGN:bank, got ${proven[0]}`);
    ok(supports.bank.includes('NGN'), 'a proven corridor must also be supported');
});

check('every proven corridor appears in supports', () => {
    // Guards the inverse drift: a corridor promoted to `proven` after a
    // live payout, in a currency somebody has since removed from `supports`.
    for (const c of proven) {
        const [currency, kind] = c.split(':') as [string, DestinationKind];
        ok(
            supports[kind]?.includes(currency) ?? false,
            `${c} is proven but not in supports.${kind}`,
        );
    }
});

/* ═══════════════════════════════════════════════════════════════════════
   3. An undeclared corridor must NOT quietly build
   ═══════════════════════════════════════════════════════════════════════ */

console.log('\nundeclared corridors');

check('an undeclared pairing is routing\'s job, not the mapper\'s', () => {
    // GHS over crypto is nonsense — Kora refuses it outright with "GHS is
    // not a valid option" — and the mapper builds it anyway.
    //
    // ── That is deliberate, and it took a failing test to see why ─────
    //
    // The first version of this test asserted the mapper refused it. It
    // does not, and the fix is not to make it: the mapper's job is to build
    // the payload Kora wants, and teaching it which currency/kind pairings
    // are allowed would put the capability table in a second place. Two
    // copies of that table is how a corridor gets added to one and not the
    // other.
    //
    // Routing owns the pairing — `supports.crypto` is ['USDT','USDC'], so
    // providerFor('GHS','crypto') throws before the mapper is reached, and
    // routing.test.ts asserts exactly that. This test records the boundary
    // so nobody "fixes" the mapper later.
    const payload = toDisbursePayload(requestFor('GHS', 'crypto')) as {
        destination: { type: string; currency: string };
    };
    ok(payload.destination.type === 'crypto', 'the mapper builds it without judging the pairing');
    ok(
        !koraPayoutProvider.capabilities.supports.crypto.includes('GHS'),
        'and the adapter does not claim it, which is what keeps routing refusing it',
    );
});

check('the retained USD mapping still refuses a partial payload', () => {
    // USD is NOT an offered corridor — Kora's Payout API does not serve it,
    // and `supports.bank` no longer claims it. The mapping stays because it
    // was genuinely measured and another provider may need it.
    //
    // Tested anyway, so the retained branch does not rot: ten required
    // fields, and sending nine would spend a round trip discovering what is
    // already known on a rail where a near-miss is expensive.
    const req = requestFor('USD', 'bank');
    const d = req.destination as { routingNumber?: string };
    delete d.routingNumber;

    let message = '';
    try {
        toDisbursePayload(req);
    } catch (e) {
        message = e instanceof Error ? e.message : String(e);
    }
    ok(/routing/i.test(message), `should name the missing field, got: ${message}`);
});

/* ═══════════════════════════════════════════════════════════════════════
   4. Capability claims that other code depends on
   ═══════════════════════════════════════════════════════════════════════ */

console.log('\ncapability claims');

check('offers EXACTLY the four corridors Kora documents', () => {
    // Pinned, because this list was wrong once in both directions at the
    // same time: it claimed USD bank and GHS bank — the validator accepted
    // those pairings, which is not the same as the API serving them — and
    // it omitted ZAR bank entirely.
    //
    // Kora's Payout API supports: NGN bank, KES mobile money, ZAR bank,
    // GHS mobile money. Anything added here needs a source, and a
    // validator's 422 is not one.
    const sup = koraPayoutProvider.capabilities.supports;
    const offered = [
        ...sup.bank.map((c) => `${c}:bank`),
        ...sup.mobileMoney.map((c) => `${c}:mobileMoney`),
        ...sup.crypto.map((c) => `${c}:crypto`),
    ]
        .sort()
        .join(' ');

    const expected = 'GHS:mobileMoney KES:mobileMoney NGN:bank ZAR:bank';
    ok(offered === expected, `expected "${expected}", got "${offered}"`);
});

check('no crypto corridors are offered — fiat payouts only', () => {
    // A product decision, pinned here so it cannot drift back by someone
    // filling in `crypto` because the mapper supports it. Vyre pays out
    // fiat; Kora's crypto rail is measured and deliberately not offered.
    //
    // If external stablecoin withdrawals become a feature, this assertion
    // is the thing that should fail first and be changed on purpose.
    ok(
        koraPayoutProvider.capabilities.supports.crypto.length === 0,
        `expected no crypto corridors, got [${koraPayoutProvider.capabilities.supports.crypto.join(', ')}]`,
    );
});

check('every offered corridor is a fiat currency', () => {
    // The positive form of the same rule, so a stablecoin appearing under
    // `bank` or `mobileMoney` fails too — USDT in supports.bank would pass
    // the check above and still be wrong.
    const STABLECOINS = ['USDT', 'USDC', 'USDD', 'DAI', 'PYUSD', 'CNGN'];
    const offered = [
        ...koraPayoutProvider.capabilities.supports.bank,
        ...koraPayoutProvider.capabilities.supports.mobileMoney,
        ...koraPayoutProvider.capabilities.supports.crypto,
    ];
    const found = offered.filter((c) => STABLECOINS.includes(c.toUpperCase()));
    ok(found.length === 0, `stablecoins should not be offered, found: ${found.join(', ')}`);
});

check('canConvert is true, and conversion is exposed', () => {
    // Kora DOES offer conversion, and this adapter now exposes it — a live
    // USD->NGN conversion settled on 9 Dec.
    //
    // Two earlier versions of this test were wrong in opposite directions.
    // The first justified `false` with "Kora has no FX", a generalisation
    // from disburse's schema to the whole provider. The second pinned
    // `false` as a fact when it had become a stale value. The two flags
    // exist so neither mistake is silent: one is about the adapter, one
    // about Kora.
    const c = koraPayoutProvider.capabilities;
    ok(c.canConvert === true, 'canConvert should be true now the methods exist');
    ok(c.providerOffersConversion === true, 'Kora does offer conversion');
});

check('canConvert implies all three conversion methods exist', () => {
    // ── The test that should have caught the real bug, and did not ────
    //
    // Its previous form checked for a method called `convert()`. The port
    // has never had one: its methods are quoteConversion, executeConversion
    // and conversionStatus. So it guarded a name that was not the contract,
    // passed happily, and payoutQuote.service shipped calling
    // `provider.quoteConversion!(...)` against an adapter that implemented
    // no such method — a TypeError on the first quote, type-checked clean
    // because of the `!`.
    //
    // Named explicitly rather than derived, so that adding a method to the
    // port does not silently widen what this test accepts.
    const c = koraPayoutProvider.capabilities;
    const p = koraPayoutProvider as unknown as Record<string, unknown>;
    for (const m of ['quoteConversion', 'executeConversion', 'conversionStatus']) {
        ok(
            !c.canConvert || typeof p[m] === 'function',
            `canConvert is claimed but ${m}() is not implemented`,
        );
    }
});

check('verifiesWebhooks is true, and verifyWebhook exists', () => {
    // Flipped once Kora documented the scheme: header x-korapay-signature,
    // HMAC SHA256 over the `data` object with the secret key.
    //
    // The second assertion is the one that matters. The flag's whole job is
    // to let a caller skip a runtime check, so a true flag with no method
    // behind it is worse than a false one — which is exactly how
    // `quoteConversion!` shipped against an adapter that did not implement
    // it. webhook.test.ts covers what the method actually does.
    const c = koraPayoutProvider.capabilities;
    ok(c.verifiesWebhooks === true, 'verifiesWebhooks should be true now the scheme is known');
    ok(
        !c.verifiesWebhooks || typeof koraPayoutProvider.verifyWebhook === 'function',
        'verifiesWebhooks is claimed but verifyWebhook is not implemented',
    );
});

check('resolveAccount and listBanks exist when claimed', () => {
    const c = koraPayoutProvider.capabilities;
    ok(
        !c.canResolveAccount || typeof koraPayoutProvider.resolveAccount === 'function',
        'canResolveAccount is claimed but resolveAccount is not implemented',
    );
    ok(
        !c.hasBankDirectory || typeof koraPayoutProvider.listBanks === 'function',
        'hasBankDirectory is claimed but listBanks is not implemented',
    );
});

console.log(`\n${pass} passed, ${failures.length} failed\n`);
if (failures.length) {
    for (const f of failures) console.log(`  - ${f}`);
    process.exit(1);
}
