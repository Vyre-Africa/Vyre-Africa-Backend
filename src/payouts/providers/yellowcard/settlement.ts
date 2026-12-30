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
     * Which wallet Yellow Card would debit, and how much, FROM THE QUOTE.
     *
     * The quote returns `amountDebitedLocal` when the payment comes out of
     * the local-currency balance and `amountDebitedUSD` when it comes out
     * of USD. Both are documented as conditional, so the quote — not a
     * guess about which wallet a corridor uses — is what says which to
     * check.
     *
     * This matters on an account like the sandbox one, which held USD 5000
     * and zero in all twenty-four other currencies: checking the NGN
     * wallet for a Nigerian payout would report no float while the money
     * to make it sat in USD.
     */
    debitCurrency: string | null;
    debitAmount: string | null;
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

    if (!check.debitCurrency || !check.debitAmount) {
        throw new SettlementUndecidable(
            'The quote named neither amountDebitedLocal nor amountDebitedUSD, so there is no ' +
            'way to know which wallet would pay. Not guessing: both branches move money.',
        );
    }

    const available = check.balances.get(check.debitCurrency);
    if (available === undefined) {
        throw new SettlementUndecidable(
            `No balance was returned for ${check.debitCurrency}, the wallet this payout would ` +
            `debit. A missing balance is not a zero balance.`,
        );
    }

    let have: Decimal;
    let need: Decimal;
    try {
        have = new Decimal(available);
        need = new Decimal(check.debitAmount);
    } catch {
        throw new SettlementUndecidable(
            `Could not read ${check.debitCurrency} balance "${available}" or debit ` +
            `"${check.debitAmount}" as numbers.`,
        );
    }

    if (!have.isFinite() || !need.isFinite()) {
        throw new SettlementUndecidable(
            `${check.debitCurrency} balance or debit amount is not a finite number.`,
        );
    }

    const checked = {
        currency: check.debitCurrency,
        available: have.toString(),
        needed: need.toString(),
    };

    /**
     * `gte`, so a balance exactly equal to the debit uses float.
     *
     * Yellow Card applies the rate and fees AGAIN when the transaction is
     * created — the quote says so explicitly — so an exact match can still
     * come up short by the time it is submitted. That is a real risk and
     * it is accepted here rather than hidden behind a margin: a margin
     * invented in this file would be a number nobody chose, and the
     * failure it prevents is a clean INSUFFICIENT_BALANCE from Yellow
     * Card, not a lost payout.
     */
    if (have.gte(need)) {
        return {
            choice: 'float',
            reason: `${checked.currency} float covers it (${checked.available} ≥ ${checked.needed})`,
            checked,
        };
    }

    return {
        choice: 'direct',
        reason:
            `${checked.currency} float is short (${checked.available} < ${checked.needed}), ` +
            `settling in crypto instead`,
        checked,
    };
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
