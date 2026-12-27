/**
 * ═══════════════════════════════════════════════════════════════════════
 *  Confirmation, and the bug it replaces
 * ═══════════════════════════════════════════════════════════════════════
 *
 * Replaces `waitForConfirmation` and `isTxDropped` in sweep.service.ts.
 * Both have the same defect, and it is the expensive kind.
 *
 *     // sweep.service.ts:515
 *     } catch { return true }   // "not found" means dropped
 *
 * A rate limit, a timeout, a bad gateway and a node that has not caught up
 * are all indistinguishable from "not found" there — and the sweep path
 * reacts to `dropped` by re-sending. So a slow RPC response produces a
 * second transfer of the same funds.
 *
 * Under sponsorship it gets worse: the hash handed in may be a USER
 * OPERATION hash, which is never on chain under that name, so every
 * lookup fails and every sponsored sweep looks dropped.
 *
 * Two changes follow:
 *
 *   1. Three states, not a boolean. `pending` is a real answer, and it is
 *      the answer whenever we do not know.
 *   2. `dropped` requires a POSITIVE finding — the chain has moved past
 *      the point where this transaction could still be included. An error
 *      never produces it.
 */

import { chainEntry, type ChainKey } from '../config/chains';
import { classify, SmartWalletError } from '../core/errors';
import type { ConfirmResult, ConfirmStatus } from '../core/types';

export interface ChainReader {
    /**
     * Confirmation state of an ONCHAIN transaction hash.
     *
     * Must distinguish "the chain says this is not there" from "I could not
     * ask". Implementations throw on the latter — this module turns a
     * throw into `pending`, never into `dropped`.
     */
    transactionStatus(chain: ChainKey, txHash: string): Promise<{
        found: boolean;
        confirmations?: number;
        /** True only when the chain is past where this could be included. */
        definitelyAbsent?: boolean;
        /**
         * The transaction is ON CHAIN and FAILED. Terminal, and not the same
         * as absent: an EVM receipt with status 0x0, or a Tron transaction
         * that ran out of energy. Both carry a real, lookup-able hash.
         */
        reverted?: boolean;
    }>;

    /**
     * Resolve a user operation hash to its onchain transaction hash AND
     * whether the operation itself succeeded.
     *
     * Null while the bundler has not included it yet — normal for several
     * seconds and NOT a failure.
     *
     * `success` is not optional and must not be inferred from the bundle
     * transaction's receipt. A reverted operation sits inside a bundle that
     * succeeded, so the receipt says success and the money never moved.
     * Only EntryPoint's UserOperationEvent knows the difference.
     */
    resolveUserOperation(chain: ChainKey, userOpHash: string): Promise<
        { txHash: string; success: boolean } | null
    >;
}

export interface Confirmer {
    confirm(args: {
        chain: ChainKey;
        hash: string;
        hashKind: 'transaction' | 'userOperation';
        maxAttempts?: number;
        intervalMs?: number;
        minConfirmations?: number;
    }): Promise<ConfirmResult>;
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

export function confirmer(deps: {
    reader: ChainReader;
    /** Injected so tests do not wait. */
    wait?: (ms: number) => Promise<void>;
}): Confirmer {
    const { reader } = deps;
    const wait = deps.wait ?? sleep;

    return {
        async confirm({
            chain, hash, hashKind,
            maxAttempts = 20,
            intervalMs = 3000,
            minConfirmations = 1,
        }) {
            if (!hash) throw new SmartWalletError('INVALID_REQUEST', 'A hash is required.', { chain });
            chainEntry(chain); // CHAIN_UNSUPPORTED before any polling

            let txHash: string | undefined = hashKind === 'transaction' ? hash : undefined;
            let attempts = 0;
            let sawDefiniteAbsence = false;

            while (attempts < maxAttempts) {
                attempts += 1;

                // ── resolve a userOp first ───────────────────────────
                // Until this succeeds there is no onchain hash to look up,
                // and asking for one would be the exact mistake.
                if (!txHash) {
                    try {
                        const resolved = await reader.resolveUserOperation(chain, hash);
                        if (resolved) {
                            /**
                             * Answer from the OPERATION, not the bundle. The
                             * bundle transaction below will read as a clean
                             * success even when this flag is false, which is
                             * precisely why the flag exists.
                             */
                            if (!resolved.success) {
                                return { status: 'reverted', txHash: resolved.txHash, attempts };
                            }
                            txHash = resolved.txHash;
                        }
                    } catch {
                        // Could not ask. Not an absence.
                    }
                    if (!txHash) {
                        if (attempts < maxAttempts) await wait(intervalMs);
                        continue;
                    }
                }

                try {
                    const status = await reader.transactionStatus(chain, txHash);
                    // Checked BEFORE `found`: a reverted transaction is found.
                    if (status.reverted) {
                        return { status: 'reverted', txHash, attempts };
                    }
                    if (status.found && (status.confirmations ?? 1) >= minConfirmations) {
                        return { status: 'confirmed', txHash, attempts };
                    }
                    // A positive finding, and the ONLY route to 'dropped'.
                    if (status.definitelyAbsent) {
                        sawDefiniteAbsence = true;
                        break;
                    }
                } catch {
                    /**
                     * The old code returned `true` here, meaning dropped.
                     * We fall through to another attempt and, if attempts
                     * run out, answer `pending`. A sweep that waits is
                     * recoverable; a sweep that re-sends is not.
                     */
                }

                if (attempts < maxAttempts) await wait(intervalMs);
            }

            const status: ConfirmStatus = sawDefiniteAbsence ? 'dropped' : 'pending';
            return { status, txHash, attempts };
        },
    };
}

/**
 * The old boolean contract, for `compat/sweep.ts`.
 *
 * Returns false where the previous implementation returned true on error.
 * That is the safer direction: a false `false` delays a sweep by one
 * cycle, a false `true` sends the money twice.
 */
export async function isDroppedCompat(
    confirm: Confirmer,
    args: { chain: ChainKey; hash: string; hashKind: 'transaction' | 'userOperation' },
): Promise<boolean> {
    try {
        const r = await confirm.confirm({ ...args, maxAttempts: 1, intervalMs: 0 });
        return r.status === 'dropped';
    } catch (err) {
        // Even a thrown classification failure must not read as dropped.
        void classify(err);
        return false;
    }
}
