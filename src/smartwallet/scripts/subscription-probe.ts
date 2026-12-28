import 'dotenv/config';
/* eslint-disable no-console */
/**
 * What does Tatum accept, and what is already subscribed?
 *
 *   npx ts-node src/smartwallet/scripts/subscription-probe.ts
 *   npx ts-node src/smartwallet/scripts/subscription-probe.ts --address 0xe97a...
 *   npx ts-node src/smartwallet/scripts/subscription-probe.ts --try base-mainnet,arb-one-mainnet
 *
 * Reads. The --try form creates nothing: it sends a deliberately invalid
 * address so the chain name is validated without leaving a subscription
 * behind, and prints whatever Tatum says.
 *
 * ── Why ──────────────────────────────────────────────────────────────
 * Creating wallets fails at subscribeAddress with "Request failed with
 * status code 400" and no body. Tatum's docs say address alerts are unique
 * by type + chain + address + url, so the same address on base-mainnet and
 * arb-one-mainnet should NOT collide — which rules out the obvious
 * explanation and leaves the chain identifier itself as a suspect, since
 * Tatum's own examples pass short codes like "ETH" rather than
 * "ethereum-mainnet".
 *
 * Guessing between those two costs a round trip each time. This asks.
 */
import axios from 'axios';
import { nodeProcess, envAny } from '../core/env';

declare const console: { log(...a: unknown[]): void };

const argv = nodeProcess.argv.slice(2);
const KNOWN = ['address', 'try', 'cancel-orphans', 'execute'];
const bad = argv.filter((a, i) =>
    a.startsWith('--') && !KNOWN.includes(a.slice(2)) && !argv[i - 1]?.startsWith('--'));
if (bad.length) {
    console.log(`\n  ✗ Unknown flag: ${bad.join(' ')}`);
    console.log(`    Known: ${KNOWN.map((k) => `--${k}`).join(' ')}\n`);
    nodeProcess.exit(1);
}
const val = (f: string) => { const i = argv.indexOf(`--${f}`); return i >= 0 ? argv[i + 1] : undefined; };
const has = (f: string) => argv.includes(`--${f}`);
const RULE = '─'.repeat(72);

/**
 * A subscription is an ORPHAN when no wallet has its address.
 *
 * Measured 2026-12-28: subscriptions 6a12631b… and 6a0a72a2… were still
 * delivering events for 0xb45f7163… and 0xdaa7a8c2… — HD addresses whose
 * wallets were deleted in the purge. They are the source of the scam-token
 * notifications: the addresses are long dead, the subscriptions are not,
 * and every event costs credits whether or not anything is credited.
 *
 * Gating stops a bad event being CREDITED. Only cancelling stops it being
 * SENT.
 */
async function main() {
    const key = envAny('TATUM_LIVE_KEY', 'TATUM_API_KEY');
    if (!key) {
        console.log('\n  ✗ Neither TATUM_LIVE_KEY nor TATUM_API_KEY is set.\n');
        nodeProcess.exit(1);
        return;
    }
    const api = axios.create({
        baseURL: 'https://api.tatum.io/v4',
        headers: { 'x-api-key': key, 'Content-Type': 'application/json' },
    });

    console.log(RULE);
    console.log('TATUM SUBSCRIPTIONS');
    console.log(RULE);

    // ── 1. Which chains does this account's plan support? ────────────
    try {
        const { data } = await api.get('/subscription/chains');
        const list: string[] = Array.isArray(data) ? data : (data?.chains ?? []);
        console.log(`\n  Supported chains (${list.length}):`);
        const evm = list.filter((c) => /base|arb|optimis|ethereum|polygon|bsc|tron/i.test(String(c)));
        console.log(`    relevant: ${evm.join(', ') || '(none matched)'}`);
        console.log(`    all:      ${list.join(', ').slice(0, 600)}`);
    } catch (err: any) {
        console.log(`\n  ✗ /subscription/chains — ${err?.response?.status} ${JSON.stringify(err?.response?.data ?? err?.message).slice(0, 300)}`);
    }

    // ── 2. What is already subscribed? ───────────────────────────────
    try {
        const { data } = await api.get('/subscription', { params: { pageSize: 50 } });
        const subs: any[] = Array.isArray(data) ? data : (data?.data ?? []);
        console.log(`\n  Existing subscriptions: ${subs.length}`);

        const wanted = val('address')?.toLowerCase();
        const shown = wanted
            ? subs.filter((s) => String(s?.attr?.address ?? '').toLowerCase() === wanted)
            : subs;
        if (wanted) console.log(`  Matching ${wanted}: ${shown.length}`);

        for (const s of shown.slice(0, 40)) {
            console.log(`    ${String(s.type).padEnd(22)} ${String(s.attr?.chain ?? '-').padEnd(18)} ${s.attr?.address ?? '-'}  id=${s.id}`);
        }
        if (shown.length > 40) console.log(`    …and ${shown.length - 40} more`);

        /**
         * The purge left 24 subscriptions behind for addresses that no
         * longer exist anywhere. They still cost 50 credits a day each.
         */
        if (!wanted && subs.length) {
            console.log('\n    Each of these costs credits per day whether or not the');
            console.log('    address still exists. Ones left by a purge are pure waste.');
        }
    } catch (err: any) {
        console.log(`\n  ✗ /subscription — ${err?.response?.status} ${JSON.stringify(err?.response?.data ?? err?.message).slice(0, 300)}`);
    }

    // ── 3. Is a given chain identifier accepted at all? ──────────────
    const tryChains = val('try')?.split(',').map((c) => c.trim()).filter(Boolean);
    if (tryChains?.length) {
        console.log('\n  Validating chain identifiers:');
        for (const chain of tryChains) {
            try {
                /**
                 * A deliberately malformed address. If the chain name is
                 * rejected, that error comes back; if the chain is fine, the
                 * ADDRESS is rejected instead — and either way nothing is
                 * created. The two errors are easy to tell apart and neither
                 * leaves a subscription to clean up.
                 */
                await api.post('/subscription', {
                    type: 'INCOMING_FUNGIBLE_TX',
                    attr: { address: '0x0', chain, url: 'https://example.invalid/probe' },
                });
                console.log(`    ${chain.padEnd(20)} accepted a 0x0 address — unexpected, check for a stray subscription`);
            } catch (err: any) {
                const body = err?.response?.data;
                const msg = typeof body === 'string' ? body : JSON.stringify(body ?? err?.message);
                console.log(`    ${chain.padEnd(20)} ${err?.response?.status} ${String(msg).slice(0, 220)}`);
            }
        }
        console.log('\n    An error naming the ADDRESS means the chain was accepted.');
        console.log('    An error naming the CHAIN means that identifier is wrong.');
    }

    // ── 4. Cancel the ones no wallet points at ───────────────────────
    if (has('cancel-orphans')) {
        const prisma = (await import('../../config/prisma.client')).default as any;
        try {
            const { data } = await api.get('/subscription', { params: { pageSize: 100 } });
            const subs: any[] = Array.isArray(data) ? data : (data?.data ?? []);

            const live = new Set(
                ((await prisma.wallet.findMany({
                    where: { depositAddress: { not: null } },
                    select: { depositAddress: true },
                })) as Array<{ depositAddress: string }>)
                    .map((w) => w.depositAddress.toLowerCase()),
            );

            const orphans = subs.filter((sub) => {
                const addr = String(sub?.attr?.address ?? '').toLowerCase();
                // An address-less subscription is not an orphan, it is
                // something this script does not understand. Leave it.
                return addr ? !live.has(addr) : false;
            });

            console.log(`  ${subs.length} subscription(s) · ${live.size} live wallet address(es)`);
            console.log(`  ${orphans.length} point at an address no wallet has:\n`);
            for (const o of orphans) {
                console.log(`    ${String(o.type).padEnd(22)} ${String(o.attr?.chain ?? '-').padEnd(18)} ${o.attr?.address}  id=${o.id}`);
            }

            if (!has('execute')) {
                console.log('\n  Nothing cancelled. Add --execute to cancel them.');
                console.log('  Each one costs credits per day and delivers events for a');
                console.log('  dead address — which is where the scam-token notifications');
                console.log('  were coming from.\n');
            } else {
                console.log('\n  Cancelling:');
                let ok = 0, failed = 0;
                for (const o of orphans) {
                    try {
                        await api.delete(`/subscription/${o.id}`);
                        ok++;
                        console.log(`    ✓ ${o.id}  ${o.attr?.address}`);
                    } catch (err: any) {
                        failed++;
                        console.log(`    ✗ ${o.id} — ${err?.response?.status} ${JSON.stringify(err?.response?.data ?? '').slice(0, 140)}`);
                    }
                }
                console.log(`\n  ${ok} cancelled · ${failed} failed\n`);
            }
        } finally {
            await prisma.$disconnect();
        }
    }

    console.log('');
}

void main().catch((err) => {
    console.log(`\n  ✗ ${(err as Error)?.message ?? String(err)}\n`);
    nodeProcess.exit(1);
});
