// src/payouts/core/routing.ts
//
// Which provider pays out which currency, and whether it is live at all.
//
// ── The six states a corridor can be in ─────────────────────────────
//
// They are genuinely different and each wants a different message, because
// each sends a different person to a different place:
//
//   UNKNOWN      not in the catalogue          → the user mistyped, or we
//                                                never heard of it
//   DISABLED     off by env override           → an incident; temporary
//   NOT_ENABLED  catalogued, enabled: false    → coming soon; product
//   UNROUTED     enabled, no route for kind    → ops: finish the config
//   UNCAPABLE    routed to a provider that
//                does not claim it             → ops: wrong provider
//   LIVE         → the provider
//
// Collapsing these into "payouts unavailable" is how somebody spends an
// afternoon reading adapter code over a missing table entry, and how a
// customer is told "coming soon" about a currency that is actually down.

import config from '../../config/env.config';
import { PAYOUT_CONFIG, resolveCorridor, type Route } from '../config/payouts.config';
import { CURRENCIES, isCurrencyCode, type CurrencyCode, type DestinationKind } from './currencies';
import { PayoutError } from './errors';
import clog from './log';
import { corridor, type PayoutProvider, type ProviderName } from './port';

/* ═══════════════════════════════════════════════════════════════════════
   Registry
   ═══════════════════════════════════════════════════════════════════════ */

const providers = new Map<ProviderName, PayoutProvider>();

/**
 * Every destination kind, in one place.
 *
 * Keyed on the union rather than written as an array, because a MISSING
 * entry has to be a compile error and not just a wrong one. An array with
 * `satisfies readonly DestinationKind[]` would catch a typo and happily
 * accept a list of two — leaving the third kind invisible to the picker and
 * to the boot-time audit, which is the failure worth preventing.
 */
const KIND_SET: Record<DestinationKind, true> = { bank: true, mobileMoney: true, crypto: true };
export const ALL_KINDS = Object.keys(KIND_SET) as DestinationKind[];

export function registerProvider(provider: PayoutProvider): void {
    providers.set(provider.name, provider);
}

export function registeredProviders(): ProviderName[] {
    return [...providers.keys()];
}

export function getProvider(name: ProviderName): PayoutProvider {
    const p = providers.get(name);
    if (!p) {
        /**
         * A configured provider that was never registered.
         *
         * The card module hit exactly this: `registerCardProviders()` was a
         * function nobody called, and the failure read "No card provider
         * registered for kora" at the first request rather than at boot.
         * Naming what IS registered turns that from a mystery into a
         * one-line fix.
         */
        throw new PayoutError(
            'PROVIDER_PATH',
            `No payout provider registered under "${name}". ` +
                `Registered: ${registeredProviders().join(', ') || 'none'}. ` +
                'Check that registerPayoutProviders() runs at startup.',
        );
    }
    return p;
}

/* ═══════════════════════════════════════════════════════════════════════
   Env overrides
   ═══════════════════════════════════════════════════════════════════════ */

interface Overrides {
    disabled: Set<string>;
    routes: Map<string, ProviderName>; // "KES" or "KES:mobileMoney"
    /** Everything that could not be parsed, for the boot-time audit. */
    problems: string[];
}

let overrides: Overrides | null = null;

/**
 * PAYOUT_DISABLED="KES,GHS"
 *
 * One direction only. It can turn a currency OFF and never on: enabling
 * needs the checklist in payouts.config.ts, and a currency that can be
 * enabled by an env var is a currency that can be enabled by accident —
 * including in a currency with no float behind it, where the payout fails
 * after the user has been told it would work.
 */
function parseDisabled(raw: string): { disabled: Set<string>; problems: string[] } {
    const disabled = new Set<string>();
    const problems: string[] = [];

    for (const entry of raw.split(',')) {
        const code = entry.trim().toUpperCase();
        if (!code) continue;

        if (!isCurrencyCode(code)) {
            /**
             * Reported rather than ignored. A typo here means a currency
             * somebody believed was switched off is still live, which is the
             * worst direction for this particular mistake to fail in.
             */
            problems.push(`PAYOUT_DISABLED lists "${code}", which is not a known currency — it is NOT disabled.`);
            continue;
        }
        disabled.add(code);
    }

    return { disabled, problems };
}

/**
 * PAYOUT_ROUTE_OVERRIDES="KES:mobileMoney=yellowcard,GHS=yellowcard"
 *
 * A malformed entry is dropped rather than thrown, so one typo cannot take
 * down payouts for every other currency — and a dropped entry surfaces at
 * boot through the audit instead of silently doing nothing.
 */
function parseRouteOverrides(raw: string): { routes: Map<string, ProviderName>; problems: string[] } {
    const routes = new Map<string, ProviderName>();
    const problems: string[] = [];

    for (const entry of raw.split(',')) {
        const text = entry.trim();
        if (!text) continue;

        const [left, right] = text.split('=').map((s) => s?.trim());
        if (!left || !right) {
            problems.push(`PAYOUT_ROUTE_OVERRIDES entry "${text}" is malformed and was ignored.`);
            continue;
        }

        const [rawCurrency, rawKind] = left.split(':').map((s) => s?.trim());
        const code = (rawCurrency ?? '').toUpperCase();

        if (!isCurrencyCode(code)) {
            problems.push(`PAYOUT_ROUTE_OVERRIDES names "${code}", which is not a known currency — ignored.`);
            continue;
        }

        if (rawKind && !ALL_KINDS.includes(rawKind as DestinationKind)) {
            problems.push(
                `PAYOUT_ROUTE_OVERRIDES names kind "${rawKind}" for ${code}; ` +
                    `expected one of ${ALL_KINDS.join(', ')} — ignored.`,
            );
            continue;
        }

        routes.set(rawKind ? `${code}:${rawKind}` : code, right.toLowerCase() as ProviderName);
    }

    return { routes, problems };
}

function env(): Overrides {
    if (!overrides) {
        const d = parseDisabled((config.payout.PAYOUT_DISABLED || '').trim());
        const r = parseRouteOverrides((config.payout.PAYOUT_ROUTE_OVERRIDES || '').trim());
        overrides = {
            disabled: d.disabled,
            routes: r.routes,
            problems: [...d.problems, ...r.problems],
        };
    }
    return overrides;
}

/**
 * Drops the cached overrides so the next call re-reads config.
 *
 * With `raw`, uses those strings INSTEAD of config — the seam a test needs.
 *
 * ── Why the argument exists ──────────────────────────────────────────
 *
 * routing.test.ts used to set up each case by assigning to the exported
 * `config` object. That works only if config happens to be a mutable plain
 * object, and in the real app it is not: eleven tests failed there while
 * passing in a harness, and under a frozen config the assignment throws
 * outright. Every failure was a test that needed an override SET; every one
 * that needed it unset passed, which is the signature of a setup that never
 * took effect rather than of broken routing.
 *
 * A test reaching into a module it does not own to arrange its state is the
 * fragile part. This takes the strings directly, so the test exercises the
 * parsing and resolution it is actually about and depends on nothing about
 * how config is built.
 */
export function resetRoutes(raw?: { disabled?: string; routes?: string }): void {
    if (!raw) {
        overrides = null;
        return;
    }

    const d = parseDisabled((raw.disabled ?? '').trim());
    const r = parseRouteOverrides((raw.routes ?? '').trim());
    overrides = {
        disabled: d.disabled,
        routes: r.routes,
        problems: [...d.problems, ...r.problems],
    };
}

/* ═══════════════════════════════════════════════════════════════════════
   Resolution
   ═══════════════════════════════════════════════════════════════════════ */

export type CorridorState = 'LIVE' | 'DISABLED' | 'NOT_ENABLED' | 'UNROUTED' | 'UNCAPABLE' | 'UNKNOWN';

/** Who the config says serves this currency and kind, override first. */
/**
 * Which provider owns this corridor, by name, without throwing.
 *
 * providerFor() needs the provider to be REGISTERED and throws when the
 * corridor is unroutable. Some callers only need to know whose corridor it
 * is — above all, whether it is Nuvion's — and must not blow up or import a
 * provider to find out. This answers from configuration alone.
 *
 * Null means nothing is configured, which callers should treat as "no
 * opinion" rather than as any particular provider.
 */
export function assignedProviderName(
    currency: string,
    kind: DestinationKind,
    country?: string,
): ProviderName | null {
    const code = currency.toUpperCase();
    return isCurrencyCode(code) ? assignedProvider(code, kind, country) : null;
}

function assignedProvider(
    code: CurrencyCode,
    kind: DestinationKind,
    country?: string,
): ProviderName | null {
    const o = env().routes;

    // Most specific wins: an override for one kind beats one for the whole
    // currency, which beats the table.
    const perKind = o.get(`${code}:${kind}`);
    if (perKind) return perKind;

    const perCurrency = o.get(code);
    if (perCurrency) return perCurrency;

    /**
     * `resolveCorridor`, not a bare index, so a currency spanning several
     * countries cannot be routed without one. An override above still
     * wins — it is an operator naming a provider explicitly, and that
     * remains more specific than the table.
     */
    const { entry } = resolveCorridor(code, country);
    if (!entry) return null;

    return routeFor(entry.route, kind);
}

function routeFor(route: Route, kind: DestinationKind): ProviderName | null {
    if (typeof route === 'string') return route;
    // A kind absent from the object is NOT served. Omission is a refusal.
    return route[kind] ?? null;
}

/**
 * What state a corridor is in, without throwing.
 *
 * Used by the catalogue endpoint and by the boot audit.
 *
 * `providerFor` walks the same checks in the same order, so the two always
 * agree on WHETHER a corridor is usable. They can differ on the reason: an
 * unregistered provider reads UNCAPABLE here and throws PROVIDER_PATH
 * there, because a listing wants a bucket while a caller wants the specific
 * mistake. Harmless, but worth knowing before trusting one to explain the
 * other.
 */
export function corridorState(
    currency: string,
    kind: DestinationKind,
    country?: string,
): CorridorState {
    const code = currency.toUpperCase();
    if (!isCurrencyCode(code)) return 'UNKNOWN';
    if (env().disabled.has(code)) return 'DISABLED';

    // A multi-country currency with no country reads as NOT_ENABLED rather
    // than UNKNOWN: the currency is known, this request just has not said
    // where it is going.
    const { entry } = resolveCorridor(code, country);
    if (!entry?.enabled) return 'NOT_ENABLED';

    const assigned = assignedProvider(code, kind, country);
    if (!assigned) return 'UNROUTED';

    const provider = providers.get(assigned);
    if (!provider) return 'UNCAPABLE';

    return provider.capabilities.supports[kind]?.includes(code) ? 'LIVE' : 'UNCAPABLE';
}

/**
 * The provider that pays out this currency to this kind of destination.
 *
 * Throws rather than returning null, because every caller would have to
 * turn a null into an error anyway and the error here can say what is
 * actually wrong.
 *
 * NO FALLBACK anywhere in here — not even to the only registered provider.
 * A default would mean a currency nobody configured gets paid out by
 * whoever happens to be first, and the first time anyone notices is when
 * money has already moved through a provider that was never chosen for it.
 */
export function providerFor(
    currency: string,
    kind: DestinationKind,
    country?: string,
): PayoutProvider {
    const code = currency.toUpperCase();

    if (!isCurrencyCode(code)) {
        throw new PayoutError('INVALID_DESTINATION', `${code} is not a currency Vyre pays out.`, {
            detail: `Not in core/currencies.ts. Add it there first if this is a real currency.`,
        });
    }

    if (env().disabled.has(code)) {
        /**
         * Worded as temporary because it IS — this is the incident switch,
         * and telling a customer "coming soon" about a currency that was
         * live yesterday is a support ticket built out of a wrong message.
         */
        throw new PayoutError(
            'INVALID_DESTINATION',
            `${currencyName(code)} payouts are temporarily unavailable. Please try again later.`,
            { detail: `${code} is listed in PAYOUT_DISABLED.` },
        );
    }

    const { entry, reason } = resolveCorridor(code, country);
    if (!entry?.enabled) {
        throw new PayoutError(
            'INVALID_DESTINATION',
            `${currencyName(code)} payouts are not available yet.`,
            {
                /**
                 * `reason` when resolveCorridor has one — it knows the
                 * difference between "no entry", "this country is not
                 * configured" and "the request named no country at all",
                 * and the last of those is a caller bug that would
                 * otherwise read as an unsupported currency.
                 */
                detail: reason
                    ?? (entry
                        ? `${code} is configured with enabled: false in payouts.config.ts.`
                        : `${code} has no entry in payouts.config.ts.`),
            },
        );
    }

    const assigned = assignedProvider(code, kind, country);
    if (!assigned) {
        const servedKinds = ALL_KINDS.filter((k) => routeFor(entry.route, k));
        throw new PayoutError(
            'INVALID_DESTINATION',
            `${currencyName(code)} payouts to a ${label(kind)} are not available yet.`,
            {
                detail:
                    `payouts.config.ts routes ${code} to: [${servedKinds.join(', ') || 'nothing'}]. ` +
                    `No route for ${kind}.`,
            },
        );
    }

    const provider = getProvider(assigned);
    const supported = provider.capabilities.supports[kind] ?? [];

    if (!supported.includes(code)) {
        /**
         * Routed, but to a provider that cannot reach it. A configuration
         * mistake, and a different one from an unrouted kind.
         *
         * The detail answers BOTH questions somebody debugging this has:
         * which currencies the provider does serve for the kind that was
         * asked for, and which kinds it serves for the currency that was
         * asked for. The second is the one that usually ends the
         * investigation — "NGN works, just not to a wallet" — and the first
         * version of this message left it out.
         */
        const kindsForCurrency = ALL_KINDS.filter((k) => provider.capabilities.supports[k]?.includes(code));

        throw new PayoutError(
            'INVALID_DESTINATION',
            `${currencyName(code)} payouts to a ${label(kind)} are not available yet.`,
            {
                detail:
                    `Config routes ${code}:${kind} to ${assigned}. ` +
                    `${assigned} supports ${kind}: [${supported.join(', ') || 'none'}], ` +
                    `and supports ${code} to: [${kindsForCurrency.join(', ') || 'nothing'}]`,
            },
        );
    }

    return provider;
}

function currencyName(code: CurrencyCode): string {
    return CURRENCIES[code].name;
}

function label(kind: DestinationKind): string {
    return kind === 'mobileMoney' ? 'mobile money wallet' : kind === 'crypto' ? 'crypto address' : 'bank account';
}

/** The ceiling for one payout, or null when the corridor has none. */
export function maxPerPayout(currency: string): string | null {
    const code = currency.toUpperCase();
    if (!isCurrencyCode(code)) return null;
    return PAYOUT_CONFIG[code]?.maxPerPayout ?? null;
}

/**
 * Whether this corridor has ever had a confirmed live payout.
 *
 * Not a gate — a fact, for whoever wants to act on it. With most corridors
 * unproven, a first payout through an untested one is worth treating
 * differently from the thousandth through a proven one, whether that means
 * a warning, a lower limit, or a flag.
 */
export function isProven(currency: string, kind: DestinationKind): boolean {
    const code = currency.toUpperCase();
    if (!isCurrencyCode(code)) return false;

    const assigned = assignedProvider(code, kind);
    if (!assigned) return false;

    return providers.get(assigned)?.capabilities.proven.includes(corridor(code, kind)) ?? false;
}

/* ═══════════════════════════════════════════════════════════════════════
   Listing
   ═══════════════════════════════════════════════════════════════════════ */

/**
 * The kinds worth SAYING anything about for a currency.
 *
 * ── Why this is not simply ALL_KINDS ─────────────────────────────────
 *
 * Because listing every currency against every kind produced 55 rows of
 * which 54 were noise — "Botswana Pula to a crypto address, coming soon"
 * is not a thing anyone is waiting for, and burying the real entries under
 * that is how a useful list becomes one nobody reads. A test caught it;
 * reading the function did not.
 *
 * Two sources of intent, in order:
 *
 *   Configured  → the kinds its route names. Somebody has decided.
 *   Not yet     → the catalogue's `rails`, which is what the currency is
 *                 normally paid over in its market. An honest "eventually".
 *
 * So an unconfigured NGN offers bank and not mobile money, and KES offers
 * mobile money first. Neither claims a provider can do it — `state` says
 * that.
 */
function candidateKinds(code: CurrencyCode): DestinationKind[] {
    const entry = PAYOUT_CONFIG[code];
    if (!entry) return CURRENCIES[code].rails as DestinationKind[];

    const routed = ALL_KINDS.filter((k) => routeFor(entry.route, k));

    /**
     * A configured currency with an empty route object still deserves a
     * row, because that is a misconfiguration the audit flags and hiding
     * it here would make the listing disagree with the audit.
     */
    return routed.length ? routed : (CURRENCIES[code].rails as DestinationKind[]);
}

export interface CorridorView {
    currency: CurrencyCode;
    name: string;
    symbol: string;
    region: string;
    kind: DestinationKind;
    state: CorridorState;
    provider: ProviderName | null;
    proven: boolean;
    maxPerPayout: string | null;
}

/**
 * How much to list. Three consumers want three different answers, so this
 * is one parameter with three values rather than a pile of booleans.
 *
 *   live        what actually works right now. The payout form.
 *   configured  everything somebody has made a decision about, live or
 *               not. The default, and what ops and the boot log want.
 *   all         plus catalogued currencies nobody has configured yet —
 *               the honest "coming soon" list for the app's currency
 *               picker.
 */
export type CorridorScope = 'live' | 'configured' | 'all';

/**
 * Corridors with their state, for the app and for ops.
 *
 * Deliberately includes ones that are NOT live. A currency list showing
 * only what works cannot show "coming soon", and coming-soon is the honest
 * answer for most of this catalogue right now — better than a currency
 * vanishing from the app with no explanation.
 *
 * Derived from the config and the providers rather than kept as a second
 * list, because a corridor IS available exactly when it is enabled, routed
 * and declared. A hand-written list would be a second source of the same
 * fact and would drift the first time a currency moved.
 */
export function listCorridors(opts: { scope?: CorridorScope } = {}): CorridorView[] {
    const scope = opts.scope ?? 'configured';
    const out: CorridorView[] = [];

    for (const code of Object.keys(CURRENCIES) as CurrencyCode[]) {
        const info = CURRENCIES[code];

        // 'configured' and 'live' both mean "somebody has decided about
        // this currency". Only the app's picker wants the rest.
        if (scope !== 'all' && !PAYOUT_CONFIG[code]) continue;

        for (const kind of candidateKinds(code)) {
            const state = corridorState(code, kind);

            if (state === 'UNKNOWN') continue;
            if (scope === 'live' && state !== 'LIVE') continue;

            out.push({
                currency: code,
                name: info.name,
                symbol: info.symbol,
                region: info.region,
                kind,
                state,
                provider: assignedProvider(code, kind),
                proven: isProven(code, kind),
                maxPerPayout: PAYOUT_CONFIG[code]?.maxPerPayout ?? null,
            });
        }
    }

    return out;
}

/** Just the currencies with at least one live corridor. */
export function liveCurrencies(): CurrencyCode[] {
    return [...new Set(listCorridors({ scope: 'live' }).map((c) => c.currency))];
}

/* ═══════════════════════════════════════════════════════════════════════
   The boot-time audit
   ═══════════════════════════════════════════════════════════════════════ */

/**
 * Called once at startup, after the adapters are registered.
 *
 * Every problem here is a configuration mistake that would otherwise
 * surface as one person's failed payout, hours later, with no obvious
 * cause. Reporting them at boot is the whole point.
 */
export function auditRoutes(): string[] {
    const problems: string[] = [...env().problems];

    for (const code of Object.keys(PAYOUT_CONFIG) as CurrencyCode[]) {
        const entry = PAYOUT_CONFIG[code];
        if (!entry) continue;

        const routed = ALL_KINDS.filter((k) => assignedProvider(code, k));

        if (!routed.length) {
            problems.push(`${code} is in payouts.config.ts with no route for any destination kind.`);
            continue;
        }

        for (const kind of routed) {
            const assigned = assignedProvider(code, kind)!;
            const provider = providers.get(assigned);

            if (!provider) {
                problems.push(`${code}:${kind} is routed to "${assigned}", which is not registered.`);
                continue;
            }

            if (!provider.capabilities.supports[kind]?.includes(code)) {
                problems.push(
                    `${code}:${kind} is routed to ${assigned}, which does not declare that corridor.`,
                );
            }
        }

        /**
         * A currency killed by env is not a problem — it is somebody doing
         * their job. Everything below would fire on it and say the opposite.
         *
         * Found by booting with PAYOUT_DISABLED=NGN: the audit announced
         * "NGN is ENABLED but has no live corridor — every payout in it
         * will fail", during exactly the incident the kill switch exists
         * for. An audit that cries wolf when used correctly is an audit
         * people learn to skip, and then a real problem goes unread.
         */
        if (env().disabled.has(code)) {
            clog.warn('Currency disabled by env override', {
                currency: code,
                note: 'Intentional if an incident is in progress; remove from PAYOUT_DISABLED when resolved.',
            });
            continue;
        }

        /**
         * Enabled but nothing actually reachable. The worst state to be in
         * silently: the app offers the currency and every payout in it
         * fails.
         */
        if (entry.enabled && !routed.some((k) => corridorState(code, k) === 'LIVE')) {
            problems.push(`${code} is ENABLED but has no live corridor — every payout in it will fail.`);
        }

        /**
         * An enabled corridor nobody has ever pushed money through. Not an
         * error — it is how every corridor starts — but it should be a
         * deliberate state rather than a surprise, and a ceiling makes the
         * first one cheap.
         */
        if (entry.enabled && !entry.maxPerPayout) {
            const unproven = routed.filter((k) => corridorState(code, k) === 'LIVE' && !isProven(code, k));
            if (unproven.length) {
                problems.push(
                    `${code} is enabled for [${unproven.join(', ')}] with no proven payout and no maxPerPayout ceiling.`,
                );
            }
        }
    }

    for (const p of problems) clog.error('Payout config problem', { problem: p });
    return problems;
}
