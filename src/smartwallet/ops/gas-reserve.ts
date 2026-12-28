/**
 * How much gas has the treasury got, and how long will it last?
 *
 * The TRX that funds Tron sweeps sits at the treasury's namespace address
 * with no wallet row, no virtual account and no ledger entry — deliberately,
 * because gas is an operating expense and not an asset held for anyone. The
 * cost of that choice is that nothing in the system would ever mention it
 * running out. Sweeps would simply start failing.
 *
 * So the balance is read from the chain, and expressed in the unit that
 * actually tells you something: SWEEPS REMAINING. "41.2 TRX" needs arithmetic
 * and a memory of what a sweep costs; "3 sweeps left" does not.
 *
 * ── Only unsponsored chains matter ───────────────────────────────────
 * On EVM, Tatum's paymaster pays — measured live, a Base send from a wallet
 * holding zero ETH cost 0 ETH. So the treasury needs no ETH, no MATIC and no
 * reserve on any of the six EVM chains. Today this question has exactly one
 * answer, Tron, and the code says so by asking the chain table rather than
 * hardcoding it.
 */

import { allChains, chainEntry, type ChainKey } from '../config/chains';

export type ReserveStatus = 'ok' | 'low' | 'critical' | 'empty' | 'unknown';

export interface GasReserve {
    chain: ChainKey;
    /** `'TRX'`, `'ETH'` — the coin the fee is paid in. */
    native: string;
    address: string;
    /** Whole coins, or null when the balance could not be read. */
    balance: number | null;
    /** What one sweep is budgeted to cost, from GAS_PRELOAD_<CHAIN>. */
    perSweep: number;
    /** Floor of balance / perSweep, or null when the balance is unknown. */
    sweepsRemaining: number | null;
    status: ReserveStatus;
    /** One line fit to print or log. */
    summary: string;
}

/** Below this many sweeps, say so loudly. */
export const CRITICAL_SWEEPS = 1;
/** Below this many, mention it. */
export const LOW_SWEEPS = 5;

/**
 * `balance` is passed in rather than fetched, so this is testable without a
 * network and so the caller owns the retry and timeout policy. `null` means
 * UNREADABLE, which is not zero: treating an unreachable node as an empty
 * treasury would stop sweeps that had every reason to succeed.
 */
export function gasReserve(args: {
    chain: ChainKey;
    address: string;
    balance: number | null;
    perSweep: number;
}): GasReserve {
    const { chain, address, balance, perSweep } = args;
    const native = chainEntry(chain).nativeToken;

    if (balance === null || !Number.isFinite(balance)) {
        return {
            chain, native, address, balance: null, perSweep,
            sweepsRemaining: null,
            status: 'unknown',
            summary: `${chain}: ${native} balance could not be read at ${address}. Not treated as empty.`,
        };
    }

    // A budget of zero would divide to Infinity and report an endless
    // reserve, which is the most dangerous wrong answer available here.
    const sweepsRemaining = perSweep > 0 ? Math.floor(balance / perSweep) : null;

    const status: ReserveStatus =
        balance <= 0 ? 'empty'
        : sweepsRemaining === null ? 'unknown'
        : sweepsRemaining < CRITICAL_SWEEPS ? 'critical'
        : sweepsRemaining < LOW_SWEEPS ? 'low'
        : 'ok';

    const summary =
        status === 'empty'
            ? `${chain}: OUT OF GAS. 0 ${native} at ${address}. Sweeps will fail until it is funded.`
        : status === 'critical'
            ? `${chain}: ${balance} ${native} — under one sweep. Fund it now.`
        : status === 'unknown'
            ? `${chain}: ${balance} ${native}, but GAS_PRELOAD_${chain} is not a usable budget.`
        : status === 'low'
            ? `${chain}: ${balance} ${native} — about ${sweepsRemaining} sweeps left.`
            : `${chain}: ${balance} ${native} — about ${sweepsRemaining} sweeps left.`;

    return { chain, native, address, balance, perSweep, sweepsRemaining, status, summary };
}

/**
 * Chains where the treasury pays its own gas, so a reserve exists at all.
 *
 * Read off the real table rather than listed here, so that sponsorship
 * changing at Tatum — a chain gained, or one lost — shows up as a reserve
 * appearing or disappearing, not as sweeps failing for want of gas nobody
 * was watching for.
 */
export function chainsNeedingReserve(): ChainKey[] {
    return allChains().filter((e) => !e.sponsored).map((e) => e.key);
}

/**
 * Does this reserve justify refusing to start a sweep?
 *
 * Only `empty`. A critical reserve still has enough for the transfer in front
 * of us, and refusing it would strand funds in a user's wallet to protect a
 * threshold. `unknown` proceeds too — the send is the better test of whether
 * the money is there than a balance read that just failed.
 */
export function blocksSweep(reserve: GasReserve): boolean {
    return reserve.status === 'empty';
}
