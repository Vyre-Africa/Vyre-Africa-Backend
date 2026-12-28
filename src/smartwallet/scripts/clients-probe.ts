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
import { custodian, tatumApiKey } from '../core/sdk';

declare const console: { log(...a: unknown[]): void };

const RULE = '─'.repeat(72);

async function main() {
    const prisma = (await import('../../config/prisma.client')).default as any;
    console.log(RULE);
    console.log('TATUM CLIENTS');
    console.log(RULE);

    /**
     * Use the SDK's listClients, not a raw REST path.
     *
     * The first version called GET /v4/wallets/clients directly and got an
     * empty list back, then reported "0 at Tatum" while health-probe said 4.
     * A probe that disagrees with the thing it is diagnosing is worse than
     * no probe: it was one page from being believed.
     *
     * health-probe reads page.metadata.total through the custodian SDK, so
     * this uses the same call and pages through it.
     */
    let remote: any[] = [];
    let total = 0;
    try {
        tatumApiKey();
        /**
         * Shape read from the SDK's own types, not guessed:
         *
         *   ListClientsQuery    { cursor?: string; take?: number }
         *   ListClientsResponse { results?: ClientDetails[];
         *                         metadata?: { cursor, take, total } }
         *
         * The array is `results`, not `data`, and paging is by CURSOR, not
         * an offset. Guessing `data` and `skip` returned an empty list while
         * metadata.total said 5 — the listing silently found nothing and the
         * comparison beneath it was then meaningless.
         */
        const c = await custodian() as unknown as {
            listClients(o: { query: { take: number; cursor?: string } }): Promise<{
                results?: any[];
                metadata?: { cursor?: string | null; total?: number };
            }>;
        };
        const PAGE = 100;   // the SDK caps take at 100
        let cursor: string | undefined;
        for (let guard = 0; guard < 20; guard++) {
            const page = await c.listClients({ query: { take: PAGE, ...(cursor ? { cursor } : {}) } });
            total = page?.metadata?.total ?? total;
            remote.push(...(page?.results ?? []));
            cursor = page?.metadata?.cursor ?? undefined;
            if (!cursor) break;
        }
    } catch (err: any) {
        console.log(`\n  ✗ Could not list clients — ${err?.response?.status ?? ''} ` +
            `${JSON.stringify(err?.response?.data ?? err?.message).slice(0, 300)}\n`);
        await prisma.$disconnect();
        nodeProcess.exit(1);
        return;
    }

    if (total && remote.length !== total) {
        console.log(`\n  ⚠ Tatum reports ${total} client(s) but returned ${remote.length}.`);
        console.log('    Listing what came back; treat the comparison below as partial.');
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
    /**
     * Only compare against a listing that actually returned something. With
     * an empty list every local row looks orphaned, which is how this
     * printed "3 rows name a client Tatum does not have" about three rows
     * that were fine.
     */
    const orphanRows = remote.length ? local.filter((r) => !remoteIds.has(r.clientId)) : [];
    if (orphanRows.length) {
        console.log(`  ⚠ ${orphanRows.length} row(s) here name a client Tatum does not have:`);
        for (const r of orphanRows) console.log(`      ${r.clientId}  ${r.userId}`);
        console.log('    Provisioning would think these users are done. They are not.\n');
    }

    if (remote.length === 0) {
        /**
         * Say nothing reassuring about an empty list. The first version
         * printed "Every client at Tatum has a row here" directly under a
         * warning that three rows named clients Tatum did not have — both
         * true of an empty list, and together meaningless.
         */
        console.log('  Tatum returned no clients at all. That is not the same as');
        console.log('  having none: compare against health-probe, which counts them');
        console.log('  a different way. If it reports more, this listing is wrong.\n');
    } else if (untracked.length === 0) {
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
