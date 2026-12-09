// src/cards/service/countryCodes.ts
//
// ISO 3166 alpha-3 to alpha-2.
//
// Needed because the two systems disagree and both are Required. Kora wants
// alpha-2 everywhere — "(ISO3166 alpha-2, e.g NG for Nigeria)" — while
// Didit's ID report gives the document's issuing country as `issuing_state`,
// which is "always a three-letter code". `nationality` is alpha-3 too.
//
// Sending NGA where NG is expected is the kind of failure that reads as a
// validation error about the wrong field, so it is worth converting properly
// rather than slicing the first two characters — which happens to work for
// NGA→NG and produces GH→GHA's wrong answer for plenty of others (DEU→DE is
// right, but CHE→CH, ZAF→ZA and GBR→GB are not reachable that way).

import clog from '../core/log';

/**
 * Not the full 249.
 *
 * All of Africa, plus the places Vyre's users actually hold documents from.
 * Deliberately a short, auditable list instead of a vendored dataset or a new
 * dependency: every entry here is one somebody could be asked to verify, and
 * an unknown code fails visibly (see below) rather than silently becoming
 * something plausible.
 *
 * Add to it freely. The warning logs the exact code that was missing.
 */
const ALPHA3_TO_ALPHA2: Record<string, string> = {
    // ── Africa ──────────────────────────────────────────────────────
    DZA: 'DZ', AGO: 'AO', BEN: 'BJ', BWA: 'BW', BFA: 'BF', BDI: 'BI',
    CPV: 'CV', CMR: 'CM', CAF: 'CF', TCD: 'TD', COM: 'KM', COG: 'CG',
    COD: 'CD', CIV: 'CI', DJI: 'DJ', EGY: 'EG', GNQ: 'GQ', ERI: 'ER',
    SWZ: 'SZ', ETH: 'ET', GAB: 'GA', GMB: 'GM', GHA: 'GH', GIN: 'GN',
    GNB: 'GW', KEN: 'KE', LSO: 'LS', LBR: 'LR', LBY: 'LY', MDG: 'MG',
    MWI: 'MW', MLI: 'ML', MRT: 'MR', MUS: 'MU', MAR: 'MA', MOZ: 'MZ',
    NAM: 'NA', NER: 'NE', NGA: 'NG', RWA: 'RW', STP: 'ST', SEN: 'SN',
    SYC: 'SC', SLE: 'SL', SOM: 'SO', ZAF: 'ZA', SSD: 'SS', SDN: 'SD',
    TZA: 'TZ', TGO: 'TG', TUN: 'TN', UGA: 'UG', ZMB: 'ZM', ZWE: 'ZW',
    ESH: 'EH',

    // ── Where Vyre's users commonly hold documents or residence ─────
    GBR: 'GB', USA: 'US', CAN: 'CA', IRL: 'IE', FRA: 'FR', DEU: 'DE',
    ITA: 'IT', ESP: 'ES', PRT: 'PT', NLD: 'NL', BEL: 'BE', CHE: 'CH',
    AUT: 'AT', SWE: 'SE', NOR: 'NO', DNK: 'DK', FIN: 'FI', POL: 'PL',
    ARE: 'AE', SAU: 'SA', QAT: 'QA', KWT: 'KW', TUR: 'TR', CHN: 'CN',
    IND: 'IN', PAK: 'PK', AUS: 'AU', NZL: 'NZ', BRA: 'BR', JPN: 'JP',
    KOR: 'KR', MYS: 'MY', SGP: 'SG', ZZZ: 'ZZ',
};

/**
 * Convert, or return null.
 *
 * Null rather than a guess, and that is the point. A country code the
 * provider rejects is a failed verification with a clear cause; a country
 * code that is wrong but well-formed is a card issued against the wrong
 * jurisdiction, which nobody notices until it matters.
 *
 * Already-alpha-2 input passes through, because callers hold a mix: our own
 * address fields are alpha-2 and Didit's document fields are alpha-3.
 */
export function toAlpha2(code: string | null | undefined): string | null {
    if (!code) return null;

    const trimmed = code.trim().toUpperCase();

    if (trimmed.length === 2) return trimmed;

    if (trimmed.length === 3) {
        const mapped = ALPHA3_TO_ALPHA2[trimmed];
        if (mapped) return mapped;

        clog.warn('Unmapped ISO alpha-3 country code', {
            code: trimmed,
            hint: 'add it to ALPHA3_TO_ALPHA2 in cards/service/countryCodes.ts',
        });
        return null;
    }

    clog.warn('Country code is neither alpha-2 nor alpha-3', { code: trimmed });
    return null;
}