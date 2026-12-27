import 'dotenv/config';
/* eslint-disable no-console */
/**
 * ═══════════════════════════════════════════════════════════════════════
 *  Provision one real wallet, end to end
 * ═══════════════════════════════════════════════════════════════════════
 *
 *     npx ts-node src/smartwallet/scripts/provision-probe.ts              (dry run)
 *     npx ts-node src/smartwallet/scripts/provision-probe.ts --provision  (writes)
 *     npx ts-node src/smartwallet/scripts/provision-probe.ts --inspect <userId>
 *
 * ⚠️ --provision WRITES to Tatum AND to the database. It creates a client,
 * generates MPC shares, backs them up, and stores all four encrypted. The
 * userId is prefixed `swprobe-` so it is obviously not a real user.
 *
 * This is the first time shares are stored for real, and the first run of
 * the sequence that must not be interrupted: generate, store, confirm,
 * back up, store, confirm. provision() resumes rather than restarting, and
 * refuses to regenerate when only some curves are held — regenerating
 * there would mint a different wallet and strand anything at the first
 * address.
 *
 * ── What it settles ──────────────────────────────────────────────────
 *
 * Which keys `getClientDetails().metadata.namespaces` actually carries.
 * config/chains.ts expects eip155, solana and tron. The documentation
 * shows only eip155, solana, tron and bip122, and bip122 was the one that
 * would have handed a Litecoin deposit a Bitcoin address. Bitcoin and
 * Litecoin are out of scope now, but the same reasoning applies to
 * whatever comes back here: a namespace we did not expect, or an expected
 * one that is missing, is a deposit address we would get wrong.
 *
 * It also reports whether the existing activation client is
 * account-abstracted, which decides whether sponsorship applies at all
 * and which no earlier probe could read.
 */

import { allChains, namespaceFor, type ChainKey } from '../config/chains';
import { custodian, forClient, tatumApiKey } from '../core/sdk';
import { classify, redact, SmartWalletError } from '../core/errors';
import { env, nodeProcess } from '../core/env';
import { envKeyProvider, shareStore, type KeyProvider } from '../store/shares';
import { keyProviderFromEnv } from '../store/kms';
import { clientStore } from '../store/clients';
import { provisioner, tatumWalletApi } from '../wallet/provision';
import { prismaPorts } from '../store/prisma';

declare const console: { log(...a: unknown[]): void };

const line = (c = '─') => console.log(c.repeat(72));
const argv = nodeProcess.argv.slice(2);
const DO_IT = argv.includes('--provision');
const INSPECT = argv.includes('--inspect') ? argv[argv.indexOf('--inspect') + 1] : null;
/**
 * Proves the backup rebuilds the signing shares, and keeps nothing.
 *
 * Reads the stored backup shares and asks Tatum to recover from them, then
 * discards the result. Non-destructive on purpose: a real recovery
 * replaces the stored signing shares, and doing that to prove a point
 * risks breaking a working wallet.
 */
const VERIFY_BACKUP = argv.includes('--verify-backup') ? argv[argv.indexOf('--verify-backup') + 1] : null;

function report(err: unknown): void {
    console.log(`  ✗ ${classify(err)}`);
    if (err instanceof SmartWalletError) {
        if (err.meta.providerStatus !== undefined) console.log(`    providerStatus  ${String(err.meta.providerStatus)}`);
        if (err.meta.detail) console.log(`    detail          ${String(err.meta.detail)}`);
        if (err.meta.step) console.log(`    step            ${String(err.meta.step)}`);
    } else {
        console.log(`    ${redact((err as Error).message).slice(0, 240)}`);
    }
}

async function main() {
    line();
    console.log(`SMART WALLET PROVISIONING — ${DO_IT ? '⚠️  WRITES' : INSPECT ? 'INSPECT' : VERIFY_BACKUP ? 'VERIFY BACKUP' : 'DRY RUN'}`);
    line();

    // ── pre-flight, before anything is created ───────────────────────
    const problems: string[] = [];
    try { tatumApiKey(); } catch (e) { problems.push((e as Error).message); }
    const hasKms = Boolean(env('SMARTWALLET_KMS_KEY') && env('SMARTWALLET_WRAPPED_DEK'));
    const hasEnvKeys = Boolean(env('SMARTWALLET_KEYS'));

    if (!hasKms && !hasEnvKeys && (DO_IT || INSPECT || VERIFY_BACKUP)) {
        problems.push(
            'Neither SMARTWALLET_KMS_KEY + SMARTWALLET_WRAPPED_DEK nor SMARTWALLET_KEYS ' +
            'is set. Shares cannot be stored without one of them, and a wallet generated ' +
            'with nowhere to put its share is lost the moment this process exits.',
        );
    } else if (hasEnvKeys) {
        try { envKeyProvider().current(); } catch (e) { problems.push((e as Error).message); }
    }
    // Only when something is going to be written. A dry run reads nothing
    // and should be runnable anywhere, including by someone deciding
    // whether to run it at all.
    if ((DO_IT || INSPECT || VERIFY_BACKUP) && !env('DATABASE_URL')) problems.push('DATABASE_URL is not set.');

    /**
     * Whichever is configured, KMS preferred — NOT envKeyProvider directly.
     *
     * This read envKeyProvider() at first, so setting up KMS and then
     * running this would have silently gone on using the env key. A probe
     * that ignores the thing it was just configured with is worse than one
     * that fails.
     */
    let keys: KeyProvider | null = null;
    if (hasKms || hasEnvKeys) {
        try {
            keys = await keyProviderFromEnv({ envProvider: () => envKeyProvider() });
        } catch (e) {
            problems.push((e as Error).message);
        }
    }

    if (problems.length) {
        for (const p of problems) console.log(`  ✗ ${p}`);
        console.log();
        console.log('  Either source works:');
        console.log('    KMS  npx ts-node src/smartwallet/scripts/kms-setup.ts --create');
        console.log('    env  node -e "console.log(\'k1:\' + require(\'crypto\').randomBytes(32).toString(\'base64\'))"');
        nodeProcess.exit(1);
    }

    const source = hasKms ? (hasEnvKeys ? 'KMS, with env kept readable (mid-rotation)' : 'KMS') : 'env';
    console.log(`  key source       ${source}`);
    console.log(`  encryption key   ${keys ? keys.current().keyId + ' (32 bytes, AES-256-GCM)' : '— none (needed only to write)'}`);
    console.log(`  chains           ${allChains().length}, in ${new Set(allChains().map((c) => c.namespace)).size} namespaces`);
    console.log();

    /**
     * Wired only when something is actually going to touch the database.
     *
     * A dry run prints what it WOULD do and needs no database and no
     * generated Prisma client — which is the whole value of being able to
     * read it before running it. Importing at the top made the dry run
     * fail wherever Prisma was ungenerated, for no reason at all.
     */
    async function wire() {
        const prismaMod = (await import('../../config/prisma.client')) as unknown as { default: unknown };
        const ports = prismaPorts(prismaMod.default as never);
        if (!keys) throw new SmartWalletError('INVALID_REQUEST', 'No key provider resolved.');
        const shares = shareStore(ports.shares, keys);
        const clients = clientStore(ports.clients, keys);
        const api = tatumWalletApi({ custodian: custodian as never, forClient: forClient as never });
        return { shares, clients, prov: provisioner({ api, clients, shares }) };
    }

    // ── inspect an existing one ──────────────────────────────────────
    if (INSPECT) {
        const { clients, prov } = await wire();
        const status = await prov.status(INSPECT);
        console.log(`  userId        ${INSPECT}`);
        console.log(`  state         ${status.state}`);
        console.log(`  clientId      ${status.clientId ?? '—'}`);
        console.log(`  signing       ${status.signingCurves.join(', ') || 'none'}`);
        console.log(`  backup        ${status.backupCurves.join(', ') || 'none'}`);
        console.log(`  ready to sign ${await prov.isReadyToSign(INSPECT)}`);
        if (status.missing.length) {
            console.log('  missing:');
            for (const m of status.missing) console.log(`    - ${m}`);
        }
        const record = await clients.get(INSPECT);
        if (record) {
            console.log(`  accountAbstracted ${record.isAccountAbstracted}`);
            // Marked, not just listed. An operator copying an address out of
            // this output needs to know which ones we can sweep: the raw
            // map includes namespaces Tatum derived but we cannot send
            // from, and XRP has no send path at all.
            const served = new Set<string>(allChains().map((c) => String(c.namespace)));
            console.log('  addresses:');
            for (const [ns, addr] of Object.entries(record.addresses)) {
                const mark = served.has(ns) ? '✓' : '✗';
                console.log(`    ${mark} ${ns.padEnd(8)} ${addr}`);
            }
            const unserved = Object.keys(record.addresses).filter((ns) => !served.has(ns));
            if (unserved.length) {
                console.log();
                console.log(`  ✗ = NOT served: ${unserved.join(', ')}. Do not give these to a user.`);
                console.log('    Tatum derived them; we have no send path. Funds arriving there');
                console.log('    come back only through key eject.');
            }
        }
        line();
        return;
    }

    // ── prove the backup, keep nothing ───────────────────────────────
    if (VERIFY_BACKUP) {
        const { prov } = await wire();
        console.log(`  userId  ${VERIFY_BACKUP}`);
        console.log();
        console.log('  Reading the stored BACKUP shares and asking Tatum to rebuild the');
        console.log('  signing shares from them. The result is discarded — the stored');
        console.log('  signing shares are not touched.');
        console.log();
        console.log('  verifying…');

        const result = await prov.verifyBackup(VERIFY_BACKUP);
        console.log();
        if (result.ok) {
            console.log(`  ✓ the backup rebuilds both curves: ${result.curves.join(', ')}`);
            console.log('    The recovered shares were not stored. Recovery works.');
            console.log();
            console.log('    Worth re-running after any change to backup handling. A backup');
            console.log('    that worked once is not a backup that works.');
        } else {
            console.log('  ✗ the backup did NOT rebuild a usable wallet');
            console.log(`    curves recovered: ${result.curves.join(', ') || 'none'}`);
            console.log(`    ${result.reason ?? ''}`);
            console.log();
            console.log('    ⚠️  This wallet cannot be recovered if its signing shares are');
            console.log('        lost, and cannot be ejected either. Do not let a real user');
            console.log('        onto a wallet in this state.');
            line();
            nodeProcess.exit(1);
        }
        line();
        return;
    }

    const userId = `swprobe-${Date.now()}`;

    if (!DO_IT) {
        line();
        console.log('WHAT --provision WOULD DO');
        line();
        console.log(`  userId  ${userId}  (prefixed so it is obviously not a real user)`);
        console.log();
        console.log('   1. POST /v4/wallets/clients          { isAccountAbstracted: true }');
        console.log('   2. generateWallet()                  → SECP256K1 + ED25519 shares');
        console.log('   3. STORE both, encrypted             ← before confirming, so a failed');
        console.log('                                          confirm does not lose them');
        console.log('   4. updateSigningSharePairs           STORED_CLIENT');
        console.log('   5. backupWallet()                    → two more shares');
        console.log('   6. STORE both, encrypted');
        console.log('   7. updateBackupSharePairs            STORED_CLIENT_BACKUP_SHARE');
        console.log('   8. getClientDetails()                → cache the addresses');
        console.log();
        console.log('  Four encrypted shares written to SmartWalletShare, one row to');
        console.log('  SmartWalletClient. No funds anywhere near this.');
        console.log();
        console.log('  Nothing is printed in plaintext: not a share, not the clientApiKey.');
        console.log();
        console.log('  Re-run with --provision to do it.');
        line();
        return;
    }

    // ── the real thing ───────────────────────────────────────────────
    const { clients, prov } = await wire();
    console.log(`  provisioning ${userId}…`);
    console.log();
    const started = Date.now();
    try {
        const ref = await prov.provision(userId);
        console.log(`  ✓ provisioned in ${((Date.now() - started) / 1000).toFixed(1)}s`);
        console.log(`    clientId          ${ref.clientId}`);
        console.log(`    accountAbstracted ${ref.isAccountAbstracted}`);
    } catch (err) {
        console.log();
        report(err);
        console.log();
        const status = await prov.status(userId);
        console.log(`  state after the failure: ${status.state}`);
        if (status.signingCurves.length) {
            console.log(`  shares ALREADY STORED: ${status.signingCurves.join(', ')}`);
            console.log('  Those are safe. Re-running --provision resumes from here rather');
            console.log('  than regenerating, so nothing is lost — but do NOT delete the rows:');
            console.log('  a share deleted is a wallet that cannot be recovered.');
        }
        for (const m of status.missing) console.log(`    - ${m}`);
        nodeProcess.exit(1);
    }

    // ── what came back ───────────────────────────────────────────────
    console.log();
    line();
    console.log('THE NAMESPACES, WHICH IS WHAT THIS SETTLES');
    line();

    const record = await clients.get(userId);
    const got = Object.keys(record?.addresses ?? {}).sort();
    // string[], not Namespace[]: it is compared against keys that came back
    // from Tatum, and the whole point is to notice one we did not expect.
    // Typed as Namespace[] the comparison would not compile, and forcing it
    // would assert the answer we are trying to check.
    const want: string[] = [...new Set(allChains().map((c) => String(c.namespace)))].sort();

    for (const [ns, addr] of Object.entries(record?.addresses ?? {})) {
        const expected = want.includes(ns);
        console.log(`  ${expected ? '✓' : '?'} ${ns.padEnd(8)} ${addr}`);
    }
    console.log();
    const missing = want.filter((w) => !got.includes(w));
    const extra = got.filter((g) => !want.includes(g));

    if (!missing.length && !extra.length) {
        console.log('  Exactly the three namespaces chains.ts expects. Nothing to change.');
    }
    if (missing.length) {
        console.log(`  ⚠️  EXPECTED BUT ABSENT: ${missing.join(', ')}`);
        console.log('      A chain mapped to a missing namespace has no deposit address, and');
        console.log('      addressFor() will throw NO_WALLET for it. Those chains cannot be');
        console.log('      served until this is understood.');
    }
    if (extra.length) {
        console.log(`  ?   UNEXPECTED: ${extra.join(', ')}`);
        console.log('      Harmless, but worth knowing what they are before assuming.');
    }

    console.log();
    console.log('  Which address each chain resolves to:');
    for (const c of allChains()) {
        const addr = record?.addresses[namespaceFor(c.key as ChainKey)];
        console.log(`    ${c.key.padEnd(10)} ${namespaceFor(c.key as ChainKey).padEnd(8)} ${addr ?? '— NONE'}`);
    }

    console.log();
    line();
    console.log('NEXT');
    line();
    console.log('  The backup exists but has NOT been proven. Tatum\'s own guidance is to');
    console.log('  test recovery rather than assume it, and a backup nobody has restored is');
    console.log('  a backup nobody should trust. recoverWallet() against this wallet is the');
    console.log('  check, and it is worth doing on this throwaway before any real user.');
    console.log();
    console.log(`  Inspect it any time:  --inspect ${userId}`);
    line();
}

void main().catch((err) => {
    console.log(`\nunexpected: ${classify(err)} — ${redact((err as Error).message).slice(0, 200)}`);
    nodeProcess.exit(1);
});
