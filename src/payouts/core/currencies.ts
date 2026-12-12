// src/payouts/core/currencies.ts
//
// Every fiat currency Vyre may pay out, and what each one is.
//
// ── Why a catalogue and not just a list of codes ─────────────────────
//
// Because four separate questions get asked about a currency and only the
// first is answered by a code:
//
//   What is it?          name, symbol, decimals        — this file
//   Is it live?          enabled, and by whom          — payouts.config.ts
//   Who pays it?         the route                     — payouts.config.ts
//   Can they?            the provider's capabilities   — the adapter
//
// Keeping the first here means adding a currency is one entry, and the
// compiler then tells you everywhere else that needs a decision about it.
// A currency absent from this file does not exist as far as payouts are
// concerned, which is the safe default: the config file cannot enable a
// currency nobody has described.
//
// ── On the facts in here ─────────────────────────────────────────────
//
// Codes, names and minor units are ISO 4217. `decimals` is NOT safe to
// validate amounts against until it has been confirmed for the specific
// corridor — a provider may quote a zero-decimal currency in whole units
// or in minor units, and getting that backwards is a 100× error. It is here
// for display and for a sanity check, not as a contract.
//
// `rails` is what a currency is NORMALLY paid over in its market — mobile
// money dominates in Kenya and Ghana, bank transfer in Nigeria and South
// Africa. That is market knowledge, deliberately separate from what any
// provider can actually do, which lives in the adapter. Do not read it as a
// capability.

export type Region =
    | 'west-africa'
    | 'east-africa'
    | 'southern-africa'
    | 'north-africa'
    | 'central-africa'
    | 'europe'
    | 'north-america';

/**
 * Re-exported, NOT redeclared.
 *
 * The canonical definition is in port.ts, where it belongs — it describes
 * what a provider can be asked to do. A second copy here would compile
 * perfectly and then drift the first time a kind was added to one and not
 * the other, which is the failure mode this whole file is arranged to
 * avoid.
 */
export type { DestinationKind } from './port';

import type { DestinationKind } from './port';

export interface CurrencyInfo {
    /** As people say it, for the app. */
    name: string;
    symbol: string;
    region: Region;
    /** ISO 3166-1 alpha-2, the countries that use it as legal tender. */
    countries: string[];
    /** ISO 4217 minor units. See the caveat above before validating with it. */
    decimals: number;
    /** The rails this currency is normally paid over in its market. */
    rails: DestinationKind[];
}

/* ═══════════════════════════════════════════════════════════════════════
   The catalogue
   ═══════════════════════════════════════════════════════════════════════ */

export const CURRENCIES = {
    /* ── West Africa ──────────────────────────────────────────────── */

    NGN: {
        name: 'Nigerian Naira',
        symbol: '₦',
        region: 'west-africa',
        countries: ['NG'],
        decimals: 2,
        rails: ['bank'],
    },
    GHS: {
        name: 'Ghanaian Cedi',
        symbol: 'GH₵',
        region: 'west-africa',
        countries: ['GH'],
        decimals: 2,
        rails: ['bank', 'mobileMoney'],
    },
    XOF: {
        /**
         * Eight countries share it. So a XOF payout is not one corridor —
         * a Senegalese mobile wallet and an Ivorian bank account are
         * different rails behind one currency code, and a provider may
         * support some countries and not others.
         *
         * Nothing here models that, because nothing has been measured. It
         * is worth knowing before XOF is enabled.
         */
        name: 'West African CFA Franc',
        symbol: 'CFA',
        region: 'west-africa',
        countries: ['BJ', 'BF', 'CI', 'GW', 'ML', 'NE', 'SN', 'TG'],
        decimals: 0,
        rails: ['bank', 'mobileMoney'],
    },

    /* ── East Africa ──────────────────────────────────────────────── */

    KES: {
        name: 'Kenyan Shilling',
        symbol: 'KSh',
        region: 'east-africa',
        countries: ['KE'],
        decimals: 2,
        rails: ['mobileMoney', 'bank'],
    },
    UGX: {
        name: 'Ugandan Shilling',
        symbol: 'USh',
        region: 'east-africa',
        countries: ['UG'],
        decimals: 0,
        rails: ['mobileMoney', 'bank'],
    },
    TZS: {
        name: 'Tanzanian Shilling',
        symbol: 'TSh',
        region: 'east-africa',
        countries: ['TZ'],
        decimals: 2,
        rails: ['mobileMoney', 'bank'],
    },
    RWF: {
        name: 'Rwandan Franc',
        symbol: 'FRw',
        region: 'east-africa',
        countries: ['RW'],
        decimals: 0,
        rails: ['mobileMoney', 'bank'],
    },
    ETB: {
        name: 'Ethiopian Birr',
        symbol: 'Br',
        region: 'east-africa',
        countries: ['ET'],
        decimals: 2,
        rails: ['bank'],
    },

    /* ── Southern Africa ──────────────────────────────────────────── */

    ZAR: {
        name: 'South African Rand',
        symbol: 'R',
        region: 'southern-africa',
        countries: ['ZA'],
        decimals: 2,
        rails: ['bank'],
    },
    ZMW: {
        name: 'Zambian Kwacha',
        symbol: 'ZK',
        region: 'southern-africa',
        countries: ['ZM'],
        decimals: 2,
        rails: ['mobileMoney', 'bank'],
    },
    MWK: {
        name: 'Malawian Kwacha',
        symbol: 'MK',
        region: 'southern-africa',
        countries: ['MW'],
        decimals: 2,
        rails: ['mobileMoney', 'bank'],
    },
    BWP: {
        name: 'Botswana Pula',
        symbol: 'P',
        region: 'southern-africa',
        countries: ['BW'],
        decimals: 2,
        rails: ['bank'],
    },

    /* ── North Africa ─────────────────────────────────────────────── */

    EGP: {
        name: 'Egyptian Pound',
        symbol: 'E£',
        region: 'north-africa',
        countries: ['EG'],
        decimals: 2,
        rails: ['bank'],
    },
    MAD: {
        name: 'Moroccan Dirham',
        symbol: 'DH',
        region: 'north-africa',
        countries: ['MA'],
        decimals: 2,
        rails: ['bank'],
    },

    /* ── Central Africa ───────────────────────────────────────────── */

    XAF: {
        /** Six countries, same caveat as XOF. */
        name: 'Central African CFA Franc',
        symbol: 'FCFA',
        region: 'central-africa',
        countries: ['CM', 'CF', 'TD', 'CG', 'GQ', 'GA'],
        decimals: 0,
        rails: ['mobileMoney', 'bank'],
    },

    /* ── Outside Africa ───────────────────────────────────────────── */
    //
    // Diaspora corridors. Catalogued because they are where the remittance
    // volume comes FROM, and a payout to a relative abroad is the same
    // feature in reverse. Each one needs far more from the user than a
    // local rail does — the USD bank schema alone is ten fields plus a
    // full address.

    USD: {
        name: 'US Dollar',
        symbol: '$',
        region: 'north-america',
        countries: ['US'],
        decimals: 2,
        rails: ['bank'],
    },
    GBP: {
        name: 'British Pound',
        symbol: '£',
        region: 'europe',
        countries: ['GB'],
        decimals: 2,
        rails: ['bank'],
    },
    EUR: {
        name: 'Euro',
        symbol: '€',
        region: 'europe',
        countries: ['AT', 'BE', 'CY', 'EE', 'FI', 'FR', 'DE', 'GR', 'IE', 'IT', 'LV', 'LT', 'LU', 'MT', 'NL', 'PT', 'SK', 'SI', 'ES'],
        decimals: 2,
        rails: ['bank'],
    },
    CAD: {
        name: 'Canadian Dollar',
        symbol: 'C$',
        region: 'north-america',
        countries: ['CA'],
        decimals: 2,
        rails: ['bank'],
    },
} as const satisfies Record<string, CurrencyInfo>;

/**
 * Every code in the catalogue, as a union.
 *
 * This is what makes the config file safe at scale: `NGM: { ... }` in
 * payouts.config.ts is a compile error, not a currency that silently never
 * routes. With thirty-odd currencies, a typo that fails quietly is a
 * certainty rather than a risk.
 */
export type CurrencyCode = keyof typeof CURRENCIES;

export const ALL_CURRENCIES = Object.keys(CURRENCIES) as CurrencyCode[];

/** Narrowing for anything arriving from a request body or a query string. */
export function isCurrencyCode(value: string): value is CurrencyCode {
    return Object.prototype.hasOwnProperty.call(CURRENCIES, value.toUpperCase());
}

export function currencyInfo(code: CurrencyCode): CurrencyInfo {
    return CURRENCIES[code];
}

export const AFRICAN_REGIONS: Region[] = [
    'west-africa',
    'east-africa',
    'southern-africa',
    'north-africa',
    'central-africa',
];

export function currenciesInRegion(region: Region): CurrencyCode[] {
    return ALL_CURRENCIES.filter((c) => CURRENCIES[c].region === region);
}

/**
 * For listing and grouping in the app.
 *
 * Note this does NOT enable anything. Enablement is explicit per currency
 * in payouts.config.ts, on purpose: a region-level switch would turn on a
 * currency whose corridor nobody has tested, and the point of separating
 * these files is that enabling a currency is a decision somebody makes
 * rather than a side effect of adding it.
 */
export function africanCurrencies(): CurrencyCode[] {
    return ALL_CURRENCIES.filter((c) => AFRICAN_REGIONS.includes(CURRENCIES[c].region));
}

export function isAfrican(code: CurrencyCode): boolean {
    return AFRICAN_REGIONS.includes(CURRENCIES[code].region);
}
