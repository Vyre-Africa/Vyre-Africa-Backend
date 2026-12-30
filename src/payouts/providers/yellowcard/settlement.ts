// src/payouts/providers/yellowcard/settlement.ts
//
// How a Yellow Card payout gets funded.
//
// ── The two ways, and why there are two ──────────────────────────────
//
// FLOAT — Yellow Card holds a fiat balance for us and the payout debits
// it. One call, nothing to confirm, settles instantly. The cost is working
// capital: a balance in every corridor we serve, and Yellow Card offers
// thirty-five.
//
// DIRECT SETTLEMENT — no pre-funded balance. Yellow Card returns an
// address in `settlementInfo` and we send stablecoin to it per payout. No
// idle capital, which suits a business that already holds USDT and USDC in
// a Smart Wallet. The cost is a second moving part: a crypto send that has
// to land before `settlementInfo.expiresAt`, and a payout that is stuck
// between the two legs is harder to reason about than one that simply
// failed.
//
// ── Which one, per payout ────────────────────────────────────────────
//
// `auto` is the default: float while there is float, direct when there is
// not. That keeps the fast, single-leg path for the ordinary case and
// stops a drained corridor from refusing payouts that the treasury could
// have covered in crypto.
//
// `float` and `direct` pin it, for a corridor being deliberately run one
// way or while direct settlement is still unproven.
//
// ── What this will NOT do ────────────────────────────────────────────
//
// It will not choose on missing information. If the float cannot be read,
// `auto` REFUSES rather than falling through to direct — both branches
// move money, and picking one because a balance lookup failed is the
// hopeful default this project keeps paying for. A failed lookup is a
// failed lookup.

import Decimal from 'decimal.js';

export type SettlementMode = 'float' | 'direct' | 'auto';

/** What a payout should actually do, once decided. */
export type SettlementChoice = 'float' | 'direct';

export interface SettlementDecision {
    choice: SettlementChoice;
    /** Why, in words a log reader can act on. */
    reason: string;
    /** The wallet checked and what was in it, when float was considered. */
    checked?: { currency: string; available: string; needed: string };
}

export class SettlementUndecidable extends Error {
    constructor(message: string) {
        super(message);
        this.name = 'SettlementUndecidable';
    }
}

/**
 * The configured mode.
 *
 * Defaults to `auto`. An unrecognised value is NOT silently treated as the
 * default — a typo in an env var that governs how money moves should be
 * loud, and `YELLOWCARD_SETTLEMENT=flaot` quietly meaning `auto` is how a
 * corridor ends up funded a way nobody chose.
 */
export function configuredMode(raw?: string): SettlementMode {
    const value = (raw ?? process.env.YELLOWCARD_SETTLEMENT ?? 'auto').trim().toLowerCase();
    if (value === 'float' || value === 'direct' || value === 'auto') return value;
    throw new SettlementUndecidable(
        `YELLOWCARD_SETTLEMENT is "${value}" — expected float, direct or auto.`,
    );
}

export interface FloatCheck {
    /**
     * The wallets Yellow Card MIGHT debit, from the quote.
     *
     * ── Measured, 2026-12-30 ─────────────────────────────────────────
     *
     * A KES quote returned amountDebitedLocal 204 AND amountDebitedUSD
     * 1.58 — the same payment expressed twice, not a statement of which
     * wallet pays. An earlier version of this file assumed exactly one
     * would be present and read the local one first, which chose crypto
     * settlement for a $1.58 payout while USD 5000 sat available.
     *
     * So both are candidates, and float is viable if ANY of them covers
     * its own amount. Yellow Card picks; if it picks the empty one it
     * answers INSUFFICIENT_BALANCE, which is a clean refusal rather than
     * a wrong payout.
     *
     * Which one it actually picked comes back as `fiatWallet` on the send
     * response. That is the measurement that would let this stop guessing,
     * and until a real send has been seen it has not been made.
     */
    candidates: Array<{ currency: string; amount: string }>;
    /** Available balances by currency, from GET /business/account. */
    balances: Map<string, string>;
}

/**
 * Decide how one payout is funded.
 *
 * Pure: every input is passed in, so this is testable without a network
 * and the decision can be logged before anything is submitted.
 */
export function decideSettlement(
    mode: SettlementMode,
    check: FloatCheck,
): SettlementDecision {
    if (mode === 'direct') {
        return { choice: 'direct', reason: 'YELLOWCARD_SETTLEMENT=direct' };
    }

    /**
     * Pinned to float means pinned. If the balance is short the payout
     * fails as a payout, which is the point of pinning it — a corridor run
     * deliberately on float should not start sending crypto because it ran
     * dry overnight.
     */
    if (mode === 'float') {
        return { choice: 'float', reason: 'YELLOWCARD_SETTLEMENT=float' };
    }

    // ── auto ─────────────────────────────────────────────────────────

    if (!check.candidates.length) {
        throw new SettlementUndecidable(
            'The quote named neither amountDebitedLocal nor amountDebitedUSD, so there is no ' +
            'way to know which wallet would pay. Not guessing: both branches move money.',
        );
    }

    const examined: Array<{ currency: string; available: string; needed: string }> = [];

    for (const candidate of check.candidates) {
        const available = check.balances.get(candidate.currency);

        /**
         * A missing balance is not a zero balance. It is skipped rather
         * than counted as empty, because a wallet we were not told about
         * might be the one that pays.
         */
        if (available === undefined) continue;

        let have: Decimal;
        let need: Decimal;
        try {
            have = new Decimal(available);
            need = new Decimal(candidate.amount);
        } catch {
            continue;
        }
        if (!have.isFinite() || !need.isFinite()) continue;

        examined.push({
            currency: candidate.currency,
            available: have.toString(),
            needed: need.toString(),
        });

        /**
         * `gte`, so a balance exactly equal to the debit uses float.
         *
         * Yellow Card re-applies rate and fees when the transaction is
         * created — their quote says so — so an exact match can still come
         * up short by submit time. Accepted rather than hidden behind a
         * margin: a margin invented here is a number nobody chose, and
         * what it prevents is a clean INSUFFICIENT_BALANCE, not a lost
         * payout.
         */
        if (have.gte(need)) {
            return {
                choice: 'float',
                reason: `${candidate.currency} float covers it (${have} ≥ ${need})`,
                checked: examined[examined.length - 1],
            };
        }
    }

    if (!examined.length) {
        throw new SettlementUndecidable(
            `No balance was returned for any wallet this payout could debit ` +
            `(${check.candidates.map((c) => c.currency).join(', ')}). ` +
            `A missing balance is not a zero balance.`,
        );
    }

    return {
        choice: 'direct',
        reason:
            `no float covers it (${examined.map((e) => `${e.currency} ${e.available} < ${e.needed}`)
                .join('; ')}), settling in crypto instead`,
        checked: examined[0],
    };
}

/**
 * The wallets a quote says could fund the payout.
 *
 * Shared, because the adapter and the probe reading the same quote
 * differently is how a dry run reassures you about a decision the real
 * send will not make.
 */
export function candidatesFromQuote(
    quote: any,
    localCurrency: string,
): Array<{ currency: string; amount: string }> {
    const out: Array<{ currency: string; amount: string }> = [];

    /**
     * USD first. Yellow Card's base currency is USD and a partner is far
     * likelier to hold a USD balance than twenty-four local ones — the
     * sandbox account holds USD 5000 and zero in every other currency. If
     * both wallets could cover it, checking USD first reports the one
     * that actually has money in it.
     */
    if (quote?.amountDebitedUSD !== undefined) {
        out.push({ currency: 'USD', amount: String(quote.amountDebitedUSD) });
    }
    if (quote?.amountDebitedLocal !== undefined) {
        out.push({ currency: localCurrency.toUpperCase(), amount: String(quote.amountDebitedLocal) });
    }

    return out;
}

/**
 * Read `/business/account` into a map.
 *
 * Skips entries whose currency is not a plain code. The sandbox account
 * returned `USD_FIAT` alongside a real `USD`, and a map that holds both
 * invites a lookup against the wrong one.
 */
export function balancesByCurrency(
    accounts: Array<{ available: number; currency: string; currencyType?: string }>,
): Map<string, string> {
    const out = new Map<string, string>();
    for (const a of accounts) {
        const code = String(a.currency ?? '').trim().toUpperCase();
        if (!/^[A-Z]{3}$/.test(code)) continue;
        out.set(code, String(a.available ?? 0));
    }
    return out;
}
