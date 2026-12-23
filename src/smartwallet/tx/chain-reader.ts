/**
 * ChainReader — reading what actually happened, from the chain.
 *
 * Both live sends on 2026-12-23 were verified by a human pasting a hash into
 * a block explorer. That is not a confirmation path, and until this file
 * existed nothing in the system could tell a transfer that moved money from
 * one that merely produced a hash.
 *
 * ── why eth_getLogs and not a bundler ────────────────────────────────
 *
 * An ERC-4337 user operation hash is not a transaction hash. Resolving it is
 * usually described as a bundler's job (`eth_getUserOperationReceipt`), which
 * would mean a second provider, a second credential, and a dependency on
 * whichever bundler Tatum happens to use.
 *
 * It is not necessary. EntryPoint emits a log for every operation it runs:
 *
 *   UserOperationEvent(
 *       bytes32 indexed userOpHash,
 *       address indexed sender,
 *       address indexed paymaster,
 *       uint256 nonce,
 *       bool    success,
 *       uint256 actualGasCost,
 *       uint256 actualGasUsed)
 *
 * The hash we hold is `topic1`, indexed, so a plain `eth_getLogs` against any
 * ordinary node finds it — and the log carries the bundle transaction hash,
 * whether the operation SUCCEEDED, what it cost, and who paid for it. One
 * call, the RPC URL we already build, no new credential.
 *
 * ── the EntryPoint address is deliberately not configured ────────────
 *
 * v0.6 and v0.7 live at different addresses, and more versions will come.
 * The event signature is identical across them, so the filter uses topic0
 * and topic1 ONLY and reads the EntryPoint from the log that answers. A new
 * version needs no change here, and there is no hardcoded address to go
 * stale. The emitting address is returned for diagnostics.
 *
 * ⚠️ The RPC URL carries the Tatum API key in its path. Nothing here logs a
 *    URL, a request or a response body. Errors name the method and the chain.
 */

import { chainEntry, namespaceFor, rpcUrl, type ChainKey } from '../config/chains';
import { SmartWalletError } from '../core/errors';
import type { ChainReader } from './confirm';

/**
 * keccak256('UserOperationEvent(bytes32,address,address,uint256,bool,uint256,uint256)')
 *
 * Derived with js-sha3 rather than copied from a reference, and asserted in
 * chain-reader.test.ts against a fresh keccak of the signature, so a typo
 * here fails a test instead of silently matching no logs forever. A filter
 * that matches nothing is indistinguishable from an operation that has not
 * landed yet — it would report `pending` for all eternity.
 */
export const USER_OPERATION_EVENT_TOPIC =
    '0x49628fd1471006c1482da88028e9ce4dbb080b815c9b0344d39e5a8e6ec1419f';

export interface JsonRpc {
    /** Returns the `result` field. Must throw on a JSON-RPC `error`. */
    call(url: string, method: string, params: unknown[]): Promise<unknown>;
}

const HEX32 = /^0x[0-9a-fA-F]{64}$/;

const hexToBigInt = (v: unknown): bigint => {
    if (typeof v !== 'string' || !v.startsWith('0x')) return 0n;
    return BigInt(v);
};

/**
 * `fetch`-based transport. Separate from the reader so tests drive the reader
 * without a network and without stubbing a global.
 */
export function fetchJsonRpc(fetchImpl?: typeof fetch): JsonRpc {
    const f = fetchImpl ?? (globalThis as { fetch?: typeof fetch }).fetch;
    return {
        async call(url, method, params) {
            if (!f) {
                throw new SmartWalletError('PROVIDER_UNAVAILABLE',
                    'No fetch implementation is available for JSON-RPC.', { method });
            }
            let res: Response;
            try {
                res = await f(url, {
                    method: 'POST',
                    headers: { 'content-type': 'application/json' },
                    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
                });
            } catch (err) {
                // The URL holds the API key, so it is named by method only.
                throw new SmartWalletError('PROVIDER_UNAVAILABLE',
                    `The RPC endpoint could not be reached for ${method}.`,
                    { method, cause: err instanceof Error ? err.message : 'unknown' });
            }
            if (!res.ok) {
                throw new SmartWalletError('PROVIDER_UNAVAILABLE',
                    `The RPC endpoint answered ${res.status} for ${method}.`,
                    { method, status: res.status });
            }
            const body = await res.json() as { result?: unknown; error?: { message?: string } };
            if (body.error) {
                throw new SmartWalletError('PROVIDER_UNAVAILABLE',
                    `The RPC endpoint rejected ${method}: ${body.error.message ?? 'no reason given'}.`,
                    { method });
            }
            return body.result;
        },
    };
}

export function evmChainReader(deps: {
    rpc: JsonRpc;
    apiKey: () => string;
    network?: 'mainnet' | 'testnet';
    /**
     * How far back to search for a UserOperationEvent, in BLOCKS.
     *
     * This was 5000, chosen as "a few hours on an L2". That was wrong by an
     * order of magnitude. Base produces a block roughly every 200ms — its own
     * explorer showed 1488 confirmations five minutes after inclusion — so
     * 5000 blocks is about SEVENTEEN MINUTES, and a 36-minute-old operation
     * was reported as not found. Block counts are not time, and they are not
     * comparable between chains: 50,000 blocks is ~2.8 hours on Base and over
     * a week on Ethereum mainnet.
     *
     * A window too short is the worst failure available here, because it is
     * indistinguishable from "not included yet" and reports `pending`
     * forever for an operation that succeeded.
     */
    lookbackBlocks?: number;
    /**
     * Chunk size for the backwards search. Providers cap `eth_getLogs`
     * ranges — 10k is the common limit — and a range over the cap is
     * REJECTED, which would surface as an error rather than silence, but
     * only after the whole search had been wasted. So the window is walked
     * newest-first in chunks and stops at the first hit.
     */
    maxRangeBlocks?: number;
    /**
     * Diagnostics only. Called once per chunk with the range being searched.
     *
     * It exists so a probe can PRINT the window instead of recomputing it.
     * The first version of confirm-probe said "not found in the lookback
     * window" without saying what the window was, which hid a default that
     * was wrong by an order of magnitude for over half an hour.
     */
    onRange?: (info: { head: bigint; from: bigint; to: bigint }) => void;
}): ChainReader {
    const { rpc, apiKey } = deps;
    const lookback = BigInt(deps.lookbackBlocks ?? 50_000);
    const chunk = BigInt(deps.maxRangeBlocks ?? 10_000);
    const url = (chain: ChainKey) => rpcUrl(chain, apiKey(), deps.network);

    const requireEvm = (chain: ChainKey, what: string) => {
        chainEntry(chain);
        if (namespaceFor(chain) !== 'eip155') {
            throw new SmartWalletError('CHAIN_UNSUPPORTED',
                `${what} is only implemented for EVM chains, and ${chain} is not one. ` +
                'Solana and Tron need readers of their own; neither is built, and ' +
                'answering from this one would be answering about the wrong chain.',
                { chain });
        }
    };

    return {
        async transactionStatus(chain, txHash) {
            requireEvm(chain, 'transactionStatus');
            if (!HEX32.test(txHash)) {
                throw new SmartWalletError('INVALID_REQUEST',
                    'A transaction hash must be 32 bytes of hex.', { chain });
            }
            const receipt = await rpc.call(url(chain), 'eth_getTransactionReceipt', [txHash]) as {
                status?: string; blockNumber?: string;
            } | null;

            /**
             * No receipt is NOT absence. The transaction may be in the
             * mempool, or the node may be behind. `definitelyAbsent` is left
             * unset on purpose, so confirm() answers `pending` and never
             * `dropped` — a caller that waits recovers, a caller that
             * re-sends pays twice.
             */
            if (!receipt) return { found: false };

            // status 0x0 means mined AND reverted. Found, and terminal.
            if (receipt.status === '0x0') return { found: true, reverted: true };

            const mined = hexToBigInt(receipt.blockNumber);
            const head = hexToBigInt(await rpc.call(url(chain), 'eth_blockNumber', []));
            const confirmations = head >= mined ? Number(head - mined) + 1 : 1;
            return { found: true, confirmations };
        },

        async resolveUserOperation(chain, userOpHash) {
            requireEvm(chain, 'resolveUserOperation');
            if (!HEX32.test(userOpHash)) {
                throw new SmartWalletError('INVALID_REQUEST',
                    'A user operation hash must be 32 bytes of hex.', { chain });
            }

            const head = hexToBigInt(await rpc.call(url(chain), 'eth_blockNumber', []));
            const floor = head > lookback ? head - lookback : 0n;

            /**
             * Newest chunk first. A recently submitted operation is found on
             * the first call, which is the production case; an older one
             * costs more calls rather than being missed.
             */
            let log: { transactionHash?: string; data?: string; topics?: string[] } | undefined;
            for (let to = head; to >= floor && !log; to -= chunk + 1n) {
                const from = to > floor + chunk ? to - chunk : floor;
                const logs = await rpc.call(url(chain), 'eth_getLogs', [{
                    fromBlock: '0x' + from.toString(16),
                    toBlock: '0x' + to.toString(16),
                    // No `address`: see the header. Any EntryPoint version answers.
                    topics: [USER_OPERATION_EVENT_TOPIC, userOpHash],
                }]) as Array<{ transactionHash?: string; data?: string; topics?: string[] }> | null;
                deps.onRange?.({ head, from, to });
                if (logs && logs.length > 0) log = logs[0];
                if (from === floor) break;
            }

            if (!log) return null;
            if (!log?.transactionHash) {
                throw new SmartWalletError('PROVIDER_UNAVAILABLE',
                    'A UserOperationEvent was found with no transaction hash on it, ' +
                    'which should not be possible. Treating it as unresolved would ' +
                    'poll forever, so it is an error.', { chain });
            }

            /**
             * Non-indexed args, ABI-encoded, one 32-byte word each, in order:
             *   word0 nonce · word1 success · word2 actualGasCost · word3 actualGasUsed
             *
             * So `success` is bytes 32..64, i.e. hex characters 66..130 after
             * the leading `0x`. Anything non-zero is true.
             */
            const data = typeof log.data === 'string' ? log.data.replace(/^0x/, '') : '';
            if (data.length < 128) {
                throw new SmartWalletError('PROVIDER_UNAVAILABLE',
                    `A UserOperationEvent carried ${data.length / 2} bytes of data, ` +
                    'too few to hold its success flag. Reading it as a success would ' +
                    'report a transfer that may never have happened.', { chain });
            }
            const success = BigInt('0x' + data.slice(64, 128)) !== 0n;
            return { txHash: log.transactionHash, success };
        },
    };
}
