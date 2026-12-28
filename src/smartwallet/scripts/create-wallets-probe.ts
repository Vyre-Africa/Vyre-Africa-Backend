/// <reference path="../../types/zeptomail.d.ts" />
/// <reference path="../../types/globals.d.ts" />
/// <reference path="../../types/jwt.d.ts" />
/// <reference path="../../types/express.d.ts" />
/**
 * Those references are load-bearing, not decoration.
 *
 * This script imports wallet.service, which pulls in most of the codebase:
 * mail.service imports `zeptomail` (no types of its own), utils.ts uses the
 * ambient `VerificationResult` and `Auth0JwtPayload`, and so on.
 *
 * `tsc` finds all four declaration files through tsconfig's implicit
 * include, which is why a clean typecheck says nothing about this. ts-node
 * does NOT: it defaults to files:false and starts from the entry point, so
 * ambient declarations never load and the run dies before reaching a line of
 * this script.
 *
 * ALL FOUR are listed rather than the one that happened to fail first. They
 * surfaced one at a time — zeptomail, then jwt — and fixing them one at a
 * time is just waiting for the next.
 *
 * Every other script here avoids this only by not importing the service
 * layer. The alternative is "ts-node": { "files": true } in tsconfig, which
 * type-checks the whole project on every script start.
 */
import 'dotenv/config';
/* eslint-disable no-console */
/**
 * Create wallets from the command line, and SAY WHY when one fails.
 *
 *   # what exists, and what a request would plan
 *   npx ts-node src/smartwallet/scripts/create-wallets-probe.ts
 *
 *   # plan for one currency, without creating anything
 *   npx ts-node src/smartwallet/scripts/create-wallets-probe.ts --currency USDC --chain BASE
 *
 *   # actually create them, one at a time, reporting each
 *   npx ts-node src/smartwallet/scripts/create-wallets-probe.ts --currency USDC --chain BASE --create
 *
 *   # a specific user (defaults to the treasury)
 *   npx ts-node src/smartwallet/scripts/create-wallets-probe.ts --user <id> --currency USDT --chain TRON --create
 *
 * Exists because eleven wallets failed from the app and the log said
 * "Failed to create USDC wallet on BASE" eleven times with no cause — the
 * error was passed to logger.error as metadata, which the console format
 * discarded. That is fixed, but a phone is still a poor debugger: it batches
 * every failure behind one red screen and shows none of them.
 *
 * This calls the SAME createOneWallet() the job calls, one currency at a
 * time, and prints the whole error — status, provider body, cause — for each.
 *
 * ── It is not a dry run unless you leave off --create ────────────────
 * With --create this makes real virtual accounts, real Tatum subscriptions
 * and, for a Smart Wallet, a real Tatum client. It stops at the first
 * failure unless --keep-going, because eleven identical failures tell you
 * nothing eleven times.
 */
import { nodeProcess, env } from '../core/env';

declare const console: { log(...a: unknown[]): void };

const argv = nodeProcess.argv.slice(2);
const has = (f: string) => argv.includes(`--${f}`);
const val = (f: string): string | undefined => {
    const i = argv.indexOf(`--${f}`);
    return i >= 0 ? argv[i + 1] : undefined;
};

const CREATE = has('create');
const KEEP_GOING = has('keep-going');
const RULE = '─'.repeat(72);

// Same reason as the purge script: a flag that silently does nothing looks
// like an answer. Value-taking flags are skipped by checking the preceding
// argument, so `--currency USDC` does not flag USDC as unknown.
const KNOWN = ['create', 'keep-going', 'user', 'currency', 'chain'];
const unknownFlags = argv.filter((a, i) =>
    a.startsWith('--') && !KNOWN.includes(a.slice(2)) && !argv[i - 1]?.startsWith('--'),
);
if (unknownFlags.length) {
    console.log(`\n  ✗ Unknown flag: ${unknownFlags.join(' ')}`);
    console.log(`    Known: ${KNOWN.map((k) => `--${k}`).join(' ')}\n`);
    nodeProcess.exit(1);
}

/** Print an error the way the logger now does: everything useful, no keys. */
function explain(err: unknown): string[] {
    const out: string[] = [];
    const e = err as any;
    out.push(`${e?.name ?? 'Error'}: ${e?.message ?? String(err)}`);
    if (e?.code) out.push(`code: ${e.code}`);

    const res = e?.response;
    if (res) {
        out.push(`HTTP ${res.status ?? '?'} ${res.statusText ?? ''}`.trim());
        if (res.data !== undefined) {
            // The provider's own words. This is the bit worth having.
            const body = typeof res.data === 'string' ? res.data : JSON.stringify(res.data);
            out.push(`body: ${String(body).slice(0, 600)}`);
        }
    }
    if (e?.meta) out.push(`meta: ${JSON.stringify(e.meta).slice(0, 400)}`);
    if (e?.cause) {
        out.push('caused by:');
        for (const line of explain(e.cause)) out.push(`  ${line}`);
    }
    if (typeof e?.stack === 'string') {
        out.push(...e.stack.split('\n').slice(1, 4).map((l: string) => l.trim()));
    }
    return out;
}

async function main() {
    const prisma = (await import('../../config/prisma.client')).default as any;
    const config = (await import('../../config/env.config')).default as { Admin_Id?: string };
    const walletService = (await import('../../services/wallet.service')).default as any;
    const { currenciesToCreateFor } = await import('../compat/currencies');
    const { smartWalletsEnabled } = await import('../index');

    const userId = val('user') ?? config.Admin_Id;

    console.log(RULE);
    console.log(`CREATE WALLETS — ${CREATE ? '🔴 CREATING' : 'PLAN ONLY'}`);
    console.log(RULE);

    if (!userId) {
        console.log('\n  ✗ No user. Pass --user <id>, or set Admin_Id to use the treasury.\n');
        await prisma.$disconnect();
        nodeProcess.exit(1);
        return;
    }

    console.log(`\n  user            ${userId}${userId === config.Admin_Id ? '  (treasury)' : ''}`);
    console.log(`  smart wallets   ${smartWalletsEnabled() ? 'ON' : 'OFF — wallets will be HD'}`);
    console.log(`  workers         ${env('START_WORKERS') === 'true' ? 'on' : 'off (irrelevant here — this does not use the queue)'}`);

    // ── What the user already has ────────────────────────────────────
    const existing = await prisma.wallet.findMany({
        where: { userId },
        select: { id: true, currencyId: true, depositAddress: true, derivationKey: true },
    });
    console.log(`\n  ${existing.length} wallet(s) already exist for this user.`);
    if (existing.length) {
        const smart = existing.filter((w: any) => w.derivationKey === null).length;
        console.log(`    ${smart} smart · ${existing.length - smart} HD`);
    }

    // ── Which currency was asked for ─────────────────────────────────
    const iso = val('currency');
    const chain = val('chain');
    if (!iso) {
        console.log('\n  No --currency given, so nothing to plan.');
        console.log('  Try: --currency USDC --chain BASE\n');
        const rows = await prisma.currency.findMany({
            where: { chain: { not: null } },
            select: { ISO: true, chain: true },
            take: 40,
        });
        const seen = new Set<string>();
        console.log('  Available (ISO / chain):');
        for (const r of rows) {
            const k = `${r.ISO}/${r.chain}`;
            if (!seen.has(k)) { seen.add(k); console.log(`    ${k}`); }
        }
        console.log('');
        await prisma.$disconnect();
        return;
    }

    const currency = await prisma.currency.findFirst({
        where: { ISO: iso.toUpperCase(), ...(chain ? { chain: chain.toUpperCase() } : {}) },
        select: { id: true, ISO: true, chain: true, isStablecoin: true },
    });
    if (!currency) {
        console.log(`\n  ✗ No Currency row for ${iso}${chain ? ` on ${chain}` : ''}.`);
        console.log('    Run with no --currency to list what exists.\n');
        await prisma.$disconnect();
        nodeProcess.exit(1);
        return;
    }
    console.log(`\n  requested       ${currency.ISO} on ${currency.chain}  (${currency.id})`);

    // ── The plan ─────────────────────────────────────────────────────
    const { getChainKey } = await import('../../config/blockchain.config');
    let plan: Array<{ chainKey: string }> = [];
    try {
        // (blockchain, currency) — in that order. Passing ISO first
        // typechecks, because both are strings, and returns undefined.
        const chainKey = getChainKey(currency.chain, currency.ISO);
        if (!chainKey) {
            console.log(`\n  ✗ No CHAIN_CONFIG entry for ${currency.ISO} on ${currency.chain}.`);
            console.log('    The Currency row exists but the chain config does not know it.\n');
            await prisma.$disconnect();
            nodeProcess.exit(1);
            return;
        }
        plan = currenciesToCreateFor(chainKey as never) as never;
        console.log(`  chain key       ${chainKey}`);
    } catch (err) {
        console.log('\n  ✗ Could not work out the chain key:');
        for (const line of explain(err)) console.log(`    ${line}`);
        await prisma.$disconnect();
        nodeProcess.exit(1);
        return;
    }

    console.log(`\n  Provisioning ${currency.ISO}/${currency.chain} plans ${plan.length} wallet(s):`);
    console.log(`    ${plan.map((p) => p.chainKey).join(', ')}`);

    /**
     * Resolve the plan EXACTLY as walletProvision.service does.
     *
     * It does not map chain keys to currencies at all. It takes the set of
     * CHAINS in the group and fetches every Currency row on them:
     *
     *     where: { chain: { in: [...new Set(group.map(g => g.chain))] } }
     *
     * My first version matched CHAIN_CONFIG entries to rows by
     * `tokenSymbol ?? currency`, which is wrong twice over: tokenSymbol is
     * the CONFIG KEY ('USDC_BASE'), not an ISO, and the job never does that
     * lookup anyway. It reported 16 of 18 chains "unseeded" on a database
     * where they are seeded — a confident wrong answer, which is worse than
     * no answer. The app's own "of 11" was the giveaway: 11 Currency rows
     * across six chains, not 18 config entries.
     *
     * A probe that answers a different question from the code it is probing
     * is not a probe.
     */
    const groupChains = [...new Set(plan.map((p: any) => p.chain as string))];
    const rows = await prisma.currency.findMany({
        where: { chain: { in: groupChains } },
        select: { id: true, ISO: true, chain: true, isStablecoin: true },
    });
    const planned: any[] = [currency, ...rows.filter((r: any) => r.id !== currency.id)];

    console.log(`\n  Chains in this namespace: ${groupChains.join(', ')}`);
    console.log(`  Currency rows on those chains: ${planned.length}`);
    console.log(`    ${planned.map((r: any) => `${r.ISO}/${r.chain}`).join(', ')}`);

    /**
     * Duplicate Currency rows for the same asset on the same chain.
     *
     * Found by reading this probe's own output: USDT/BASE listed twice.
     * The job plans from rows, so a duplicated row means TWO wallets for one
     * asset — the balance splits across them, the catalogue shows it twice,
     * and sweeps run against whichever the lookup happens to return.
     *
     * It also explains a pair of lines in the 2026-12-28 08:35 log that read
     * as a retry and were not: "Creating USDT wallet on BASE" twice in a
     * row, both resolving to virtual account cmy70usgi002a5lbbxekvzmao,
     * because VirtualAccount is unique on userId+currency+type+blockchain
     * while Currency is not unique on ISO+chain.
     */
    const byAsset = new Map<string, any[]>();
    for (const r of planned as any[]) {
        const k = `${r.ISO}/${r.chain}`;
        byAsset.set(k, [...(byAsset.get(k) ?? []), r]);
    }
    const dupes = [...byAsset.entries()].filter(([, rs]) => rs.length > 1);
    if (dupes.length) {
        console.log(`\n  ⚠ ${dupes.length} asset(s) have MORE THAN ONE Currency row:`);
        for (const [k, rs] of dupes) {
            console.log(`    ${k} — ${rs.length} rows:`);
            for (const r of rs) console.log(`      ${r.id}  isStablecoin=${r.isStablecoin}`);
        }
        console.log('    Each row gets its own wallet, so the balance splits across them');
        console.log('    and the catalogue shows the asset twice. One of them should go —');
        console.log('    check which is referenced by Pair, PayoutRoute or the app before');
        console.log('    deleting either.');
    }

    /**
     * Separately: config entries with no row. A real seeding gap, reported
     * as information rather than as an obstacle — the job will not try to
     * create these, so they are not failures, just currencies a user cannot
     * reach.
     */
    const { CHAIN_CONFIG } = await import('../../config/blockchain.config');
    const unseeded: string[] = [];
    for (const p of plan) {
        const cfg = (CHAIN_CONFIG as any)[p.chainKey];
        if (!cfg) continue;
        // cfg.currency is the ISO. cfg.tokenSymbol is the CONFIG KEY.
        const iso = String(cfg.currency);
        const hit = rows.some((r: any) => r.ISO === iso && r.chain === cfg.blockchain);
        if (!hit) unseeded.push(`${p.chainKey} (looked for ISO ${iso} on ${cfg.blockchain})`);
    }
    if (unseeded.length) {
        console.log(`\n  ${unseeded.length} config entr(ies) have no Currency row:`);
        for (const u of unseeded) console.log(`    ${u}`);
        console.log('    The job plans from rows, not config, so it will not try these.');
    }

    const haveIds = new Set(existing.map((w: any) => w.currencyId));
    const todo = planned.filter((r: any) => !haveIds.has(r.id));
    console.log(`\n  ${todo.length} to create · ${planned.length - todo.length} already exist`);

    if (!CREATE) {
        console.log('\n  Nothing created. Add --create to do it.\n');
        await prisma.$disconnect();
        return;
    }
    if (todo.length === 0) {
        console.log('\n  Nothing to create.\n');
        await prisma.$disconnect();
        return;
    }

    // ── Create ───────────────────────────────────────────────────────
    console.log(`\n${RULE}`);
    let ok = 0, failed = 0;
    for (const row of todo) {
        const label = `${row.ISO}/${row.chain}`;
        const started = Date.now();
        try {
            await walletService.createOneWallet(row, userId);
            ok++;
            console.log(`  ✓ ${label.padEnd(16)} ${Date.now() - started}ms`);
        } catch (err) {
            failed++;
            console.log(`  ✗ ${label.padEnd(16)} ${Date.now() - started}ms`);
            for (const line of explain(err)) console.log(`      ${line}`);
            if (!KEEP_GOING) {
                console.log('\n  Stopped at the first failure. --keep-going to try them all.');
                break;
            }
        }
    }

    console.log(`\n${RULE}`);
    console.log(`  ${ok} created · ${failed} failed\n`);
    await prisma.$disconnect();
    if (failed) nodeProcess.exit(1);
}

void main();
