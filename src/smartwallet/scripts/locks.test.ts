import 'dotenv/config';
/* eslint-disable no-console */
/**
 * The provisioning lock.
 *
 * One test here matters more than the rest: TWO CONCURRENT PROVISIONS FOR
 * ONE USER MUST CALL createClient ONCE. That is not a style preference. The
 * clientApiKey comes back from createClient and never again, and the
 * custodian API has no delete, so a second client is stranded at Tatum
 * permanently — listed, unusable, unremovable. It has happened on the live
 * account already.
 *
 * Everything else here exists to keep that one true under failure.
 */
import { lockStore, memoryLockPort, STALE_AFTER_MS } from '../store/locks';
import { provisioner } from '../wallet/provision';
import { clientStore, memoryClientPort } from '../store/clients';
import { shareStore, memoryPort as memorySharePort, envKeyProvider } from '../store/shares';
import { SmartWalletError } from '../core/errors';
import { nodeProcess } from '../core/env';
import { randomBytes } from 'crypto';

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

const defer = () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    return { gate, release };
};

async function main() {
    /* ── the basics ─────────────────────────────────────────────────── */
    {
        const port = memoryLockPort();
        const locks = lockStore({ port });
        const got = await locks.withLock('u1', async () => 'done');
        t('withLock returns the function result', got, 'done');
        t('and releases afterwards', port.size(), 0);
    }
    {
        const port = memoryLockPort();
        const locks = lockStore({ port });
        await refuses('a failure inside the lock propagates',
            () => locks.withLock('u1', async () => { throw new Error('boom'); }), 'boom');
        t('and the lock is STILL released', port.size(), 0);
    }
    {
        const locks = lockStore({ port: memoryLockPort() });
        await refuses('an empty userId is refused',
            () => locks.withLock('', async () => 1), 'INVALID_REQUEST');
    }

    /* ── contention ─────────────────────────────────────────────────── */
    {
        const port = memoryLockPort();
        const locks = lockStore({ port, holder: 'worker-1' });
        const { gate, release } = defer();

        const first = locks.withLock('u1', async () => { await gate; return 'first'; });
        await new Promise((r) => setTimeout(r, 5));   // let it take the lock

        await refuses('a second caller is refused while the first holds it',
            () => locks.withLock('u1', async () => 'second'), 'PROVISION_IN_PROGRESS');
        await refuses('and the message names the holder',
            () => locks.withLock('u1', async () => 'second'), 'worker-1');

        release();
        t('the first still completes', await first, 'first');
        t('and the lock is free again', port.size(), 0);
    }
    {
        // A different user is never blocked by another's lock.
        const port = memoryLockPort();
        const locks = lockStore({ port });
        const { gate, release } = defer();
        const a = locks.withLock('u1', async () => { await gate; return 'a'; });
        await new Promise((r) => setTimeout(r, 5));
        t('another user proceeds freely', await locks.withLock('u2', async () => 'b'), 'b');
        release();
        await a;
    }

    /* ── staleness ──────────────────────────────────────────────────── */
    {
        /**
         * A process that dies mid-provision leaves its row behind. Without
         * a steal that user could never be provisioned again — which is a
         * worse outcome than the race this file prevents, because it has no
         * manual remedy either.
         */
        const port = memoryLockPort();
        await port.insert('u1', 'crashed-worker');
        const later = () => new Date(Date.now() + STALE_AFTER_MS + 1000);
        const locks = lockStore({ port, now: later });
        t('a stale lock is taken over', await locks.withLock('u1', async () => 'ok'), 'ok');
        t('and released by the new holder', port.size(), 0);
    }
    {
        const port = memoryLockPort();
        await port.insert('u1', 'live-worker');
        const barelyLater = () => new Date(Date.now() + STALE_AFTER_MS - 5000);
        const locks = lockStore({ port, now: barelyLater });
        await refuses('a lock just short of stale is NOT taken over',
            () => locks.withLock('u1', async () => 'ok'), 'PROVISION_IN_PROGRESS');
        t('and is left where it was', port.size(), 1);
    }
    {
        /**
         * Several processes finding the same stale lock must not all steal
         * it — that would recreate the race under a different name.
         */
        const port = memoryLockPort();
        await port.insert('u1', 'crashed');
        const later = () => new Date(Date.now() + STALE_AFTER_MS + 1000);
        const locks = lockStore({ port, now: later });

        // No gate here. The first version held one open and awaited
        // allSettled BEFORE releasing it, so nothing ever resolved, main()
        // never returned, and node drained its loop and exited 0 with no
        // summary printed — a suite that passes by saying nothing.
        const results = await Promise.allSettled([
            locks.withLock('u1', async () => { await new Promise((r) => setTimeout(r, 15)); return 'A'; }),
            locks.withLock('u1', async () => { await new Promise((r) => setTimeout(r, 15)); return 'B'; }),
        ]);
        const ok = results.filter((r) => r.status === 'fulfilled').length;
        t('exactly one of two stealers succeeds', ok, 1);
        t('and the loser says why',
          results.filter((r) => r.status === 'rejected')
                 .every((r) => (r as PromiseRejectedResult).reason.code === 'PROVISION_IN_PROGRESS'), true);
        t('the stolen lock is released by whoever won', port.size(), 0);
    }

    /* ══ THE ONE THAT MATTERS ═══════════════════════════════════════════ */
    {
        /**
         * Two wallet creations landing at once for one user — a signup
         * making USDC and USDT wallets in parallel, which lazy provisioning
         * makes routine.
         *
         * Without the lock both read "no client", both call createClient,
         * and the second client is stranded at Tatum forever. This asserts
         * the call count, not the outcome, because the outcome looks
         * correct either way: one database row, one usable wallet, and a
         * dead client nobody notices until an audit.
         */
        let createCalls = 0;
        const shareSet = () => ({
            SECP256K1: { share: 'secp-' + randomBytes(8).toString('hex'), id: 'sp-secp' },
            ED25519:   { share: 'ed-'   + randomBytes(8).toString('hex'), id: 'sp-ed' },
        });
        const api = {
            async createClient() {
                createCalls += 1;
                // A real createClient takes time; without that the race can
                // close by accident and the test would pass for the wrong
                // reason — measured at ~31s live, 20ms is enough here.
                await new Promise((r) => setTimeout(r, 20));
                return { id: `client-${createCalls}`, clientApiKey: `key-${createCalls}`, isAccountAbstracted: true };
            },
            async generateWallet() { return shareSet(); },
            async confirmSigningStored() { /* no-op */ },
            async backupWallet() { return shareSet(); },
            async confirmBackupStored() { /* no-op */ },
            async addresses() {
                return {
                    eip155: '0x46862B23412C10Bb282E8b629161a03fd6E9740B',
                    solana: 'GyyLnMtftEu3cR8n2oz2RaoExD9PJHSFQxyZVvkeuQqW',
                    tron:   'THuKqGnNj5RwowUSW2VVnSFM34qfD8JZhE',
                };
            },
            async recoverWallet() { return shareSet(); },
        };

        const key = envKeyProvider(`k1:${randomBytes(32).toString('base64')}`);
        const build = () => {
            const clients = clientStore(memoryClientPort(), key);
            const shares = shareStore(memorySharePort(), key);
            const port = memoryLockPort();
            const locks = lockStore({ port, holder: 'test' });
            return { clients, shares, locks, port };
        };

        const b = build();
        const prov = provisioner({
            api: api as never, clients: b.clients, shares: b.shares, locks: b.locks,
        });

        const outcomes = await Promise.allSettled([
            prov.provision('racer'),
            prov.provision('racer'),
        ]);

        t('createClient was called EXACTLY ONCE', createCalls, 1);
        const fulfilled = outcomes.filter((o) => o.status === 'fulfilled').length;
        t('at least one provision succeeded', fulfilled >= 1, true);
        const codes = outcomes
            .filter((o): o is PromiseRejectedResult => o.status === 'rejected')
            .map((o) => (o.reason as SmartWalletError).code);
        t('any loser says why, and says it is retryable',
          codes.every((c) => c === 'PROVISION_IN_PROGRESS'), true);
        t('exactly one client row exists', (await b.clients.get('racer'))?.clientId, 'client-1');
        t('and the lock is not left behind', b.port.size(), 0);
    }
    {
        // Without a lock the same race creates two. Pinned so that removing
        // the lock fails a test rather than quietly costing a client.
        let createCalls = 0;
        const shareSet2 = () => ({
            SECP256K1: { share: 'secp-' + randomBytes(8).toString('hex'), id: 'sp-secp' },
            ED25519:   { share: 'ed-'   + randomBytes(8).toString('hex'), id: 'sp-ed' },
        });
        const api = {
            async createClient() {
                createCalls += 1;
                await new Promise((r) => setTimeout(r, 20));
                return { id: `c${createCalls}`, clientApiKey: `k${createCalls}`, isAccountAbstracted: true };
            },
            async generateWallet() { return shareSet2(); },
            async confirmSigningStored() { /* no-op */ },
            async backupWallet() { return shareSet2(); },
            async confirmBackupStored() { /* no-op */ },
            async addresses() { return { eip155: '0xEVM', solana: 'SoL', tron: 'TRx' }; },
            async recoverWallet() { return shareSet2(); },
        };
        const key = envKeyProvider(`k1:${randomBytes(32).toString('base64')}`);
        const prov = provisioner({
            api: api as never,
            clients: clientStore(memoryClientPort(), key),
            shares: shareStore(memorySharePort(), key),
            // no locks
        });
        await Promise.allSettled([prov.provision('racer2'), prov.provision('racer2')]);
        t('UNLOCKED, the same race strands a second client', createCalls, 2);
    }

    console.log(`\n${pass} passed, ${fail} failed`);
    if (fail) nodeProcess.exit(1);
}

void main();
