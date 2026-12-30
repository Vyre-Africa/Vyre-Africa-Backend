// src/payouts/config/payouts.config.ts
//
// WHICH CURRENCIES ARE LIVE, AND WHO PAYS THEM OUT.
//
// This is the file to edit when enabling a currency or moving a corridor
// between providers. It replaces the PAYOUT_ROUTES env string, which did not
// survive contact with more than a handful of currencies.
//
// ── Why a typed file and not env or a database ───────────────────────
//
// Env:      a thirty-currency route string is unreadable, unreviewable and
//           a typo in it fails silently. It is still the right place for
//           the two OVERRIDES below, because those are operational and must
//           not need a deploy.
//
// Database: the right answer eventually, and it needs an admin screen
//           nobody has built. Until then a table is config you cannot
//           review in a pull request, cannot see the history of, and can
//           change by accident with a SQL client.
//
// A typed file gets reviewed, gets a commit message, and — because every
// key is checked against the catalogue — makes `NGM` a compile error rather
// than a currency that quietly never routes.
//
// The cost is that a change needs a deploy. That cost is paid off by
// PAYOUT_DISABLED, which turns a currency off from env in seconds, because
// a kill switch is the one thing that genuinely cannot wait.
//
// ── Enabling a currency: the checklist ───────────────────────────────
//
//   1. It is in core/currencies.ts.
//   2. A provider's adapter declares the currency AND the kind in
//      `supports` — measured against the live API, not read from docs.
//   3. A real payout has gone through it, and the adapter's `proven` list
//      says so. If not, enable it knowing the first customer payout is the
//      test.
//   4. There is float in that currency. A payout spends the pot in the
//      destination currency — Kora's conversion is a separate step that
//      refills that pot, not something the payout call does — so an
//      enabled currency with an empty pot fails after the user has been
//      told it would work.
//   5. Flip `enabled` here.
//
// Step 4 is the one that gets forgotten. `auditRoutes()` cannot check it,
// because a balance at boot says nothing about a balance at 3pm.

import type { CurrencyCode, DestinationKind } from '../core/currencies';
import type { ProviderName } from '../core/port';

/**
 * Who serves a currency.
 *
 * A bare name covers every destination kind. An object assigns per kind,
 * which is the case that matters as providers specialise: one may be strong
 * on Nigerian bank transfers and another on East African mobile money, and
 * forcing one provider per currency would mean picking the weaker rail for
 * one of them.
 *
 * A kind missing from the object is NOT served — not "served by someone
 * else". Omission is a refusal, so a half-filled object cannot leak a
 * payout to a provider nobody chose for it.
 */
export type Route = ProviderName | Partial<Record<DestinationKind, ProviderName>>;

/**
 * One country's slice of a currency that spans several.
 *
 * ── Why this exists ──────────────────────────────────────────────────
 *
 * The table below is keyed by CURRENCY, which was right while every
 * currency in it belonged to one country: NGN is Nigeria, KES is Kenya.
 *
 * It stops being right at XOF. That currency is legal tender in Benin,
 * Burkina Faso, Côte d'Ivoire, Senegal and Togo, and a provider does not
 * serve them as one thing — measured at Yellow Card on 2026-12-30, Côte
 * d'Ivoire's mobile-money COLLECTION channel was down while Senegal's was
 * up, in the same currency, in the same minute. XAF is the same across
 * Cameroon, Congo and Gabon; USD is worse, spanning eight.
 *
 * A single XOF key cannot say "Senegal yes, Côte d'Ivoire not today", and
 * a payout that picks the wrong one does not fail — it goes to a rail in
 * the wrong country.
 *
 * `route` and `maxPerPayout` are inherited from the currency when omitted
 * here, so a country entry states only what differs.
 */
export interface CountryPayoutConfig {
    enabled: boolean;
    route?: Route;
    maxPerPayout?: string;
}

export interface CurrencyPayoutConfig {
    /**
     * Whether payouts in this currency are live.
     *
     * Deliberately separate from `route`, so a currency can be fully
     * configured and switched off — which is the state you want when a
     * provider is misbehaving, and the state you want while a corridor is
     * built but untested.
     *
     * `false` surfaces to the user as "not available yet", which the app
     * can show as coming soon rather than hiding the currency entirely.
     */
    enabled: boolean;
    route: Route;
    /**
     * Optional ceiling per payout, in major units as a decimal string.
     *
     * Worth setting on a corridor that has never carried money. The first
     * live payout through Kora was deliberately capped at ₦2,000 in the
     * script for the same reason: a schema that validates is not a corridor
     * that works, and the difference is cheaper to learn at ₦2,000.
     */
    maxPerPayout?: string;

    /**
     * Present ONLY for a currency used in more than one country.
     *
     * When present, a country is REQUIRED on the request and there is no
     * default. Choosing one for the caller would mean picking a country to
     * send money to, which is not a decision this file gets to make
     * silently — "XOF" names a currency, not a destination.
     *
     * When absent, the currency belongs to one country and any country on
     * the request is ignored.
     */
    countries?: Record<string, CountryPayoutConfig>;
}

/* ═══════════════════════════════════════════════════════════════════════
   The table
   ═══════════════════════════════════════════════════════════════════════ */

/**
 * `Partial` because a currency may be catalogued and not yet configured.
 * Absent means unavailable, same as `enabled: false`, but it reads as "no
 * decision taken" rather than "decided against".
 */
export const PAYOUT_CONFIG: Partial<Record<CurrencyCode, CurrencyPayoutConfig>> = {
    /* ── LIVE ─────────────────────────────────────────────────────── */

    /**
     * The only proven corridor. A real ₦100 reached a Kuda account, and the
     * fee settled at ₦53.75 against a quote of ₦50.00.
     */
    NGN: {
        enabled: true,
        route: { bank: 'kora' },
    },

    /* ── CONFIGURED, NOT YET LIVE ─────────────────────────────────── */
    //
    // Kora's Payout API supports exactly four corridors: NGN bank, KES
    // mobile money, ZAR bank, GHS mobile money. The three below are the
    // other three. None has moved money, so enabling any of them makes the
    // first customer payout the test — hence a ceiling on each.

    /**
     * Mobile money ONLY. Kora does not serve GHS to a bank account.
     *
     * An earlier version of this table routed GHS bank to Kora as well,
     * because the validator accepted that pairing. It is not a corridor —
     * see the retraction note in the adapter.
     *
     * The payload needs `mobile_number` AND `operator` — the slug, e.g.
     * `mtn-gh`. This comment said the opposite until 17 Dec ("no operator
     * field, Kora routes from the number"), which was read from the docs
     * rather than measured and cost several failed KES payouts.
     */
    GHS: {
        /**
         * ENABLED 15 Dec, to test the flow end to end.
         *
         * ⚠️ Kora's entitlement is a SEPARATE switch and was last seen as
         * NOT_ENABLED. Enabling here makes the corridor LIVE in routing, so
         * a quote will be offered and a hold placed against the sender's
         * balance before disburse refuses. That release path is proven — it
         * ran cleanly on 13 Dec when a payout failed on a missing env var —
         * but it is user-visible, so this stays enabled only while testing.
         *
         * Operators measured the same day: MTN 0004, VODAFONE 0006,
         * AIRTEL 0005, TIGO 0009. All accept GHS 1 to 50,000, so the 500
         * ceiling below is well inside every one of them.
         */
        enabled: true,
        route: { mobileMoney: 'kora' },
        maxPerPayout: '500',
    },

    /**
     * Mobile money only. M-Pesa is the rail that matters here regardless.
     *
     * The ceiling is NOT arbitrary. Kora's five Kenyan operators cap
     * between 100,000 and 200,000 KES, and the binding one is the lowest,
     * Equitel's 100,000.
     *
     * The REASONING behind that was wrong, though the number is right. It
     * ran: Kora picks the operator from the number, so the operator is
     * unknowable at send time, so only the intersection of all five is
     * safe. Kora does not pick — the operator slug is a required field, so
     * the operator is known before sending and its own cap applies. The
     * floor is the part this actually matters for: 50 on T-Kash and Telkom
     * against 10 elsewhere, and a send under an operator's floor is
     * refused. See the note in core/types.ts.
     *
     * 5,000 while unproven, well inside that, so the first live payout is
     * cheap. Raise toward 100,000 once one has landed, never past it.
     */
    KES: {
        /**
         * ENABLED 15 Dec. The same caveat as GHS above: Kora's own
         * entitlement is separate and was last seen NOT_ENABLED, so a quote
         * will hold funds and disburse will refuse until that is switched on.
         *
         * The operator caps in the note above are now measured rather than
         * inferred: SAFARICOM 0001 and AIRTEL 0002 run 10 to 150,000,
         * EQUITEL 0003 to 100,000, T-Kash 63907 and Telcom 97 from 50 to
         * 200,000. Equitel's 100,000 is still the binding ceiling, and the
         * FLOOR differs too — 50 on T-Kash and Telkom against 10 elsewhere.
         */
        enabled: true,
        route: { mobileMoney: 'kora' },
        maxPerPayout: '5000',
    },

    /**
     * MEASURED 10 Dec, and it came out the easy way.
     *
     * ZAR bank takes exactly { bank, account } — the NGN shape, not the
     * ten-field USD one. A malformed payload returned only:
     *
     *     destination.bank_account.bank      is required
     *     destination.bank_account.account   is required
     *
     * No address, no account name, no routing number. So one payout form
     * serves NGN and ZAR, and mapper.ts already builds it: its non-USD bank
     * branch returns those two fields and nothing else.
     *
     * The bank directory is there too — 21 banks for ZA on the public key,
     * and the codes are real South African universal branch codes (ABSA is
     * 632005), not Kora-internal ids. So a picker works and saved rows stay
     * portable.
     *
     * ── What still keeps it disabled ─────────────────────────────────
     *
     * Only a test account. Nothing has gone through this corridor, and
     * whether name enquiry works for ZA is unknown — /misc/banks/resolve is
     * proven for Nigeria and untested here. South African account
     * verification is a different system from Nigeria's NIP name enquiry,
     * so do not assume it carries over.
     *
     * Do NOT probe resolve with an invented ZA account number. That is how
     * this project once resolved a stranger's real Nigerian account.
     */
    ZAR: {
        enabled: false,
        route: { bank: 'kora' },
        maxPerPayout: '200',
    },

    /* ── MULTI-COUNTRY, AWAITING A TESTED CORRIDOR ────────────────── */
    //
    // Measured at Yellow Card's SANDBOX on 2026-12-30. Sandbox channel
    // availability is not an entitlement list and production may differ,
    // so what is recorded below is which rails ANSWERED, not which ones
    // Yellow Card can serve. Every country is `enabled: false` regardless:
    // a live channel is not a tested corridor, and the checklist at the
    // top of this file has not been run for any of them.
    //
    // These exist as entries rather than as a comment because XOF and XAF
    // are the reason `countries` exists at all — one key per currency
    // could not express a rail being up in Senegal and down in Côte
    // d'Ivoire in the same minute.

    XOF: {
        enabled: false,
        route: { mobileMoney: 'yellowcard', bank: 'yellowcard' },
        maxPerPayout: '500',
        countries: {
            // Sandbox, 2026-12-30: 2 pay-out momo channels, both active.
            BF: { enabled: false, route: { mobileMoney: 'yellowcard' } },
            // 1 pay-out momo, active.
            BJ: { enabled: false, route: { mobileMoney: 'yellowcard' } },
            // 3 pay-out (2 momo, 1 bank). One momo COLLECTION was down
            // while Senegal's was up — the case this structure exists for.
            CI: { enabled: false },
            // 3 pay-out (2 momo, 1 bank), all active.
            SN: { enabled: false },
            // 2 pay-out momo, active.
            TG: { enabled: false, route: { mobileMoney: 'yellowcard' } },
        },
    },

    XAF: {
        enabled: false,
        route: { mobileMoney: 'yellowcard', bank: 'yellowcard' },
        maxPerPayout: '500',
        countries: {
            // 1 pay-out bank, active. No momo answered for Congo.
            CG: { enabled: false, route: { bank: 'yellowcard' } },
            // 2 of 8 usable: 1 bank, 1 momo. Four momo rails were down.
            CM: { enabled: false },
            // 2 pay-out (bank + momo), active.
            GA: { enabled: false },
        },
    },

    /* ── CATALOGUED, NO PROVIDER YET ──────────────────────────────── */
    //
    // Left out of this table on purpose rather than listed with a route
    // nobody can serve. Yellow Card is the expected answer for most of
    // them; adding one is an entry here once its adapter declares it.
    //
    //   West:      XOF
    //   East:      UGX, TZS, RWF, ETB
    //   Southern:  ZMW, MWK, BWP
    //   North:     EGP, MAD
    //   Central:   XAF
    //   Diaspora:  USD, GBP, EUR, CAD
    //
    // USD sits here rather than above deliberately. Kora's validator has a
    // complete USD bank schema and Kora's Payout API does not list USD, so
    // a route to Kora for USD would pass every local check and then fail at
    // the API — exactly the mistake the adapter's retraction note
    // describes.
};

/* ═══════════════════════════════════════════════════════════════════════
   Env overrides — operational, no deploy
   ═══════════════════════════════════════════════════════════════════════ */
//
// Both are EXCEPTIONS and both are logged loudly at boot, because an
// override that outlives the incident it was created for becomes a mystery.
// If one has been in place long enough to be normal, it belongs in the
// table above.
//
//   PAYOUT_DISABLED="KES,GHS"
//       Turns currencies off whatever the table says. The kill switch —
//       a provider having a bad hour, which is why Nuvion is being removed.
//       Cannot turn anything ON: enabling needs the checklist above, and a
//       thing you can enable by env is a thing you can enable by accident.
//
//   PAYOUT_ROUTE_OVERRIDES="KES:mobileMoney=yellowcard,GHS=yellowcard"
//       Re-points a corridor. Same syntax as the table: a bare provider
//       covers every kind, `CURRENCY:kind=provider` one kind. Still checked
//       against the provider's declared capabilities, so this cannot route
//       a currency to a provider that does not claim it.

/* ═══════════════════════════════════════════════════════════════════════
   Resolving a corridor
   ═══════════════════════════════════════════════════════════════════════ */

/**
 * The config entry that governs ONE payout.
 *
 * Every reader goes through here rather than indexing PAYOUT_CONFIG
 * directly, because the country rule has to be enforced in one place. Six
 * call sites each deciding for themselves what a missing country means is
 * six chances to decide it differently, and the wrong decision sends money
 * to a rail in another country.
 *
 * Returns a `reason` rather than throwing: a corridor being unavailable is
 * an ordinary answer, and callers already have shapes for reporting it.
 */
export function resolveCorridor(
    currency: string,
    country?: string,
): { entry: CurrencyPayoutConfig | null; reason?: string } {
    const base = PAYOUT_CONFIG[currency as CurrencyCode];
    /**
     * Names the FILE, because that is the actionable part. A developer
     * reading "not configured for payouts" has to go and find where
     * payouts are configured; this says it.
     */
    if (!base) return { entry: null, reason: `${currency} has no entry in payouts.config.ts.` };

    // Single-country currency: the country, if given, is not ours to check.
    // Yellow Card will refuse a mismatch at submit with better information
    // than this table has.
    if (!base.countries) return { entry: base };

    const want = country?.trim().toUpperCase();
    if (!want) {
        const known = Object.keys(base.countries).sort().join(', ');
        return {
            entry: null,
            reason:
                `${currency} is used in several countries (${known}) and the request named ` +
                `none. Picking one would mean choosing a country to send money to.`,
        };
    }

    const slice = base.countries[want];
    if (!slice) {
        const known = Object.keys(base.countries).sort().join(', ');
        return { entry: null, reason: `${currency} is not configured for ${want} (have: ${known})` };
    }

    /**
     * The country's slice wins where it speaks, and inherits where it does
     * not. `enabled` is deliberately NOT inherited — a country is off
     * until someone turns that country on, so adding a country to a live
     * currency cannot enable it by accident.
     */
    return {
        entry: {
            enabled: slice.enabled,
            route: slice.route ?? base.route,
            maxPerPayout: slice.maxPerPayout ?? base.maxPerPayout,
        },
    };
}

/** Countries a currency is configured for, empty when it spans only one. */
export function countriesFor(currency: string): string[] {
    const base = PAYOUT_CONFIG[currency as CurrencyCode];
    return base?.countries ? Object.keys(base.countries).sort() : [];
}
