/**
 * Sweeping a Smart Wallet into the treasury.
 *
 * ── why the old sweeps cannot do this ────────────────────────────────
 *
 * sweep.service.ts routes three ways — solanaSweep, gasPumpSweep for the
 * gas-pump chains, nonceChainSweep for the rest — and all three are built
 * on the old addressing: a derivationKey to rebuild a private key from, or
 * a gas-pump owner that pays atomically. A Smart Wallet has neither. Its key
 * exists only as two shares, one of which never leaves Tatum, so nothing can
 * reconstruct it to sign a transfer the old way.
 *
 * The replacement is one path for every chain: the Smart Wallet sender
 * signs, and the destination is the admin wallet for that same currency.
 *
 * ── the one that does not work yet, stated plainly ──────────────────
 *
 * EVM and Solana are gas-sponsored, measured — a Base send went out from a
 * wallet holding zero ETH, and the receipt read `0 ETH`. So a sweep on those
 * chains needs nothing but the token itself.
 *
 * TRON IS NOT SPONSORED. It is absent from getGasSponsorshipChains
 * entirely, and a USDT transfer burns ~6.7 TRX of the sending wallet's own
 * balance. A user's Tron wallet receives USDT and holds no TRX, so there is
 * nothing to pay with. Sweeping it requires sending TRX there first — the
 * gas pump's job, reinvented — and that is a funding decision with a cost
 * per user, not something to bury in a sweep.
 *
 * So Tron is REFUSED here, loudly, and the sweep log says why. A deposit on
 * Tron is still credited to the user; it simply stays in their wallet until
 * the TRX question is answered. Half-building it would mean a sweep that
 * fails for a reason nobody could see from the outside.
 */

import { chainEntry, isSmartWalletChain, type ChainKey } from '../config/chains';
import { SmartWalletError } from '../core/errors';
import type { SendResult } from '../core/types';

export interface SweepRequest {
    userId: string;
    chain: string;
    /** `'NATIVE'` or the token contract, as the wallet's currency resolves. */
    token: 'NATIVE' | string;
    amount: string;
    /** The admin wallet's address for this same currency. */
    treasury: string;
    /** Ours. The sender keys idempotency on it; a retry must reuse it. */
    reference: string;
    /**
     * Set once the wallet has been given native coin to pay its own fee.
     *
     * Only meaningful on an unsponsored chain. Without it the sweep is
     * refused for want of gas; with it the send goes out with sponsorship
     * explicitly OFF, because asking Tatum to sponsor a chain it does not
     * sponsor is how a send fails after the treasury has already paid.
     */
    gasFunded?: boolean;
}

export interface SweepOutcome {
    swept: boolean;
    result?: SendResult;
    /** Set when the sweep was refused rather than attempted. */
    deferred?: { reason: string; code: string };
}

export interface SweepDeps {
    send(req: {
        userId: string; chain: ChainKey; to: string;
        token: 'NATIVE' | string; amount: string; reference: string;
        sponsorGas?: boolean;
    }): Promise<SendResult>;
}

/**
 * Chains a Smart Wallet can sweep without first being funded for gas.
 *
 * Derived from the chain table's own `sponsored` flag rather than listed
 * here, so a chain whose sponsorship changes does not need this file edited
 * — and cannot be swept by accident because someone forgot to.
 */
export function canSweepWithoutGas(chain: ChainKey): boolean {
    return chainEntry(chain).sponsored;
}

export function smartWalletSweeper(deps: SweepDeps) {
    return {
        async sweep(req: SweepRequest): Promise<SweepOutcome> {
            if (!isSmartWalletChain(req.chain)) {
                throw new SmartWalletError('CHAIN_UNSUPPORTED',
                    `${req.chain} is not a Smart Wallet chain, so this wallet's funds ` +
                    'are not reachable through the Smart Wallet sender.',
                    { chain: req.chain, userId: req.userId });
            }
            const chain = req.chain as ChainKey;

            if (!req.treasury) {
                /**
                 * No destination is a refusal, never a guess.
                 *
                 * The admin wallet for this currency may not exist — every
                 * admin wallet was deleted in the purge and they are
                 * recreated by hand. Sending to a fallback address would be
                 * sending real funds somewhere nobody chose.
                 */
                throw new SmartWalletError('INVALID_REQUEST',
                    'No treasury address for this currency. The admin wallet for it ' +
                    'does not exist, and a sweep has nowhere to go. Create it before ' +
                    'sweeping; the deposit stays credited to the user meanwhile.',
                    { chain, userId: req.userId });
            }

            if (!canSweepWithoutGas(chain) && !req.gasFunded) {
                /**
                 * Deferred, not failed.
                 *
                 * The funds are safe and credited. What is missing is gas in
                 * the user's own wallet, which only a transfer from the
                 * treasury can supply — a decision with a cost per user that
                 * does not belong inside a sweep.
                 */
                return {
                    swept: false,
                    deferred: {
                        code: 'GAS_NOT_SPONSORED',
                        reason:
                            `${chain} is not gas-sponsored by Tatum, so this wallet must hold ` +
                            `${chainEntry(chain).nativeToken} before it can send. A USDT transfer ` +
                            'on Tron costs about 6.7 TRX of the sending wallet\'s own balance, ' +
                            'and it has none. The deposit is credited and stays in the user\'s ' +
                            'wallet until the wallet is funded for gas.',
                    },
                };
            }

            const result = await deps.send({
                userId: req.userId,
                chain,
                to: req.treasury,
                token: req.token,
                amount: req.amount,
                /**
                 * The caller's reference, unchanged.
                 *
                 * The sender claims it before sending and settles it after,
                 * so a BullMQ retry with the same reference is refused as a
                 * duplicate rather than sweeping twice. Generating one here
                 * would defeat that on every retry.
                 */
                reference: req.reference,
                /**
                 * Explicitly false on an unsponsored chain that we have just
                 * funded. Omitting it means "sponsored where the chain
                 * qualifies", and Tron does not — so the send would ask for
                 * something unavailable with the wallet's TRX sitting there
                 * unused.
                 */
                ...(req.gasFunded ? { sponsorGas: false } : {}),
            });

            return { swept: true, result };
        },
    };
}
