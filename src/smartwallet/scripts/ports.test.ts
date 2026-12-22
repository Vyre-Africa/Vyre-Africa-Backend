import 'dotenv/config';
/* eslint-disable no-console */
/**
 * ═══════════════════════════════════════════════════════════════════════
 *  One contract, applied to every implementation of it
 * ═══════════════════════════════════════════════════════════════════════
 *
 *     npx ts-node src/smartwallet/scripts/ports.test.ts
 *     npx ts-node src/smartwallet/scripts/ports.test.ts --db
 *
 * Without --db it runs the suite against the in-memory ports only, which
 * needs nothing. With --db it runs the SAME suite against the Prisma
 * adapters and a real database.
 *
 * That is the point. The memory ports are what the other 287 tests rely
 * on, so if the two disagree every one of those tests is measuring a
 * fiction. The in-memory port is a claim about how Postgres behaves, and
 * this is where the claim is checked.
 *
 * ⚠️ --db WRITES, under userIds prefixed `swtest-`, and deletes them after.
 * Point it at a development database.
 *
 * The behaviours that matter most here are the refusals: a duplicate
 * insert must FAIL rather than upsert, and a claimed reference must stay
 * claimed. Both are what stand between a retry and a second transfer.
 */
import { randomBytes } from 'crypto';
import { memoryPort, shareStore, envKeyProvider, type SharePort } from '../store/shares';
import { memoryClientPort, clientStore, type ClientPort } from '../store/clients';
import { memoryIdempotencyPort, idempotency, type IdempotencyPort } from '../tx/idempotency';
import { SmartWalletError } from '../core/errors';
import { nodeProcess } from '../core/env';

declare const console: { log(...a: unknown[]): void };

let pass = 0, fail = 0;
let label = '';
const t = (name: string, got: unknown, want: unknown) => {
    const ok = JSON.stringify(got) === JSON.stringify(want);
    ok ? pass++ : fail++;
    console.log(`${ok ? 'ok  ' : 'FAIL'} [${label}] ${name}${ok ? '' : `  got=${JSON.stringify(got)} want=${JSON.stringify(want)}`}`);
};
const refuses = async (name: string, fn: () => unknown, code: string) => {
    try {
        await fn();
        fail++;
        console.log(`FAIL [${label}] ${name}  (did not throw)`);
    } catch (e) {
        const got = e instanceof SmartWalletError ? e.code : (e as Error).message;
        const ok = got === code || (e as Error).message.includes(code);
        ok ? pass++ : fail++;
        console.log(`${ok ? 'ok  ' : 'FAIL'} [${label}] ${name}${ok ? '' : `  got=${got} want=${code}`}`);
    }
};

const KEYS = envKeyProvider(`t1:${randomBytes(32).toString('base64')}`);
const uid = () => `swtest-${randomBytes(6).toString('hex')}`;

/**
 * The contract. Every assertion holds for any correct implementation, so
 * a divergence between memory and Postgres shows up as a failure rather
 * than as a surprise in production.
 */
async function contract(ports: {
    shares: SharePort; clients: ClientPort; ids: IdempotencyPort;
}) {
    const shares = shareStore(ports.shares, KEYS);
    const clients = clientStore(ports.clients, KEYS);
    const ids = idempotency(ports.ids);

    // ── shares ───────────────────────────────────────────────────────
    const u = uid();
    const SHARE = 'share-' + randomBytes(16).toString('hex');

    await shares.put({ userId: u, curve: 'SECP256K1', kind: 'SIGNING', share: SHARE, sharePairId: 'sp1' });
    t('share stored', await shares.has(u, 'SECP256K1'), true);
    t('share round trips', await shares.withShare({ userId: u, curve: 'SECP256K1' }, async (s) => s), SHARE);
    t('other curve absent', await shares.has(u, 'ED25519'), false);
    t('curves held', await shares.curvesHeld(u, 'SIGNING'), ['SECP256K1']);

    // THE constraint. An upsert here loses the first wallet silently.
    await refuses('duplicate share refused, not upserted',
        () => shares.put({ userId: u, curve: 'SECP256K1', kind: 'SIGNING', share: 'different', sharePairId: 'sp9' }),
        'INVALID_REQUEST');
    t('original survives the refusal',
        await shares.withShare({ userId: u, curve: 'SECP256K1' }, async (s) => s), SHARE);

    // A backup is a different slot, not a conflict.
    await shares.put({ userId: u, curve: 'SECP256K1', kind: 'BACKUP', share: 'bk', sharePairId: 'bp1' });
    t('backup coexists', await shares.has(u, 'SECP256K1', 'BACKUP'), true);
    t('signing unchanged', await shares.withShare({ userId: u, curve: 'SECP256K1' }, async (s) => s), SHARE);
    t('kinds listed apart', await shares.curvesHeld(u, 'BACKUP'), ['SECP256K1']);

    await refuses('missing share throws, never returns null',
        () => shares.withShare({ userId: uid(), curve: 'SECP256K1' }, async () => 'x'),
        'SHARE_MISSING');
    await refuses('rotating a missing share throws',
        () => shares.rotate(uid(), 'SECP256K1'), 'SHARE_MISSING');

    // ── clients ──────────────────────────────────────────────────────
    const cu = uid();
    await clients.put({ userId: cu, clientId: `cl-${cu}`, clientApiKey: 'SECRETKEY', isAccountAbstracted: true });
    const rec = await clients.get(cu);
    t('client stored', rec?.clientId, `cl-${cu}`);
    t('state starts INCOMPLETE', rec?.state, 'INCOMPLETE');
    t('addresses start empty', Object.keys(rec?.addresses ?? {}).length, 0);
    t('get() hides the blob', 'apiKeyBlob' in (rec ?? {}), false);
    t('no secret in the serialised record', JSON.stringify(rec).includes('SECRETKEY'), false);
    t('withApiKey reads it', await clients.withApiKey(cu, async (k) => k), 'SECRETKEY');

    await refuses('duplicate client refused',
        () => clients.put({ userId: cu, clientId: 'cl-other', clientApiKey: 'k', isAccountAbstracted: false }),
        'INVALID_REQUEST');

    await clients.setAddresses(cu, { eip155: '0xabc', solana: 'So1', tron: 'TRx', bip122: 'bc1q' });
    t('addresses persist', (await clients.get(cu))?.addresses.eip155, '0xabc');
    await clients.setState(cu, 'READY');
    t('state persists', (await clients.get(cu))?.state, 'READY');

    await clients.markEjected(cu);
    t('ejected state', (await clients.get(cu))?.state, 'EJECTED');
    t('ejectedAt set', (await clients.get(cu))?.ejectedAt !== null, true);
    await refuses('an ejected client cannot sign',
        () => clients.withApiKey(cu, async () => null), 'NO_WALLET');

    t('unknown user is null, not a throw', await clients.get(uid()), null);
    await refuses('withApiKey on an unknown user throws',
        () => clients.withApiKey(uid(), async () => null), 'NO_WALLET');

    // ── idempotency ──────────────────────────────────────────────────
    const ref = `swtest-ref-${randomBytes(6).toString('hex')}`;
    t('first claim', (await ids.claim(ref, 'BASE')).state, 'claimed');
    t('second claim is in flight, not claimed', (await ids.claim(ref, 'BASE')).state, 'in_flight');

    const result = {
        hash: '0xHASH', hashKind: 'userOperation' as const, chain: 'BASE' as const,
        amount: '0.01', rawAmount: '10000000000000000', tokenAddress: 'NATIVE',
        tokenDecimals: 18, reference: ref, sponsored: true, submittedAt: new Date(),
    };
    await ids.settle(ref, result);
    const done = await ids.claim(ref, 'BASE');
    t('settled returns done', done.state, 'done');
    t('and the hash', done.state === 'done' ? done.result.hash : null, '0xHASH');
    // hashKind must survive the round trip, or a userOp hash gets looked
    // up on chain, found absent, and the transfer re-sent.
    t('hashKind survives storage', done.state === 'done' ? done.result.hashKind : null, 'userOperation');
    t('sponsored survives', done.state === 'done' ? done.result.sponsored : null, true);

    await refuses('settling an unclaimed reference throws',
        () => ids.settle(`swtest-never-${randomBytes(4).toString('hex')}`, result), 'INVALID_REQUEST');

    // Release frees it — only ever for a send that provably never left.
    const rel = `swtest-rel-${randomBytes(6).toString('hex')}`;
    await ids.claim(rel, 'BASE');
    await ids.release(rel);
    t('released reference is free again', await ids.lookup(rel), null);
    t('and can be claimed afresh', (await ids.claim(rel, 'BASE')).state, 'claimed');
    await ids.release(rel);

    // A claim that is never settled stays in flight. This is what holds a
    // reference after an unanswered request.
    const held = `swtest-held-${randomBytes(6).toString('hex')}`;
    await ids.claim(held, 'TRON');
    t('unsettled claim stays in flight', (await ids.lookup(held))?.state, 'in_flight');
    t('and refuses a retry', (await ids.claim(held, 'TRON')).state, 'in_flight');
    t('chain recorded', (await ids.lookup(held))?.chain, 'TRON');
    await ids.release(held);

    return { users: [u, cu], refs: [ref] };
}

async function main() {
    const wantDb = nodeProcess.argv.includes('--db');

    console.log('─'.repeat(72));
    console.log('PORT CONTRACT');
    console.log('─'.repeat(72));

    label = 'memory';
    await contract({
        shares: memoryPort(),
        clients: memoryClientPort(),
        ids: memoryIdempotencyPort(),
    });

    if (!wantDb) {
        console.log();
        console.log('  ⚠️  Prisma adapters NOT exercised. The memory ports above are a CLAIM');
        console.log('      about how Postgres behaves — above all that a duplicate insert');
        console.log('      fails rather than upserting. Re-run with --db against a');
        console.log('      development database to check the claim.');
        console.log();
        console.log('      First:  npx prisma generate');
        console.log('              npx tsc --noEmit         must stay at the 125 baseline');
        console.log('              npm run check:types      the conformance assertion');
        console.log('              npx prisma migrate dev --name smart_wallets');
    } else {
        console.log();
        label = 'prisma';
        let cleanup: (() => Promise<void>) | null = null;
        try {
            // The APP'S client, not a fresh one.
            //
            // `new PrismaClient()` is refused under Prisma 7: it needs a
            // driver adapter, and config/prisma.client.ts is where this
            // repo builds one (@prisma/adapter-pg over DATABASE_URL). A
            // second client here would also open a second pool and read a
            // different configuration than the app does — so the contract
            // would be checked against something production never uses.
            //
            // Imported lazily and untyped so the memory run above needs no
            // generated client at all.
            const mod = (await import('../../config/prisma.client')) as unknown as {
                default: unknown;
            };
            const { prismaPorts } = await import('../store/prisma');
            const prisma = mod.default;
            const ports = prismaPorts(prisma as never);
            const used = await contract({
                shares: ports.shares, clients: ports.clients, ids: ports.idempotency,
            });
            cleanup = async () => {
                const p = prisma as unknown as {
                    smartWalletShare: { deleteMany(a: unknown): Promise<unknown> };
                    smartWalletClient: { deleteMany(a: unknown): Promise<unknown> };
                    smartWalletTransfer: { deleteMany(a: unknown): Promise<unknown> };
                    $disconnect(): Promise<void>;
                };
                await p.smartWalletShare.deleteMany({ where: { userId: { startsWith: 'swtest-' } } });
                await p.smartWalletClient.deleteMany({ where: { userId: { startsWith: 'swtest-' } } });
                await p.smartWalletTransfer.deleteMany({ where: { reference: { startsWith: 'swtest-' } } });
                await p.$disconnect();
                console.log(`\n  cleaned up ${used.users.length} test users and their references`);
            };
        } catch (err) {
            fail += 1;
            console.log(`FAIL [prisma] could not run: ${(err as Error).message.slice(0, 200)}`);
            console.log('      "needs to be constructed with..."  → a Prisma 7 adapter problem');
            console.log('                                             in config/prisma.client.ts');
            console.log('      "has no exported member"           → npx prisma generate');
            console.log('      "does not exist in the current database" → run the migration');
            console.log('      a connection error                 → check DATABASE_URL');
        }
        if (cleanup) {
            try { await cleanup(); } catch (err) {
                console.log(`  ⚠️  cleanup failed: ${(err as Error).message.slice(0, 120)}`);
                console.log('      Rows under swtest-* may remain. They are inert but untidy.');
            }
        }
    }

    console.log();
    console.log('─'.repeat(72));
    console.log(`  ${pass} passed, ${fail} failed`);
    console.log('─'.repeat(72));
    if (fail) nodeProcess.exit(1);
}

void main();
