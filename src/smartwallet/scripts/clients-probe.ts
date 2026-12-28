import 'dotenv/config';
/* eslint-disable no-console */
/**
 * Which Tatum clients exist, and which of them do we have a row for?
 *
 *   npx ts-node src/smartwallet/scripts/clients-probe.ts
 *
 * Reads. Creates nothing.
 *
 * ── Why ──────────────────────────────────────────────────────────────
 * health-probe counts clients and says when more exist at Tatum than here,
 * which is the right alarm but not a diagnosis: `listClients` returns a
 * number, so the report cannot name the odd one out. On 2026-12-28 the count
 * went from 3 to 4 between two runs an hour apart and there was no way to
 * ask which one was new.
 *
 * An untracked client matters because its shares are at Tatum and its row is
 * not here. Nothing points at it, nothing can sign with it, and the next
 * provision for that user creates a SECOND wallet — one address funded, the
 * other the one we look at.
 *
 * One untracked client IS expected: the activation client, created to switch
 * Smart Wallets on for the account. It has no wallet and can hold nothing.
 */
import { nodeProcess } from '../core/env';
import { rawApi } from '../core/sdk';

declare const console: { log(...a: unknown[]): void };

const RULE = '─'.repeat(72);

async function main() {
    const prisma = (await import('../../config/prisma.client')).default as any;
    const api = await rawApi();

    console.log(RULE);
    console.log('TATUM CLIENTS');
    console.log(RULE);

    let remote: any[] = [];
    try {
        const res = await api.get<any>('/v4/wallets/clients');
        remote = Array.isArray(res) ? res : (res?.data ?? res?.clients ?? []);
    } catch (err: any) {
        console.log(`\n  ✗ Could not list clients — ${err?.response?.status ?? ''} ` +
            `${JSON.stringify(err?.response?.data ?? err?.message).slice(0, 300)}\n`);
        await prisma.$disconnect();
        nodeProcess.exit(1);
        return;
    }

    /**
     * Local rows live in the smart wallet client store. Read through Prisma
     * rather than the store so this works even when the store cannot be
     * built — a KMS failure must not blind the thing that diagnoses it.
     */
    const local = await prisma.smartWalletClient.findMany({
        select: { userId: true, clientId: true, createdAt: true, ejectedAt: true, state: true, addresses: true },
    }) as Array<Record<string, any>>;
    const byClientId = new Map(local.map((r) => [r.clientId, r]));

    console.log(`\n  ${remote.length} at Tatum · ${local.length} tracked here\n`);

    const untracked: any[] = [];
    for (const c of remote) {
        const id = c?.id ?? c?.clientId;
        const row = byClientId.get(id);
        const mark = row ? '✓' : '✗';
        const who = row ? row.userId : '— no row here —';
        console.log(`  ${mark} ${String(id).padEnd(26)} ${who}`);
        if (c?.createdAt) console.log(`      created ${c.createdAt}`);
        if (c?.isAccountAbstracted !== undefined) {
            console.log(`      accountAbstracted ${c.isAccountAbstracted}`);
        }
        const ns = c?.metadata?.namespaces;
        if (ns) {
            for (const [k, v] of Object.entries(ns)) {
                console.log(`      ${String(k).padEnd(8)} ${typeof v === 'string' ? v : JSON.stringify(v)}`);
            }
        }
        if (row) console.log(`      state ${row.state}`);
        if (row?.ejectedAt) console.log(`      EJECTED ${row.ejectedAt}`);
        if (!row) untracked.push(c);
        console.log('');
    }

    // Rows here with no client at Tatum — the opposite failure, and worse:
    // a wallet we believe in that does not exist.
    const remoteIds = new Set(remote.map((c) => c?.id ?? c?.clientId));
    const orphanRows = local.filter((r) => !remoteIds.has(r.clientId));
    if (orphanRows.length) {
        console.log(`  ⚠ ${orphanRows.length} row(s) here name a client Tatum does not have:`);
        for (const r of orphanRows) console.log(`      ${r.clientId}  ${r.userId}`);
        console.log('    Provisioning would think these users are done. They are not.\n');
    }

    if (untracked.length === 0) {
        console.log('  Every client at Tatum has a row here.\n');
    } else if (untracked.length === 1) {
        console.log('  1 untracked — consistent with the activation client, which has');
        console.log('  no wallet and holds nothing. Check its namespaces above: an');
        console.log('  activation client has none.\n');
    } else {
        console.log(`  ⚠ ${untracked.length} untracked. At most ONE is expected.`);
        console.log('    A client with namespaces and no row is a provisioned wallet');
        console.log('    nothing here points at. Its shares are at Tatum; we have no');
        console.log('    record of them, and the next provision for that user makes a');
        console.log('    SECOND wallet — so a deposit could land on an address that');
        console.log('    never appears in the app.');
        console.log('');
        console.log('    Tatum has no delete on the custodian surface, so these cannot');
        console.log('    be removed. What matters is whether any of them was ever');
        console.log('    funded — check the namespace addresses above on-chain.\n');
    }

    await prisma.$disconnect();
}

void main().catch((err) => {
    console.log(`\n  ✗ ${(err as Error)?.message ?? String(err)}\n`);
    nodeProcess.exit(1);
});
