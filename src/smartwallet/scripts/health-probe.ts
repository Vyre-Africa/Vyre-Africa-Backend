import 'dotenv/config';
/* eslint-disable no-console */
/**
 * Read-only health check.
 *
 *     npx ts-node src/smartwallet/scripts/health-probe.ts
 *
 * ⚠️ RUN IT ON EACH RUNTIME, not just a laptop. Most of what it checks is
 * per-process: whether the key provider resolves, whether the ESM-only SDK
 * loads, whether the custodian API answers with this key from this machine.
 * A green result here says nothing about the VM.
 *
 * That is the point. KMS was configured in one place and the shares get
 * read in another, so "it works on my machine" is exactly the failure this
 * exists to catch.
 */
import { custodian, loadSdk, tatumApiKey } from '../core/sdk';
import { env, nodeProcess } from '../core/env';
import { envKeyProvider, shareStore } from '../store/shares';
import { keyProviderFromEnv } from '../store/kms';
import { clientStore } from '../store/clients';
import { prismaPorts } from '../store/prisma';
import { sponsorship, tatumSponsorshipApi } from '../tx/sponsorship';
import { healthCheck } from '../ops/health';

declare const console: { log(...a: unknown[]): void };
const line = (c = '─') => console.log(c.repeat(72));
const mark = (ok: boolean) => (ok ? '✓' : '✗');

async function main() {
    line();
    console.log('SMART WALLET HEALTH — read only');
    line();
    console.log(`  host env   NODE_ENV=${env('NODE_ENV') ?? '—'}`);
    console.log();

    if (!env('DATABASE_URL')) {
        console.log('  ✗ DATABASE_URL is not set, so nothing else can be checked.');
        nodeProcess.exit(1);
    }

    const prismaMod = (await import('../../config/prisma.client')) as unknown as { default: unknown };
    const ports = prismaPorts(prismaMod.default as never);
    const keysFn = () => keyProviderFromEnv({ envProvider: () => envKeyProvider() });

    const check = healthCheck({
        keys: keysFn,
        shares: ports.shares,
        clients: clientStore(ports.clients, await keysFn().catch(() => envKeyProvider(''))),
        sponsorship: sponsorship({ api: tatumSponsorshipApi(custodian as never) }),
        loadSdk: () => loadSdk(),
        listClients: async () => {
            tatumApiKey();
            const c = await custodian();
            const page = await (c as unknown as {
                listClients(o: { query: { take: number } }): Promise<{ metadata?: { total?: number } }>;
            }).listClients({ query: { take: 1 } });
            return page?.metadata?.total ?? 0;
        },
    });

    const r = await check.run();

    console.log(`  ${mark(r.keyProvider.ok)} key provider   ${r.keyProvider.ok ? r.keyProvider.keyId : r.keyProvider.reason}`);
    console.log(`  ${mark(r.sdk.ok)} wallet sdk     ${r.sdk.ok ? 'loads' : r.sdk.reason}`);
    console.log(`  ${mark(r.custodian.ok)} custodian api  ${r.custodian.ok ? `${r.custodian.clients} clients` : r.custodian.reason}`);
    console.log();
    console.log('  wallets:');
    console.log(`    total                  ${r.wallets.total}`);
    console.log(`    incomplete             ${r.wallets.incomplete}`);
    console.log(`    ejected                ${r.wallets.ejected}`);
    console.log(`    ${mark(r.wallets.withoutCompleteBackup === 0)} WITHOUT A BACKUP     ${r.wallets.withoutCompleteBackup}`);
    if (r.wallets.withoutCompleteBackupUserIds.length) {
        for (const u of r.wallets.withoutCompleteBackupUserIds) console.log(`        ${u}`);
        console.log();
        console.log('      These hold signing shares with no complete backup. They cannot be');
        console.log('      recovered if a share is lost and cannot be ejected. Re-run');
        console.log('      provision-probe --provision on each: it resumes rather than');
        console.log('      regenerating, so the backup completes without a new wallet.');
    }
    if (r.orphanedClients.difference !== 0) {
        console.log();
        console.log(`  clients: ${r.orphanedClients.tatum} at Tatum, ${r.orphanedClients.tracked} tracked here`);
        console.log(`    ${r.orphanedClients.note}`);
    }
    console.log();
    console.log('  sponsorship:');
    if (!r.sponsorship.ok) {
        console.log(`    could not read: ${r.sponsorship.reason}`);
    } else {
        console.log(`    unfunded (ours)        ${r.sponsorship.unfunded.join(', ') || 'none'}`);
        console.log(`    allowance ≥80% spent   ${r.sponsorship.low.map((l) => `${l.chain} ${l.used}/${l.limit}`).join(', ') || 'none'}`);
    }
    console.log();
    line();
    console.log(`  ${r.ok ? '✓ healthy' : '✗ NOT healthy'}   checked ${r.checkedAt.toISOString()}`);
    if (!r.ok && r.wallets.withoutCompleteBackup === 0) {
        console.log('  (an unfunded allowance alone does NOT make this red — it is the');
        console.log('   normal state before one is set)');
    }
    line();
    if (!r.ok) nodeProcess.exit(1);
}

void main().catch((err) => {
    console.log(`\nunexpected: ${(err as Error).message.slice(0, 200)}`);
    nodeProcess.exit(1);
});
