import 'dotenv/config';
/* eslint-disable no-console */
/**
 * Resolve a hash against the real chain.
 *
 *   npx ts-node src/smartwallet/scripts/confirm-probe.ts \
 *     BASE 0x39d1b1bc... --userop --mainnet
 *
 *   npx ts-node src/smartwallet/scripts/confirm-probe.ts \
 *     BASE 0x93275be6... --mainnet
 *
 * READ-ONLY. It signs nothing, sends nothing and needs no share. The only
 * secret involved is the Tatum API key inside the RPC URL, which is never
 * printed.
 *
 * This exists because both live sends on 2026-12-23 were verified by a human
 * pasting a hash into a block explorer, which is not a confirmation path.
 * Pointing this at those same two hashes is how we know the automated path
 * agrees with what the explorer said.
 */
import { chainEntry, isSmartWalletChain, namespaceFor, type ChainKey } from '../config/chains';
import { confirmer } from '../tx/confirm';
import { evmChainReader, fetchJsonRpc, USER_OPERATION_EVENT_TOPIC } from '../tx/chain-reader';
import { classify, SmartWalletError } from '../core/errors';
import { tatumApiKey } from '../core/sdk';
import { nodeProcess } from '../core/env';

declare const console: { log(...a: unknown[]): void };

const argv = nodeProcess.argv.slice(2);
const flag = (name: string) => argv.includes(`--${name}`);
const positional = argv.filter((a) => !a.startsWith('--'));

const RULE = '─'.repeat(72);

async function main() {
    const [chainArg, hash] = positional;
    const isUserOp = flag('userop');
    const network = flag('mainnet') ? 'mainnet' : 'testnet';

    if (!chainArg || !hash) {
        console.log(RULE);
        console.log('CONFIRM PROBE — read-only');
        console.log(RULE);
        console.log('  usage: confirm-probe.ts <CHAIN> <HASH> [--userop] [--mainnet]');
        console.log();
        console.log('  --userop   the hash is a USER OPERATION hash, not a transaction');
        console.log('             hash. On an account-abstracted EVM client, sendAssets');
        console.log('             returns this, and a block explorer will not find it as');
        console.log('             a transaction.');
        console.log('  --mainnet  read mainnet rather than testnet.');
        console.log('  --lookback=N  how many blocks back to search. Default 50000,');
        console.log('             which is ~2.8 hours on Base and over a week on');
        console.log('             Ethereum. Blocks are not time and do not compare');
        console.log('             across chains.');
        console.log();
        console.log('  Only EVM chains are implemented. Tron and Solana need readers of');
        console.log('  their own and have none, so they are refused rather than guessed at.');
        nodeProcess.exit(1);
        return;
    }

    const chain = chainArg.toUpperCase();
    if (!isSmartWalletChain(chain)) {
        console.log(`  ✗ ${chain} is not a Smart Wallet chain.`);
        nodeProcess.exit(1);
        return;
    }
    const entry = chainEntry(chain as ChainKey);
    /**
     * tatumApiKey(), NOT a second env lookup.
     *
     * The first version of this read env('TATUM_API_KEY') directly and
     * reported the key as unset on an account where every other probe
     * works — because the real name is TATUM_LIVE_KEY and sdk.ts already
     * accepts either via envAny(). One resolver, one place, already
     * written. This probe duplicated it and got it wrong on the first run.
     */
    let apiKey: string;
    try {
        apiKey = tatumApiKey();
    } catch (err) {
        console.log(`  ✗ ${(err as Error).message}`);
        nodeProcess.exit(1);
        return;
    }

    console.log(RULE);
    console.log('CONFIRM PROBE — read-only');
    console.log(RULE);
    console.log(`  chain       ${entry.key}  (${namespaceFor(entry.key)}:${network})`);
    console.log(`  hash        ${hash}`);
    console.log(`  kind        ${isUserOp ? 'userOperation' : 'transaction'}`);
    console.log();

    if (namespaceFor(entry.key) !== 'eip155') {
        console.log(`  ✗ ${entry.key} has no reader.`);
        console.log('    Only EVM is implemented. A Tron transaction that ran out of energy');
        console.log('    is CONFIRMED and FAILED at the same time, and this probe would have');
        console.log('    to ask TronGrid to tell the difference. It does not, so it says so');
        console.log('    rather than reporting a hash as healthy.');
        nodeProcess.exit(1);
        return;
    }

    const lookbackArg = argv.find((a) => a.startsWith('--lookback='));
    const lookbackBlocks = lookbackArg ? Number(lookbackArg.split('=')[1]) : undefined;

    const searched: Array<{ head: bigint; from: bigint; to: bigint }> = [];
    const reader = evmChainReader({
        rpc: fetchJsonRpc(), apiKey: () => apiKey, network, lookbackBlocks,
        onRange: (info) => searched.push(info),
    });

    try {
        if (isUserOp) {
            console.log('  resolving the user operation…');
            console.log(`    filter topic0 ${USER_OPERATION_EVENT_TOPIC}`);
            console.log('           topic1 the hash above');
            console.log('           address NONE — any EntryPoint version answers');
            console.log();

            const resolved = await reader.resolveUserOperation(entry.key, hash);
            const window = searched.length
                ? { head: searched[0].head, lowest: searched[searched.length - 1].from }
                : null;
            if (window) {
                console.log(`    head block  ${window.head}`);
                console.log(`    searched    ${window.lowest} … ${window.head}`);
                console.log(`                ${window.head - window.lowest} blocks in ${searched.length} call(s)`);
                console.log();
            }
            if (!resolved) {
                console.log('  … no UserOperationEvent in that range.');
                console.log();
                console.log('    Three things look like this and only the block numbers above');
                console.log('    tell them apart:');
                console.log('      · the bundler has not included it yet — normal for seconds');
                console.log('      · it landed BELOW the range — widen it, --lookback=200000');
                console.log('      · the operation does not exist on this chain or network');
                console.log();
                console.log('    It is NOT evidence the operation failed. If you know the block');
                console.log('    it landed in, check it against the range above before anything');
                console.log('    else: a window too short reports pending forever.');
                nodeProcess.exit(0);
                return;
            }
            console.log(`  ✓ resolved`);
            console.log(`    bundle tx  ${resolved.txHash}`);
            console.log(`    success    ${resolved.success}`);
            console.log();
            if (!resolved.success) {
                console.log('  ⚠️  THE OPERATION REVERTED.');
                console.log('      The bundle transaction above will look like a clean success');
                console.log('      on a block explorer, because the bundler is paid either way.');
                console.log('      The transfer did not happen. Do not retry this reference —');
                console.log('      the operation consumed its nonce.');
                console.log(RULE);
                nodeProcess.exit(0);
                return;
            }
        }

        const c = confirmer({ reader });
        const result = await c.confirm({
            chain: entry.key, hash, hashKind: isUserOp ? 'userOperation' : 'transaction',
            maxAttempts: 3, intervalMs: 2000,
        });

        console.log(`  status      ${result.status}`);
        console.log(`  txHash      ${result.txHash ?? '(unresolved)'}`);
        console.log(`  attempts    ${result.attempts}`);
        console.log();
        switch (result.status) {
            case 'confirmed':
                console.log('  ✓ on chain and successful.');
                break;
            case 'reverted':
                console.log('  ⚠️  ON CHAIN AND FAILED. The hash is real and the money did not');
                console.log('      move. This is what a Tron out-of-energy transfer and a');
                console.log('      reverted user operation have in common, and why a hash on');
                console.log('      its own was never evidence of anything.');
                break;
            case 'pending':
                console.log('  … not confirmed yet, and NOT known to be absent. Pending is the');
                console.log('    deliberate answer when the chain could not be asked: a caller');
                console.log('    that waits recovers, a caller that re-sends pays twice.');
                break;
            case 'dropped':
                console.log('  ✗ the chain is past where this could be included.');
                break;
        }
    } catch (err) {
        const code = classify(err);
        const detail = err instanceof SmartWalletError
            ? JSON.stringify(err.meta ?? {}) : (err as Error).message;
        console.log(`  ✗ ${code}`);
        console.log(`    ${err instanceof SmartWalletError ? err.message : detail}`);
        if (err instanceof SmartWalletError && err.meta) {
            console.log(`    meta ${JSON.stringify(err.meta)}`);
        }
        nodeProcess.exit(1);
        return;
    }
    console.log(RULE);
}

void main();
