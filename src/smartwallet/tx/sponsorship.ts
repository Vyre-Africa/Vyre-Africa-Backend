/**
 * Gas sponsorship: what is configured, and how much is left.
 *
 * On the surface because an exhausted allowance presents as a SIGNING
 * FAILURE, not as a billing message. A sweep that cannot pay for gas
 * strands deposits quietly, which is the same failure mode as the Kora
 * balance running dry — and that one needed watching too.
 *
 * Also the place that settles the Tron question. `chains.ts` marks Tron
 * `sponsored: false` from the documentation, which says so on three
 * separate pages. `status()` reads the account's real configuration, so it
 * is evidence rather than a reading.
 */

import { allChains, chainEntry, isSmartWalletChain, type ChainKey } from '../config/chains';
import { SmartWalletError, wrap } from '../core/errors';
import type { SponsorshipChain } from '../core/types';

/** VERIFIED against the installed .d.ts — note transactionCount is a string. */
export interface GasSponsorshipApi {
    getChains(walletChains?: string[]): Promise<Array<{
        chainId?: string;
        currentPeriod?: {
            gasAllowanceLimit?: string;
            gasUsage?: string;
            transactionCount?: string;
            endsAt?: string;
        };
        gasSponsor?: { address?: string; balance?: string | null; balanceInBaseUnits?: string | null } | null;
    }>>;
    setAllowance(walletChain: string, value: string): Promise<unknown>;
}

export interface Sponsorship {
    status(chains?: ChainKey[]): Promise<SponsorshipChain[]>;
    setAllowance(chain: ChainKey, value: string): Promise<void>;
    /** Chains configured for sponsorship, as our own keys. */
    configuredChains(): Promise<ChainKey[]>;
    /** Allowance spent past this fraction, or a dry Solana sponsor. */
    lowChains(threshold?: number): Promise<Array<{ chain: ChainKey | string; used: string; limit: string }>>;
    /**
     * Listed for sponsorship but with a zero allowance — available and
     * paying for nothing. The default state of a fresh account, and
     * indistinguishable from "ready" unless you read the number.
     */
    unfundedChains(): Promise<Array<ChainKey | string>>;
}

/** A decimal string greater than zero. Guards against Boolean("0"). */
function positive(value: string | null | undefined): boolean {
    if (value === null || value === undefined || value === '') return false;
    const n = Number(value);
    return Number.isFinite(n) && n > 0;
}

export function sponsorship(deps: { api: GasSponsorshipApi }): Sponsorship {
    const { api } = deps;

    /** WalletChain value → our key. Unknown values are kept as-is: Tatum
     *  may configure chains we do not run, and dropping them would hide
     *  them from an operator looking at the real configuration. */
    function ourKey(chainId: string | undefined): ChainKey | string {
        if (!chainId) return 'unknown';
        const match = allChains().find((c) => c.walletChain === chainId);
        return match?.key ?? chainId;
    }

    return {
        async status(chains) {
            const filter = chains?.map((c) => chainEntry(c).walletChain);
            let rows: Awaited<ReturnType<GasSponsorshipApi['getChains']>>;
            try {
                rows = await api.getChains(filter);
            } catch (err) {
                throw wrap(err, { step: 'getGasSponsorshipChains' });
            }

            return rows.map((r): SponsorshipChain => ({
                chain: ourKey(r.chainId),
                allowanceLimit: r.currentPeriod?.gasAllowanceLimit,
                used: r.currentPeriod?.gasUsage,
                transactionCount: r.currentPeriod?.transactionCount,
                periodEndsAt: r.currentPeriod?.endsAt,
                sponsorAddress: r.gasSponsor?.address,
                sponsorBalance: r.gasSponsor?.balance ?? undefined,
                // ⚠️ Numeric, not Boolean(). `Boolean("0")` is TRUE, so an
                // earlier version marked 40 chains "configured" while every
                // allowance was zero — listed and funding nothing, reported
                // as ready. A string of "0" is the normal state for a fresh
                // account, so this was not a corner case.
                listed: true,
                configured: positive(r.currentPeriod?.gasAllowanceLimit) || positive(r.gasSponsor?.balance),
            }));
        },

        async setAllowance(chain, value) {
            if (!/^\d+(\.\d+)?$/.test(value)) {
                throw new SmartWalletError('INVALID_REQUEST',
                    'An allowance is a decimal string in the chain native units.', { chain });
            }
            const entry = chainEntry(chain);
            if (!entry.sponsored) {
                // Setting an allowance on an unsponsored chain reads as
                // having solved its gas problem. It has not.
                throw new SmartWalletError('INVALID_REQUEST',
                    `${chain} is not a sponsored chain; an allowance there changes nothing. ` +
                    'The sending wallet pays its own fees.', { chain });
            }
            try {
                await api.setAllowance(entry.walletChain, value);
            } catch (err) {
                throw wrap(err, { chain, step: 'updateGasSponsorship' });
            }
        },

        async configuredChains() {
            const rows = await this.status();
            return rows
                .filter((r) => r.configured && isSmartWalletChain(String(r.chain)))
                .map((r) => r.chain as ChainKey);
        },

        async unfundedChains() {
            const rows = await this.status();
            return rows.filter((r) => r.listed && !r.configured).map((r) => r.chain);
        },

        async lowChains(threshold = 0.8) {
            const rows = await this.status();
            const low: Array<{ chain: ChainKey | string; used: string; limit: string }> = [];
            for (const r of rows) {
                if (!r.allowanceLimit || !r.used) continue;
                const limit = Number(r.allowanceLimit);
                const used = Number(r.used);
                // A zero limit is not "99% used", it is unfunded. Reported
                // by unfundedChains(), not here.
                if (!Number.isFinite(limit) || limit <= 0) continue;
                if (used / limit >= threshold) {
                    low.push({ chain: r.chain, used: r.used, limit: r.allowanceLimit });
                }
            }
            return low;
        },
    };
}

/** Wraps the SDK's custodian surface into `GasSponsorshipApi`. */
export function tatumSponsorshipApi(custodian: () => Promise<{
    getGasSponsorshipChains(options?: { query?: { chains?: string[] } }): Promise<Array<Record<string, never>>>;
    updateGasSponsorship(options: { path: { chain: string }; body: { value: string } }): Promise<unknown>;
}>): GasSponsorshipApi {
    return {
        async getChains(walletChains) {
            const c = await custodian();
            const options = walletChains?.length ? { query: { chains: walletChains } } : undefined;
            return (await c.getGasSponsorshipChains(options)) as never;
        },
        async setAllowance(walletChain, value) {
            const c = await custodian();
            return c.updateGasSponsorship({ path: { chain: walletChain }, body: { value } });
        },
    };
}
