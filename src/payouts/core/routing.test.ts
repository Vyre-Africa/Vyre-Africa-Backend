// src/payouts/core/routing.test.ts
//
// Run:  npx ts-node payouts/core/routing.test.ts
//
// No framework and no network. Routing is pure logic over the catalogue,
// the config file, the env overrides and the providers' own declarations —
// so every state is reachable from here.
//
// The assertions that matter are the REFUSALS and, above all, the
// DISTINCTIONS between them. "Payouts unavailable" is true of five
// different situations and useful for none: a customer told "coming soon"
// about a currency that is actually down becomes a support ticket, and an
// engineer told "not available" about a missing table entry reads adapter
// code for an afternoon.

import { PAYOUT_CONFIG, resolveCorridor, countriesFor, type CurrencyPayoutConfig } from '../config/payouts.config';
import type { CurrencyCode } from './currencies';
import { PayoutError } from './errors';
import { corridor, type DestinationKind, type PayoutCapabilities, type PayoutProvider } from './port';
import type { PayoutResult } from './types';
import {
    auditRoutes,
    corridorState,
    getProvider,
    isProven,
    listCorridors,
    liveCurrencies,
    maxPerPayout,
    providerFor,
    registerProvider,
    registeredProviders,
    resetRoutes,
} from './routing';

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

/* ── harness ─────────────────────────────────────────────────────────── */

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
    const a = JSON.stringify(actual);
    const b = JSON.stringify(expected);
    if (a !== b) throw new Error(`${what}: expected ${b}, got ${a}`);
}

function ok(cond: boolean, what: string): void {
    if (!cond) throw new Error(what);
}

/** Asserts a PayoutError, and that its text mentions each needle. */
function throwsWith(fn: () => unknown, code: string, needles: string[]): void {
    let caught: unknown;
    try {
        fn();
    } catch (e) {
        caught = e;
    }

    if (!caught) throw new Error('expected a throw, got none');
    if (!(caught instanceof PayoutError)) {
        throw new Error(`expected PayoutError, got ${caught instanceof Error ? caught.constructor.name : typeof caught}`);
    }
    if (caught.code !== code) throw new Error(`expected code ${code}, got ${caught.code}`);

    // Both halves: the user-facing sentence and the operator detail. A
    // message that names the problem in only one of them is half a message.
    const text = `${caught.message} ${caught.meta.detail ?? ''}`.toLowerCase();
    for (const n of needles) {
        if (!text.includes(n.toLowerCase())) {
            throw new Error(`message should mention "${n}", got: ${text}`);
        }
    }
}

/* ── fakes and fixtures ──────────────────────────────────────────────── */

function caps(over: Partial<PayoutCapabilities> = {}): PayoutCapabilities {
    return {
        supports: { bank: [], mobileMoney: [], crypto: [] },
        proven: [],
        canResolveAccount: false,
        hasBankDirectory: false,
        canConvert: false,
        verifiesWebhooks: false,
        ...over,
    };
}

function fake(name: 'kora' | 'yellowcard', c: PayoutCapabilities): PayoutProvider {
    return {
        name,
        capabilities: c,
        send: async () => ({ reference: 'r', status: 'PROCESSING', fee: null, providerId: null, message: null }) as PayoutResult,
        status: async () => null,
        float: async () => null,
    };
}

/**
 * Mirrors the real adapter: Kora's Payout API serves NGN bank, ZAR bank,
 * KES mobile money and GHS mobile money. Nothing else.
 *
 * Kept in step with the adapter deliberately — a fake that claims corridors
 * the real one does not would let a routing test pass on a corridor that
 * cannot exist, which is how USD bank survived in this file for a while.
 * USD is now the standing example of a currency Kora does NOT serve.
 */
const KORA = fake(
    'kora',
    caps({
        supports: { bank: ['NGN', 'ZAR'], mobileMoney: ['KES', 'GHS'], crypto: [] },
        proven: [corridor('NGN', 'bank')],
        canResolveAccount: true,
        hasBankDirectory: true,
    }),
);

/**
 * Invented, since no Yellow Card adapter exists yet. Shaped to give the
 * tests what they need: KES on BOTH kinds (for the bare-provider-name
 * case) and ZMW as a currency only it serves.
 */
const YELLOWCARD = fake(
    'yellowcard',
    caps({
        supports: { bank: ['NGN', 'KES', 'ZMW', 'UGX'], mobileMoney: ['KES', 'UGX', 'TZS'], crypto: [] },
        proven: [],
        canConvert: true,
    }),
);

/**
 * The config file is a plain object, so a test can swap entries and put
 * them back. Swapping the WHOLE table rather than patching one key, so a
 * test cannot accidentally inherit a production entry it did not mean to
 * exercise.
 */
function withConfig(table: Partial<Record<CurrencyCode, CurrencyPayoutConfig>>, fn: () => void): void {
    const saved = { ...PAYOUT_CONFIG };
    for (const k of Object.keys(PAYOUT_CONFIG) as CurrencyCode[]) delete PAYOUT_CONFIG[k];
    Object.assign(PAYOUT_CONFIG, table);
    try {
        fn();
    } finally {
        for (const k of Object.keys(PAYOUT_CONFIG) as CurrencyCode[]) delete PAYOUT_CONFIG[k];
        Object.assign(PAYOUT_CONFIG, saved);
    }
}

/**
 * Sets the env overrides for one case.
 *
 * ── Does NOT touch the config module, deliberately ───────────────────
 *
 * This used to assign to `config.PAYOUT_DISABLED` and rely on that sticking.
 * It does not in the real app — eleven tests failed there while passing
 * here, and against a frozen config the assignment throws. A test that
 * arranges its state by writing into a module it does not own is testing
 * that module's mutability as much as its own subject.
 *
 * resetRoutes() takes the raw strings instead, which is what these cases
 * are actually about: how they parse and how they resolve.
 */
function withEnv(vars: { disabled?: string; overrides?: string }, fn: () => void): void {
    resetRoutes({ disabled: vars.disabled ?? '', routes: vars.overrides ?? '' });
    try {
        fn();
    } finally {
        resetRoutes();
    }
}

/** The common case: a clean env and a small table. */
function scenario(table: Partial<Record<CurrencyCode, CurrencyPayoutConfig>>, fn: () => void): void {
    withEnv({}, () => withConfig(table, fn));
}

const LIVE_NGN: Partial<Record<CurrencyCode, CurrencyPayoutConfig>> = {
    NGN: { enabled: true, route: { bank: 'kora' } },
};

registerProvider(KORA);

/* ═══════════════════════════════════════════════════════════════════════
   1. Registry
   ═══════════════════════════════════════════════════════════════════════ */

console.log('\nregistry');

check('registers and lists', () => {
    ok(registeredProviders().includes('kora'), 'kora should be registered');
});

check('registering twice does not duplicate', () => {
    registerProvider(KORA);
    eq(registeredProviders().filter((n) => n === 'kora').length, 1, 'kora entries');
});

check('an unregistered provider names what IS registered', () => {
    // The card module's version of this failure said only "No card provider
    // registered for kora", which does not tell you whether the name is
    // wrong or the registration never ran. Naming the registered set
    // answers that in one line.
    throwsWith(() => getProvider('yellowcard'), 'PROVIDER_PATH', ['yellowcard', 'kora', 'registerPayoutProviders']);
});

/* ═══════════════════════════════════════════════════════════════════════
   2. The five states, and that each is DISTINGUISHABLE
   ═══════════════════════════════════════════════════════════════════════ */

console.log('\nthe five states');

check('LIVE: catalogued, enabled, routed, declared', () => {
    scenario(LIVE_NGN, () => {
        eq(corridorState('NGN', 'bank'), 'LIVE', 'state');
        eq(providerFor('NGN', 'bank').name, 'kora', 'provider');
    });
});

check('UNKNOWN: not in the catalogue at all', () => {
    scenario(LIVE_NGN, () => {
        eq(corridorState('XYZ', 'bank'), 'UNKNOWN', 'state');
        throwsWith(() => providerFor('XYZ', 'bank'), 'INVALID_DESTINATION', ['XYZ', 'currencies.ts']);
    });
});

check('NOT_ENABLED reads as "not available yet"', () => {
    scenario({ GHS: { enabled: false, route: { bank: 'kora' } } }, () => {
        eq(corridorState('GHS', 'bank'), 'NOT_ENABLED', 'state');
        throwsWith(() => providerFor('GHS', 'bank'), 'INVALID_DESTINATION', [
            'not available yet',
            'enabled: false',
        ]);
    });
});

check('DISABLED reads as "temporarily unavailable", NOT "coming soon"', () => {
    // The distinction this whole state machine exists for.
    //
    // A currency killed by env was live an hour ago. Telling that customer
    // "coming soon" is a support ticket manufactured out of a wrong
    // message, and telling an on-call engineer "not available yet" about an
    // incident switch sends them to the config file instead of to the
    // override they themselves set.
    withEnv({ disabled: 'NGN' }, () =>
        withConfig(LIVE_NGN, () => {
            eq(corridorState('NGN', 'bank'), 'DISABLED', 'state');
            throwsWith(() => providerFor('NGN', 'bank'), 'INVALID_DESTINATION', [
                'temporarily unavailable',
                'PAYOUT_DISABLED',
            ]);
        }),
    );
});

check('UNROUTED: enabled, but no route for that kind', () => {
    scenario(LIVE_NGN, () => {
        eq(corridorState('NGN', 'mobileMoney'), 'UNROUTED', 'state');
        throwsWith(() => providerFor('NGN', 'mobileMoney'), 'INVALID_DESTINATION', [
            'mobile money',
            'routes NGN to: [bank]',
        ]);
    });
});

check('UNCAPABLE: routed to a provider that does not declare it', () => {
    // USD is the right example now. Kora's validator has a complete USD
    // bank schema, so this corridor looks real from the outside and is not
    // in Kora's Payout API at all — it would pass every local check and
    // fail at the API. The capability list is the thing standing in front
    // of that.
    scenario({ USD: { enabled: true, route: { bank: 'kora' } } }, () => {
        eq(corridorState('USD', 'bank'), 'UNCAPABLE', 'state');
        throwsWith(() => providerFor('USD', 'bank'), 'INVALID_DESTINATION', ['kora', 'nothing']);
    });
});

check('UNCAPABLE: routed to a provider that is not registered', () => {
    scenario({ KES: { enabled: true, route: { mobileMoney: 'yellowcard' } } }, () => {
        eq(corridorState('KES', 'mobileMoney'), 'UNCAPABLE', 'state');
        throwsWith(() => providerFor('KES', 'mobileMoney'), 'PROVIDER_PATH', ['yellowcard']);
    });
});

check('a currency absent from the table is NOT_ENABLED, not UNKNOWN', () => {
    // Catalogued but undecided. Different from a currency nobody has heard
    // of, and the detail says which so a missing entry is a one-line fix.
    scenario(LIVE_NGN, () => {
        eq(corridorState('UGX', 'mobileMoney'), 'NOT_ENABLED', 'state');
        throwsWith(() => providerFor('UGX', 'mobileMoney'), 'INVALID_DESTINATION', ['no entry in payouts.config']);
    });
});

/* ═══════════════════════════════════════════════════════════════════════
   3. No fallback, ever
   ═══════════════════════════════════════════════════════════════════════ */

console.log('\nno fallback');

check('a single registered provider is NOT a default', () => {
    // The most important assertion in this file.
    //
    // Kora is the only registered provider, so "fall back to the only one"
    // would look harmless here and be a trap: the first time a new currency
    // appeared, money would move through a provider nobody chose for it,
    // and nobody would find out until reconciliation.
    scenario({ GHS: { enabled: true, route: {} } }, () => {
        eq(corridorState('GHS', 'bank'), 'UNROUTED', 'state');
        throwsWith(() => providerFor('GHS', 'bank'), 'INVALID_DESTINATION', ['nothing']);
    });
});

check('a kind omitted from a route object is a refusal', () => {
    // Omission is not delegation. A half-filled object must not leak the
    // missing kind to whoever happens to serve the currency.
    scenario({ GHS: { enabled: true, route: { mobileMoney: 'kora' } } }, () => {
        eq(corridorState('GHS', 'mobileMoney'), 'LIVE', 'mobileMoney');
        eq(corridorState('GHS', 'bank'), 'UNROUTED', 'bank');
    });
});

check('a bare provider name covers every kind it declares', () => {
    registerProvider(YELLOWCARD);
    scenario({ KES: { enabled: true, route: 'yellowcard' } }, () => {
        eq(corridorState('KES', 'bank'), 'LIVE', 'bank');
        eq(corridorState('KES', 'mobileMoney'), 'LIVE', 'mobileMoney');
        // Still bounded by capability: neither provider declares crypto.
        eq(corridorState('KES', 'crypto'), 'UNCAPABLE', 'crypto');
    });
});

check('a bare name does NOT invent kinds the provider lacks', () => {
    // Kora serves GHS to a mobile wallet and not to a bank account. A bare
    // 'kora' must therefore light up one and refuse the other — this is the
    // case that caught the retracted GHS bank corridor.
    scenario({ GHS: { enabled: true, route: 'kora' } }, () => {
        eq(corridorState('GHS', 'mobileMoney'), 'LIVE', 'mobileMoney');
        eq(corridorState('GHS', 'bank'), 'UNCAPABLE', 'bank');
    });
});

/* ═══════════════════════════════════════════════════════════════════════
   4. Per-kind assignment across providers
   ═══════════════════════════════════════════════════════════════════════ */

console.log('\nsplitting corridors across providers');

check('one currency, two providers, one kind each', () => {
    // The case a currency-level route could not express: Kora on the bank
    // rail, Yellow Card on mobile money, same currency. Forcing one
    // provider per currency would mean picking the weaker rail for one of
    // them.
    registerProvider(YELLOWCARD);
    scenario({ KES: { enabled: true, route: { bank: 'yellowcard', mobileMoney: 'kora' } } }, () => {
        eq(providerFor('KES', 'bank').name, 'yellowcard', 'bank');
        eq(providerFor('KES', 'mobileMoney').name, 'kora', 'mobileMoney');
    });
});

check('moving a corridor is a config change only', () => {
    scenario({ KES: { enabled: true, route: { mobileMoney: 'kora' } } }, () =>
        eq(providerFor('KES', 'mobileMoney').name, 'kora', 'before'),
    );
    scenario({ KES: { enabled: true, route: { mobileMoney: 'yellowcard' } } }, () =>
        eq(providerFor('KES', 'mobileMoney').name, 'yellowcard', 'after'),
    );
});

check('a currency only the other provider serves', () => {
    scenario({ ZMW: { enabled: true, route: { bank: 'kora' } } }, () =>
        throwsWith(() => providerFor('ZMW', 'bank'), 'INVALID_DESTINATION', ['kora']),
    );
    scenario({ ZMW: { enabled: true, route: { bank: 'yellowcard' } } }, () =>
        eq(providerFor('ZMW', 'bank').name, 'yellowcard', 'provider'),
    );
});

/* ═══════════════════════════════════════════════════════════════════════
   5. PAYOUT_DISABLED — the kill switch
   ═══════════════════════════════════════════════════════════════════════ */

console.log('\nPAYOUT_DISABLED');

check('turns a currency off regardless of the table', () => {
    withEnv({ disabled: 'NGN' }, () =>
        withConfig(LIVE_NGN, () => eq(corridorState('NGN', 'bank'), 'DISABLED', 'state')),
    );
});

check('disables every kind of that currency at once', () => {
    // An incident is with a currency's provider, not with one rail of it.
    withEnv({ disabled: 'GHS' }, () =>
        withConfig({ GHS: { enabled: true, route: 'kora' } }, () => {
            eq(corridorState('GHS', 'bank'), 'DISABLED', 'bank');
            eq(corridorState('GHS', 'mobileMoney'), 'DISABLED', 'mobileMoney');
        }),
    );
});

check('CANNOT enable anything', () => {
    // One direction only, on purpose. A currency enableable by env is a
    // currency enableable by accident — including one with no float behind
    // it, where the payout fails after the user was told it would work.
    withEnv({ disabled: '' }, () =>
        withConfig({ GHS: { enabled: false, route: 'kora' } }, () =>
            eq(corridorState('GHS', 'bank'), 'NOT_ENABLED', 'state'),
        ),
    );
});

check('tolerates whitespace and lower case', () => {
    withEnv({ disabled: ' ngn , ghs ' }, () =>
        withConfig({ NGN: { enabled: true, route: 'kora' }, GHS: { enabled: true, route: 'kora' } }, () => {
            eq(corridorState('NGN', 'bank'), 'DISABLED', 'NGN');
            eq(corridorState('GHS', 'bank'), 'DISABLED', 'GHS');
        }),
    );
});

check('an unknown code in PAYOUT_DISABLED is REPORTED, not ignored', () => {
    // The worst direction for this mistake to fail in: somebody believes a
    // currency is switched off and it is still live. Silence would be an
    // incident that nobody knows is still running.
    withEnv({ disabled: 'NGM' }, () =>
        withConfig(LIVE_NGN, () => {
            const problems = auditRoutes();
            ok(
                problems.some((p) => p.includes('NGM') && p.includes('NOT disabled')),
                `should report NGM loudly, got: ${problems.join(' | ')}`,
            );
            // And NGN — the thing they probably meant — is untouched.
            eq(corridorState('NGN', 'bank'), 'LIVE', 'NGN should still be live');
        }),
    );
});

/* ═══════════════════════════════════════════════════════════════════════
   6. PAYOUT_ROUTE_OVERRIDES
   ═══════════════════════════════════════════════════════════════════════ */

console.log('\nPAYOUT_ROUTE_OVERRIDES');

check('re-points a whole currency', () => {
    withEnv({ overrides: 'KES=yellowcard' }, () =>
        withConfig({ KES: { enabled: true, route: { mobileMoney: 'kora' } } }, () =>
            eq(providerFor('KES', 'mobileMoney').name, 'yellowcard', 'provider'),
        ),
    );
});

check('re-points one kind', () => {
    withEnv({ overrides: 'KES:mobileMoney=yellowcard' }, () =>
        withConfig({ KES: { enabled: true, route: { bank: 'yellowcard', mobileMoney: 'kora' } } }, () => {
            eq(providerFor('KES', 'mobileMoney').name, 'yellowcard', 'overridden');
            eq(providerFor('KES', 'bank').name, 'yellowcard', 'untouched');
        }),
    );
});

check('a per-kind override beats a per-currency one', () => {
    // The fixture matters here: kora declares KES mobile money and NOT KES
    // bank, yellowcard declares both. An earlier version of this test
    // routed KES bank to kora and failed — correctly, on the capability
    // check — which was the fixture being wrong, not the precedence.
    withEnv({ overrides: 'KES=yellowcard,KES:mobileMoney=kora' }, () =>
        withConfig({ KES: { enabled: true, route: { bank: 'kora', mobileMoney: 'yellowcard' } } }, () => {
            eq(providerFor('KES', 'mobileMoney').name, 'kora', 'per-kind wins over per-currency');
            eq(providerFor('KES', 'bank').name, 'yellowcard', 'per-currency wins over the table');
        }),
    );
});

check('an override is still bounded by capability', () => {
    // It can move a corridor; it cannot invent one. Otherwise an env typo
    // at 2am sends money to a provider that does not serve the currency.
    withEnv({ overrides: 'NGN=yellowcard' }, () =>
        withConfig(LIVE_NGN, () => eq(providerFor('NGN', 'bank').name, 'yellowcard', 'declared, so allowed')),
    );
    withEnv({ overrides: 'GHS=yellowcard' }, () =>
        withConfig({ GHS: { enabled: true, route: 'kora' } }, () => {
            // yellowcard declares no GHS at all.
            eq(corridorState('GHS', 'bank'), 'UNCAPABLE', 'state');
            throwsWith(() => providerFor('GHS', 'bank'), 'INVALID_DESTINATION', ['yellowcard']);
        }),
    );
});

check('an override CANNOT enable a disabled currency', () => {
    withEnv({ overrides: 'GHS=kora' }, () =>
        withConfig({ GHS: { enabled: false, route: 'kora' } }, () =>
            eq(corridorState('GHS', 'bank'), 'NOT_ENABLED', 'state'),
        ),
    );
});

check('malformed and unknown entries are reported and dropped', () => {
    withEnv({ overrides: 'garbage,NGN,ZZZ=kora,NGN:teleport=kora,NGN=kora' }, () =>
        withConfig(LIVE_NGN, () => {
            // The one good entry still applies...
            eq(providerFor('NGN', 'bank').name, 'kora', 'good entry survives');
            // ...and every bad one is named at boot.
            const problems = auditRoutes();
            ok(problems.some((p) => p.includes('garbage')), 'should report "garbage"');
            ok(problems.some((p) => p.includes('ZZZ')), 'should report ZZZ');
            ok(problems.some((p) => p.includes('teleport')), 'should report the bad kind');
        }),
    );
});

/* ═══════════════════════════════════════════════════════════════════════
   7. proven, and ceilings
   ═══════════════════════════════════════════════════════════════════════ */

console.log('\nproven and ceilings');

check('the one corridor that has carried money', () => {
    scenario(LIVE_NGN, () => ok(isProven('NGN', 'bank'), 'NGN:bank should be proven'));
});

check('a validated-but-untested corridor is not proven', () => {
    // GHS mobile money has a confirmed schema and has never moved money.
    // Treating those as the same thing is how the first Ghanaian payout
    // becomes a discovery.
    scenario({ GHS: { enabled: true, route: 'kora' } }, () =>
        ok(!isProven('GHS', 'mobileMoney'), 'GHS:mobileMoney should not be proven'),
    );
});

check('proven is per kind, not per currency', () => {
    scenario({ NGN: { enabled: true, route: 'kora' } }, () => {
        ok(isProven('NGN', 'bank'), 'bank');
        ok(!isProven('NGN', 'mobileMoney'), 'mobileMoney');
    });
});

check('maxPerPayout is read from the table', () => {
    scenario({ GHS: { enabled: true, route: 'kora', maxPerPayout: '500' } }, () => {
        eq(maxPerPayout('GHS'), '500', 'GHS ceiling');
        eq(maxPerPayout('NGN'), null, 'NGN has none');
        eq(maxPerPayout('XYZ'), null, 'unknown currency');
    });
});

/* ═══════════════════════════════════════════════════════════════════════
   8. Listing — what the app shows
   ═══════════════════════════════════════════════════════════════════════ */

console.log('\nlistCorridors');

check('carries the state, not just the live ones', () => {
    // A currency list that shows only what works cannot show "coming
    // soon", and coming-soon is the honest answer for most of the
    // catalogue right now — better than a currency vanishing with no
    // explanation.
    scenario(
        {
            NGN: { enabled: true, route: { bank: 'kora' } },
            GHS: { enabled: false, route: { mobileMoney: 'kora' } },
        },
        () => {
            // Default scope is 'configured': only currencies somebody has
            // decided about. An earlier version listed the whole catalogue
            // against every kind — 55 rows, 54 of them noise like "Botswana
            // Pula to a crypto address" — which a test caught and reading
            // the function did not.
            const got = listCorridors()
                .map((c) => `${c.currency}:${c.kind}=${c.state}`)
                .sort();
            eq(got, ['GHS:mobileMoney=NOT_ENABLED', 'NGN:bank=LIVE'], 'corridors');
        },
    );
});

check('onlyLive filters to what actually works', () => {
    scenario(
        {
            NGN: { enabled: true, route: { bank: 'kora' } },
            GHS: { enabled: false, route: { mobileMoney: 'kora' } },
        },
        () => {
            const live = listCorridors({ scope: 'live' });
            eq(live.length, 1, 'count');
            eq(live[0]!.currency, 'NGN', 'currency');
            ok(live[0]!.proven, 'NGN:bank is proven');
        },
    );
});

check('carries display fields the app needs', () => {
    scenario(LIVE_NGN, () => {
        const c = listCorridors()[0]!;
        eq(c.name, 'Nigerian Naira', 'name');
        eq(c.symbol, '₦', 'symbol');
        eq(c.region, 'west-africa', 'region');
        eq(c.provider, 'kora', 'provider');
    });
});

check('unrouted kinds are omitted from listings but not from the audit', () => {
    // Every currency has kinds it was never meant to serve; emitting them
    // all would bury the real entries. A genuinely missing route still
    // surfaces loudly in auditRoutes().
    scenario(LIVE_NGN, () => {
        eq(listCorridors().length, 1, 'only the bank corridor is listed');
        eq(corridorState('NGN', 'mobileMoney'), 'UNROUTED', 'but the state is still knowable');
    });
});

check('scope "all" adds the coming-soon catalogue', () => {
    scenario(LIVE_NGN, () => {
        const all = listCorridors({ scope: 'all' });
        const keys = all.map((c) => `${c.currency}:${c.kind}`);

        ok(keys.includes('NGN:bank'), 'the live corridor is there');
        // Catalogued, unconfigured: offered from the catalogue's `rails`.
        ok(keys.includes('ZAR:bank'), 'ZAR bank should be coming soon');
        ok(keys.includes('KES:mobileMoney'), 'KES mobile money should be coming soon');

        // And NOT offered on a rail the currency does not use. This is the
        // assertion that keeps the picker honest.
        ok(!keys.includes('ZAR:crypto'), 'ZAR has no crypto rail');
        ok(!keys.includes('ZAR:mobileMoney'), 'ZAR has no mobile money rail');
        ok(!keys.includes('NGN:mobileMoney'), 'NGN has no mobile money rail');

        for (const c of all) {
            if (c.currency !== 'NGN') eq(c.state, 'NOT_ENABLED', `${c.currency}:${c.kind} state`);
        }
    });
});

check('liveCurrencies dedupes across kinds', () => {
    scenario({ GHS: { enabled: true, route: 'kora' } }, () => eq(liveCurrencies(), ['GHS'], 'currencies'));
});

/* ═══════════════════════════════════════════════════════════════════════
   9. The boot-time audit
   ═══════════════════════════════════════════════════════════════════════ */

console.log('\nauditRoutes');

check('a good table audits clean', () => {
    scenario(LIVE_NGN, () => eq(auditRoutes(), [], 'problems'));
});

check('catches a route to an unregistered provider', () => {
    scenario({ NGN: { enabled: true, route: { bank: 'nuvion' as 'kora' } } }, () => {
        const problems = auditRoutes();
        ok(
            problems.some((p) => p.includes('nuvion') && p.includes('not registered')),
            `should name nuvion: ${problems.join(' | ')}`,
        );
    });
});

check('catches a route to a provider that does not declare the corridor', () => {
    scenario({ USD: { enabled: true, route: { bank: 'kora' } } }, () => {
        const problems = auditRoutes();
        ok(
            problems.some((p) => p.includes('USD') && p.includes('kora')),
            `should name USD and kora: ${problems.join(' | ')}`,
        );
    });
});

check('catches ENABLED with nothing live — the silent killer', () => {
    // The worst state to be in without knowing: the app offers the
    // currency and every single payout in it fails.
    scenario({ USD: { enabled: true, route: { bank: 'kora' } } }, () => {
        const problems = auditRoutes();
        ok(
            problems.some((p) => p.includes('USD') && p.includes('ENABLED') && p.includes('no live corridor')),
            `should flag USD as enabled-but-dead: ${problems.join(' | ')}`,
        );
    });
});

check('flags an enabled, unproven corridor with no ceiling', () => {
    // Not an error — it is how every corridor starts — but it should be a
    // deliberate state rather than a surprise, and a ceiling makes the
    // first live payout cheap. The ₦100 first payout was capped at ₦2,000
    // in the script for exactly this reason.
    scenario({ GHS: { enabled: true, route: { mobileMoney: 'kora' } } }, () => {
        const problems = auditRoutes();
        ok(
            problems.some((p) => p.includes('GHS') && p.includes('maxPerPayout')),
            `should flag the missing ceiling: ${problems.join(' | ')}`,
        );
    });
});

check('a ceiling silences that one', () => {
    scenario({ GHS: { enabled: true, route: { mobileMoney: 'kora' }, maxPerPayout: '500' } }, () =>
        eq(auditRoutes(), [], 'problems'),
    );
});

check('a disabled currency is not audited for ceilings', () => {
    // Nothing can go out, so there is nothing to warn about. Warning here
    // would train people to ignore the audit, which is how a real problem
    // gets missed.
    scenario({ GHS: { enabled: false, route: { mobileMoney: 'kora' } } }, () => eq(auditRoutes(), [], 'problems'));
});

check('a currency killed by env is not reported as broken', () => {
    // Found by booting the real config with PAYOUT_DISABLED=NGN: the audit
    // announced "NGN is ENABLED but has no live corridor — every payout in
    // it will fail", during exactly the incident the kill switch exists
    // for. An audit that cries wolf when used correctly is an audit people
    // learn to skip, and then a real problem goes unread.
    withEnv({ disabled: 'NGN' }, () =>
        withConfig(LIVE_NGN, () => {
            const problems = auditRoutes();
            ok(
                !problems.some((p) => p.includes('NGN')),
                `a deliberately disabled currency should raise nothing, got: ${problems.join(' | ')}`,
            );
        }),
    );
});

check('but a real misconfiguration IS still reported while disabled', () => {
    // The other half, and the reason the skip sits where it does rather
    // than at the top of the loop: a route to an unregistered provider is
    // worth knowing about BEFORE the currency is switched back on, not
    // after.
    withEnv({ disabled: 'NGN' }, () =>
        withConfig({ NGN: { enabled: true, route: { bank: 'nuvion' as 'kora' } } }, () => {
            const problems = auditRoutes();
            ok(
                problems.some((p) => p.includes('nuvion') && p.includes('not registered')),
                `should still name the bad route, got: ${problems.join(' | ')}`,
            );
            ok(
                !problems.some((p) => p.includes('ENABLED but has no live corridor')),
                'but not the enabled-but-dead warning',
            );
        }),
    );
});

check('reports every problem, not just the first', () => {
    scenario(
        {
            USD: { enabled: true, route: { bank: 'kora' } },
            EGP: { enabled: true, route: { bank: 'kora' } },
        },
        () => ok(auditRoutes().length >= 4, `expected several problems, got ${auditRoutes().length}`),
    );
});

/* ── report ──────────────────────────────────────────────────────────── */

console.log(`\n${pass} passed, ${failures.length} failed\n`);
/* ═══════════════════════════════════════════════════════════════════════
   A currency is not a corridor
   ═══════════════════════════════════════════════════════════════════════ */
//
// XOF is legal tender in five countries and XAF in three. Measured at
// Yellow Card on 2026-12-30, Côte d'Ivoire's mobile-money collection was
// down while Senegal's was up — same currency, same minute. A payout that
// resolves the wrong one does not fail; it reaches a rail in the wrong
// country.

check('a single-country currency ignores any country', () => {
    const a = resolveCorridor('NGN');
    const b = resolveCorridor('NGN', 'GH');
    eq(a.entry?.enabled, b.entry?.enabled, 'NGN resolves the same either way');
    eq(a.reason, undefined, 'and needs no country');
});

check('a multi-country currency REFUSES without a country', () => {
    const { entry, reason } = resolveCorridor('XOF');
    eq(entry, null, 'no entry');
    eq(typeof reason, 'string', 'with a reason');
    // The reason must NAME the countries, or the caller cannot fix it.
    eq(reason!.includes('SN') && reason!.includes('CI'), true, 'naming the options');
});

check('and refuses a country it does not have', () => {
    const { entry, reason } = resolveCorridor('XOF', 'GH');
    eq(entry, null, 'Ghana is not a XOF country here');
    eq(reason!.includes('GH'), true, 'says which was asked for');
});

check('a known country resolves', () => {
    const { entry, reason } = resolveCorridor('XOF', 'SN');
    eq(reason, undefined, 'no refusal');
    eq(entry !== null, true, 'resolves');
});

check('country is case- and space-insensitive', () => {
    eq(resolveCorridor('XOF', ' sn ').entry !== null, true, 'lowercase, padded');
});

check('a country inherits route and cap where it is silent', () => {
    const sn = resolveCorridor('XOF', 'SN').entry!;
    eq(sn.maxPerPayout, '500', 'cap inherited from the currency');
    // SN states no route of its own, so it takes the currency's — which
    // covers both kinds.
    eq(typeof sn.route, 'object', 'route inherited');
});

check('and overrides where it speaks', () => {
    const bf = resolveCorridor('XOF', 'BF').entry!;
    // Burkina Faso answered on mobile money only, so its route says so and
    // must NOT inherit the currency's wider one.
    eq(JSON.stringify(bf.route), JSON.stringify({ mobileMoney: 'yellowcard' }), 'momo only');
});

check('enabled is NEVER inherited', () => {
    // The currency being on must not turn a country on: adding a country
    // to a live currency would otherwise enable it by accident.
    const entry = resolveCorridor('XOF', 'SN').entry!;
    eq(entry.enabled, false, 'country decides its own enabled');
});

check('countriesFor lists them, and is empty for single-country', () => {
    eq(countriesFor('XOF'), ['BF', 'BJ', 'CI', 'SN', 'TG'], 'XOF spans five');
    eq(countriesFor('XAF'), ['CG', 'CM', 'GA'], 'XAF spans three');
    eq(countriesFor('NGN'), [], 'NGN is one country');
});

check('corridorState reports a missing country as NOT_ENABLED', () => {
    // Not UNKNOWN: the currency IS known, the request just has not said
    // where the money is going.
    eq(corridorState('XOF', 'mobileMoney'), 'NOT_ENABLED', 'no country');
    eq(corridorState('XOF', 'mobileMoney', 'SN'), 'NOT_ENABLED', 'and still off once named');
});

check('providerFor explains WHICH problem it hit', () => {
    let detail = '';
    try {
        providerFor('XOF', 'mobileMoney');
    } catch (err: any) {
        detail = String(err?.meta?.detail ?? '');
    }
    // "named no country" must not read as "unsupported currency" — they
    // are different bugs with different fixes.
    eq(detail.includes('several countries'), true, 'names the real cause');
});

if (failures.length) {
    for (const f of failures) console.log(`  - ${f}`);
    process.exit(1);
}
