import 'dotenv/config';
/* eslint-disable no-console */
/**
 * ChainReader, against a fake JSON-RPC. No network.
 *
 * The behaviour this file exists to pin is a single sentence: A HASH IS NOT
 * EVIDENCE THE MONEY MOVED.
 *
 * Both live sends on 2026-12-23 produced a real hash. On TRON the first one
 * had run out of energy and moved nothing. On BASE the operation could have
 * reverted inside a bundle transaction that succeeded, and the receipt would
 * have read clean. Every test below is some version of that.
 */
import { keccak256 } from 'js-sha3';
import { confirmer } from '../tx/confirm';
import { evmChainReader, USER_OPERATION_EVENT_TOPIC, type JsonRpc } from '../tx/chain-reader';
import { SmartWalletError } from '../core/errors';
import { nodeProcess } from '../core/env';

declare const console: { log(...a: unknown[]): void };

let pass = 0, fail = 0;
const t = (name: string, got: unknown, want: unknown) => {
    const ok = JSON.stringify(got) === JSON.stringify(want);
    ok ? pass++ : fail++;
    console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${ok ? '' : `  got=${JSON.stringify(got)} want=${JSON.stringify(want)}`}`);
};
const refuses = async (name: string, fn: () => unknown, needle: string) => {
    try {
        await fn();
        fail++;
        console.log(`FAIL ${name}  (did not throw)`);
    } catch (e) {
        const msg = e instanceof SmartWalletError ? `${e.code} ${e.message}` : (e as Error).message;
        const ok = msg.includes(needle);
        ok ? pass++ : fail++;
        console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${ok ? '' : `  got=${msg.slice(0, 110)}`}`);
    }
};

const OP_HASH = '0x39d1b1bc95ea659bd07da3c96b101c3c36e20402aed046efc235aa9ff08fb1ba';
const TX_HASH = '0x93275be67f52e6030dbbe6c5e61d5840163bb32748e9557202f17ae6e3f527bd';
const word = (n: bigint) => n.toString(16).padStart(64, '0');

/** nonce · success · actualGasCost · actualGasUsed */
const eventData = (success: boolean) =>
    '0x' + word(7n) + word(success ? 1n : 0n) + word(0n) + word(123456n);

function fakeRpc(handlers: Record<string, unknown>, seen?: string[]): JsonRpc {
    return {
        async call(_url, method, params) {
            seen?.push(method);
            if (!(method in handlers)) throw new Error(`unstubbed ${method}`);
            const h = handlers[method];
            return typeof h === 'function' ? (h as (p: unknown[]) => unknown)(params) : h;
        },
    };
}

const reader = (handlers: Record<string, unknown>, seen?: string[]) =>
    evmChainReader({ rpc: fakeRpc(handlers, seen), apiKey: () => 'APIKEY' });

async function main() {
    /* ── the topic must be derived, not trusted ─────────────────────── */
    {
        /**
         * A wrong topic matches no logs, and no logs is indistinguishable
         * from "the bundler has not included it yet" — so a typo here would
         * report `pending` forever instead of failing. Derived fresh.
         */
        const sig = 'UserOperationEvent(bytes32,address,address,uint256,bool,uint256,uint256)';
        t('the event topic is the keccak of the signature',
          USER_OPERATION_EVENT_TOPIC, '0x' + keccak256(sig));
    }

    /* ── resolving a user operation ─────────────────────────────────── */
    {
        const seen: string[] = [];
        const r = reader({
            eth_blockNumber: '0x' + (74023902 + 10).toString(16),
            eth_getLogs: [{ transactionHash: TX_HASH, data: eventData(true), topics: [USER_OPERATION_EVENT_TOPIC, OP_HASH] }],
        }, seen);
        t('a successful operation resolves to its bundle hash',
          await r.resolveUserOperation('BASE', OP_HASH), { txHash: TX_HASH, success: true });
        t('and it asks for the head block to bound the range',
          seen.includes('eth_blockNumber'), true);
    }
    {
        const r = reader({ eth_blockNumber: '0x100', eth_getLogs: [] });
        t('no log yet is null, not a failure', await r.resolveUserOperation('BASE', OP_HASH), null);
    }
    {
        const r = reader({ eth_blockNumber: '0x100', eth_getLogs: null });
        t('a null log array is also null', await r.resolveUserOperation('BASE', OP_HASH), null);
    }

    /* ── THE one that matters ───────────────────────────────────────── */
    {
        /**
         * A reverted operation inside a bundle transaction that succeeded.
         * The receipt below is deliberately a CLEAN SUCCESS — status 0x1,
         * confirmed — because that is exactly what the chain returns for the
         * bundle. Anything that answers from the receipt reports `confirmed`
         * for a transfer that never happened.
         */
        const r = reader({
            eth_blockNumber: '0x' + (74023902 + 50).toString(16),
            eth_getLogs: [{ transactionHash: TX_HASH, data: eventData(false), topics: [] }],
            eth_getTransactionReceipt: { status: '0x1', blockNumber: '0x' + (74023902).toString(16) },
        });
        t('a reverted operation still resolves to a hash',
          (await r.resolveUserOperation('BASE', OP_HASH))?.txHash, TX_HASH);
        t('but reports success false',
          (await r.resolveUserOperation('BASE', OP_HASH))?.success, false);

        const c = confirmer({ reader: r, wait: async () => {} });
        const got = await c.confirm({ chain: 'BASE', hash: OP_HASH, hashKind: 'userOperation' });
        t('and confirm() answers reverted, NOT confirmed', got.status, 'reverted');
        t('with the onchain hash, so it can be looked up', got.txHash, TX_HASH);
        t('on the first attempt — reverted is terminal, not retried', got.attempts, 1);
    }
    {
        // The same path when it genuinely worked.
        const r = reader({
            eth_blockNumber: '0x' + (74023902 + 3).toString(16),
            eth_getLogs: [{ transactionHash: TX_HASH, data: eventData(true), topics: [] }],
            eth_getTransactionReceipt: { status: '0x1', blockNumber: '0x' + (74023902).toString(16) },
        });
        const c = confirmer({ reader: r, wait: async () => {} });
        const got = await c.confirm({ chain: 'BASE', hash: OP_HASH, hashKind: 'userOperation' });
        t('a successful operation confirms', got.status, 'confirmed');
        t('and reports the bundle hash', got.txHash, TX_HASH);
    }

    /* ── a plain transaction can revert too ─────────────────────────── */
    {
        const r = reader({ eth_getTransactionReceipt: { status: '0x0', blockNumber: '0x10' } });
        t('status 0x0 is found AND reverted',
          await r.transactionStatus('BASE', TX_HASH), { found: true, reverted: true });

        const c = confirmer({ reader: r, wait: async () => {} });
        const got = await c.confirm({ chain: 'BASE', hash: TX_HASH, hashKind: 'transaction' });
        t('confirm() calls that reverted, not confirmed', got.status, 'reverted');
    }
    {
        const r = reader({
            eth_getTransactionReceipt: { status: '0x1', blockNumber: '0x64' },
            eth_blockNumber: '0x67',
        });
        t('confirmations count the mined block itself',
          await r.transactionStatus('BASE', TX_HASH), { found: true, confirmations: 4 });
    }
    {
        /**
         * No receipt must NOT become `dropped`. A caller that waits recovers;
         * a caller that re-sends pays twice. This is the same rule as
         * isDroppedCompat, which replaced `catch { return true }`.
         */
        const r = reader({ eth_getTransactionReceipt: null });
        const s = await r.transactionStatus('BASE', TX_HASH);
        t('a missing receipt is not found', s.found, false);
        t('and NEVER definitelyAbsent', s.definitelyAbsent, undefined);

        const c = confirmer({ reader: r, wait: async () => {} });
        const got = await c.confirm({ chain: 'BASE', hash: TX_HASH, hashKind: 'transaction', maxAttempts: 2 });
        t('so confirm() answers pending, not dropped', got.status, 'pending');
    }

    /* ── refusals ───────────────────────────────────────────────────── */
    {
        const r = reader({ eth_blockNumber: '0x100', eth_getLogs: [] });
        await refuses('tron is refused rather than answered about',
            () => r.resolveUserOperation('TRON', OP_HASH), 'CHAIN_UNSUPPORTED');
        await refuses('solana too',
            () => r.transactionStatus('SOLANA', TX_HASH), 'CHAIN_UNSUPPORTED');
        await refuses('a short hash is refused',
            () => r.transactionStatus('BASE', '0xabc'), 'INVALID_REQUEST');
        await refuses('a non-hex operation hash is refused',
            () => r.resolveUserOperation('BASE', '0x' + 'z'.repeat(64)), 'INVALID_REQUEST');
    }
    {
        /**
         * Truncated event data must throw. Reading a missing success flag as
         * `false` would invent a revert; reading it as `true` would report a
         * transfer that may never have happened. Neither is an answer.
         */
        const r = reader({
            eth_blockNumber: '0x100',
            eth_getLogs: [{ transactionHash: TX_HASH, data: '0x' + word(7n), topics: [] }],
        });
        await refuses('truncated event data is an error, not a guess',
            () => r.resolveUserOperation('BASE', OP_HASH), 'too few to hold its success flag');
    }
    {
        const r = reader({
            eth_blockNumber: '0x100',
            eth_getLogs: [{ data: eventData(true), topics: [] }],
        });
        await refuses('a log with no transaction hash is an error, not pending',
            () => r.resolveUserOperation('BASE', OP_HASH), 'no transaction hash');
    }

    /* ── the filter itself ──────────────────────────────────────────── */
    {
        let captured: Record<string, unknown> | undefined;
        const r = evmChainReader({
            rpc: {
                async call(_u, method, params) {
                    if (method === 'eth_blockNumber') return '0x' + (10_000).toString(16);
                    captured = (params as Array<Record<string, unknown>>)[0];
                    return [];
                },
            },
            apiKey: () => 'APIKEY',
            lookbackBlocks: 5000,
        });
        await r.resolveUserOperation('BASE', OP_HASH);
        t('filters on the event topic and the op hash',
          captured?.topics, [USER_OPERATION_EVENT_TOPIC, OP_HASH]);
        t('and pins NO contract address, so any EntryPoint version answers',
          'address' in (captured ?? {}), false);
        t('bounded by the lookback window', captured?.fromBlock, '0x' + (5000).toString(16));
    }
    {
        // A chain younger than the lookback must not ask for block -4000.
        let from: unknown;
        const r = evmChainReader({
            rpc: {
                async call(_u, method, params) {
                    if (method === 'eth_blockNumber') return '0x3e8'; // 1000
                    from = (params as Array<Record<string, unknown>>)[0].fromBlock;
                    return [];
                },
            },
            apiKey: () => 'APIKEY',
            lookbackBlocks: 5000,
        });
        await r.resolveUserOperation('BASE', OP_HASH);
        t('a short chain clamps to block 0', from, '0x0');
    }

    /* ── the window that was wrong by an order of magnitude ─────────── */
    {
        /**
         * 5000 blocks was chosen as "a few hours on an L2". Base makes a
         * block every ~200ms, so it was seventeen minutes, and a real
         * 36-minute-old operation came back not found. The search now walks
         * backwards in chunks, and these pin that it reaches past one chunk
         * and stops once it finds something.
         */
        const ranges: Array<[string, string]> = [];
        const r = evmChainReader({
            rpc: {
                async call(_u, method, params) {
                    if (method === 'eth_blockNumber') return '0x' + (100_000).toString(16);
                    const f = (params as Array<Record<string, string>>)[0];
                    ranges.push([f.fromBlock, f.toBlock]);
                    // Only the third chunk back holds it.
                    return ranges.length === 3
                        ? [{ transactionHash: TX_HASH, data: eventData(true), topics: [] }]
                        : [];
                },
            },
            apiKey: () => 'APIKEY',
            lookbackBlocks: 50_000,
            maxRangeBlocks: 10_000,
        });
        const got = await r.resolveUserOperation('BASE', OP_HASH);
        t('an older operation is still found', got, { txHash: TX_HASH, success: true });
        t('after walking back three chunks', ranges.length, 3);
        t('newest chunk first', ranges[0][1], '0x' + (100_000).toString(16));
        t('and each chunk is below the last',
          BigInt(ranges[1][1]) < BigInt(ranges[0][0]), true);
        t('stopping at the hit rather than exhausting the window',
          ranges.length < 5, true);
    }
    {
        // The window must not run past its floor.
        const ranges: string[] = [];
        const r = evmChainReader({
            rpc: {
                async call(_u, method, params) {
                    if (method === 'eth_blockNumber') return '0x' + (100_000).toString(16);
                    ranges.push((params as Array<Record<string, string>>)[0].fromBlock);
                    return [];
                },
            },
            apiKey: () => 'APIKEY',
            lookbackBlocks: 25_000,
            maxRangeBlocks: 10_000,
        });
        t('an absent operation is null, not an error',
          await r.resolveUserOperation('BASE', OP_HASH), null);
        // String(), not BigInt: the comparison helper uses JSON.stringify,
        // which throws on a BigInt rather than comparing it.
        t('and the search stopped at the floor',
          String(BigInt(ranges[ranges.length - 1])), '75000');
    }
    {
        // onRange exists so a probe prints the window instead of recomputing it.
        const seen: Array<{ head: bigint; from: bigint; to: bigint }> = [];
        const r = evmChainReader({
            rpc: {
                async call(_u, method) {
                    if (method === 'eth_blockNumber') return '0x' + (20_000).toString(16);
                    return [];
                },
            },
            apiKey: () => 'APIKEY',
            lookbackBlocks: 10_000,
            maxRangeBlocks: 10_000,
            onRange: (i) => seen.push(i),
        });
        await r.resolveUserOperation('BASE', OP_HASH);
        t('onRange reports the head', String(seen[0]?.head), '20000');
        t('and the range actually searched',
          [String(seen[0]?.from), String(seen[0]?.to)], ['10000', '20000']);
    }

    console.log(`\n${pass} passed, ${fail} failed`);
    if (fail) nodeProcess.exit(1);
}

void main();
