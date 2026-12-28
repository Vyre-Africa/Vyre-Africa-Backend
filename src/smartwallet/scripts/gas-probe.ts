import 'dotenv/config';
/* eslint-disable no-console */
/**
 * What is in the treasury's gas tank, and how long will it last?
 *
 *   npx ts-node src/smartwallet/scripts/gas-probe.ts
 *   npx ts-node src/smartwallet/scripts/gas-probe.ts --address THuKq...
 *
 * Reads the chain. Creates nothing, provisions nothing, sends nothing — so it
 * is safe to run against production at any time, including from a cron.
 *
 * With no arguments it reads the treasury's own namespace address from the
 * client cache. `--address` checks any address instead, which is what you
 * want before the treasury exists, or to check a user's wallet.
 *
 * ── Why this script exists ───────────────────────────────────────────
 * The TRX that funds Tron sweeps has no wallet row, no virtual account and no
 * ledger entry, by design: gas is an operating expense, not an asset held for
 * anyone. The cost of that is that no balance screen anywhere shows it. This
 * is the screen.
 */

import { nodeProcess, env } from '../core/env';
import { smartWalletStack } from '../index';
import { gasReserve, chainsNeedingReserve, LOW_SWEEPS } from '../ops/gas-reserve';
import { chainEntry, namespaceFor, type ChainKey } from '../config/chains';
import { tatumGet } from '../../utils';
import { getChainConfigByCurrency } from '../../config/blockchain.config';
import config from '../../config/env.config';

declare const console: { log(...a: unknown[]): void };

const args = nodeProcess.argv.slice(2);
const flag = (name: string): string | undefined => {
    const i = args.indexOf(`--${name}`);
    return i >= 0 ? args[i + 1] : undefined;
};

/**
 * Tatum's balance shapes differ per chain and have moved before, so every
 * candidate key is tried. An unreadable balance becomes null — never zero,
 * which would report a funded treasury as empty.
 */
async function readNative(chain: ChainKey, address: string): Promise<number | null> {
    const native = chainEntry(chain).nativeToken;
    const chainConfig = getChainConfigByCurrency(chain as never, native);
    const endpoint = chainConfig?.tatumEndpoint;
    if (!endpoint) return null;

    try {
        const data = await tatumGet(`${endpoint.replace('/address', '')}/account/${address}`);
        const raw = data?.balance ?? data?.trx ?? data?.available ?? null;
        if (raw === null || raw === undefined) return null;
        const n = parseFloat(String(raw));
        // Tron reports SUN in some responses: 1 TRX = 1e6 SUN.
        return n > 1e5 ? n / 1e6 : n;
    } catch {
        return null;
    }
}

async function main() {
    const chains = chainsNeedingReserve();

    console.log('\nTreasury gas reserve\n');

    if (chains.length === 0) {
        console.log('  Every chain is gas-sponsored. There is no reserve to keep.\n');
        return;
    }

    console.log(`  Chains paying their own gas: ${chains.join(', ')}`);
    console.log('  (every other chain is sponsored by Tatum and needs no reserve)\n');

    const override = flag('address');
    let addresses: Partial<Record<string, string>> = {};

    if (override) {
        for (const c of chains) addresses[c] = override;
        console.log(`  Reading ${override} as given.\n`);
    } else {
        const stack = await smartWalletStack();
        const record = await stack.clients.get(config.Admin_Id);
        if (!record) {
            console.log('  ✗ The treasury has no Smart Wallet yet, so it has no address to read.');
            console.log('    Create an admin wallet first, or pass --address.\n');
            nodeProcess.exit(1);
            return;
        }
        for (const c of chains) {
            const addr = record.addresses?.[namespaceFor(c)];
            if (addr) addresses[c] = addr;
        }
    }

    let worst = 0; // 0 ok · 1 low · 2 act now
    for (const chain of chains) {
        const address = addresses[chain];
        if (!address) {
            console.log(`  ${chain}: no address — the treasury has no ${namespaceFor(chain)} wallet.`);
            worst = Math.max(worst, 1);
            continue;
        }

        const perSweep = parseFloat(env(`GAS_PRELOAD_${chain}`) || '10');
        const reserve = gasReserve({
            chain, address,
            balance: await readNative(chain, address),
            perSweep,
        });

        const mark =
            reserve.status === 'ok' ? '✓'
            : reserve.status === 'low' ? '!'
            : reserve.status === 'unknown' ? '?'
            : '✗';

        console.log(`  ${mark} ${reserve.summary}`);
        console.log(`      address   ${address}`);
        console.log(`      budget    ${perSweep} ${reserve.native} per sweep  (GAS_PRELOAD_${chain})`);

        if (reserve.status === 'low' || reserve.status === 'critical' || reserve.status === 'empty') {
            worst = Math.max(worst, reserve.status === 'low' ? 1 : 2);
        }
        if (reserve.status === 'unknown') worst = Math.max(worst, 1);
    }

    console.log('');
    if (worst === 2) {
        console.log('  Fund the treasury before the next Tron deposit arrives.');
        console.log('  Sweeps refuse outright at zero, and nothing else reports this.\n');
    } else if (worst === 1) {
        console.log(`  Top up soon. Under ${LOW_SWEEPS} sweeps is the warning line.\n`);
    } else {
        console.log('  Healthy.\n');
    }

    /**
     * Exit code, so this can be a cron line and not a thing to remember:
     *   0 healthy · 1 top up soon · 2 act now
     */
    nodeProcess.exit(worst);
}

void main();
