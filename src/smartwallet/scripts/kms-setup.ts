import 'dotenv/config';
/* eslint-disable no-console */
/**
 * ═══════════════════════════════════════════════════════════════════════
 *  Create the data key, wrapped by KMS
 * ═══════════════════════════════════════════════════════════════════════
 *
 *     npx ts-node src/smartwallet/scripts/kms-setup.ts            (shows the gcloud steps)
 *     npx ts-node src/smartwallet/scripts/kms-setup.ts --create   (generates and wraps)
 *     npx ts-node src/smartwallet/scripts/kms-setup.ts --verify   (checks what is configured)
 *
 * --create generates 32 random bytes locally, asks KMS to wrap them, and
 * prints the WRAPPED blob. The plaintext key is never printed and never
 * written anywhere: once this process exits, only KMS can recover it.
 *
 * ⚠️ Run --create ONCE. A second run makes a different data key, and every
 * share encrypted under the first becomes unreadable. If one already
 * exists, rotate instead: keep both configured, run rotate() over the
 * rows, then drop the old.
 */

import { randomBytes } from 'crypto';
import { classify, redact, SmartWalletError } from '../core/errors';
import { env, nodeProcess } from '../core/env';
import { kmsKeyProvider, type KmsClient } from '../store/kms';

declare const console: { log(...a: unknown[]): void };

const line = (c = '─') => console.log(c.repeat(72));
const argv = nodeProcess.argv.slice(2);
const CREATE = argv.includes('--create');
const VERIFY = argv.includes('--verify');

const optionalImport = new Function('s', 'return import(s)') as (s: string) => Promise<unknown>;

const PROJECT = env('GCP_PROJECT_ID') ?? 'thinking-glass-476205-m2';
const LOCATION = env('SMARTWALLET_KMS_LOCATION') ?? 'us-central1';
const KEYRING = env('SMARTWALLET_KMS_KEYRING') ?? 'vyre';
const KEY = env('SMARTWALLET_KMS_KEY_NAME') ?? 'smartwallet-shares';
const KEY_PATH = `projects/${PROJECT}/locations/${LOCATION}/keyRings/${KEYRING}/cryptoKeys/${KEY}`;

function printSetup(): void {
    line();
    console.log('ONE-TIME GCP SETUP');
    line();
    console.log('  The key lives in Google and is never exported. Access is an IAM');
    console.log('  binding, so revoking it is removing a binding rather than rotating');
    console.log('  a secret.');
    console.log();
    console.log(`  gcloud kms keyrings create ${KEYRING} \\`);
    console.log(`    --location=${LOCATION} --project=${PROJECT}`);
    console.log();
    console.log(`  gcloud kms keys create ${KEY} \\`);
    console.log(`    --keyring=${KEYRING} --location=${LOCATION} --project=${PROJECT} \\`);
    console.log('    --purpose=encryption');
    console.log();
    console.log('  Then grant BOTH runtimes. They have different service accounts, and');
    console.log('  the VM is the one that runs the workers:');
    console.log();
    console.log(`  gcloud kms keys add-iam-policy-binding ${KEY} \\`);
    console.log(`    --keyring=${KEYRING} --location=${LOCATION} --project=${PROJECT} \\`);
    console.log('    --member=serviceAccount:<CLOUD_RUN_SA> \\');
    console.log('    --role=roles/cloudkms.cryptoKeyDecrypter');
    console.log();
    console.log('  …and again with <VM_SA>. Decrypter only — nothing needs to encrypt');
    console.log('  after --create has run once, so do not grant more than that.');
    console.log();
    console.log('  npm install @google-cloud/kms --legacy-peer-deps');
    console.log();
    console.log('  (--legacy-peer-deps for the pre-existing @casl/prisma conflict, not');
    console.log('   for anything to do with KMS.)');
    line();
}

async function client(): Promise<KmsClient> {
    const mod = (await optionalImport('@google-cloud/kms')) as {
        KeyManagementServiceClient: new () => KmsClient;
    };
    return new mod.KeyManagementServiceClient();
}

async function main() {
    line();
    console.log(`SMART WALLET KMS — ${CREATE ? '⚠️  CREATES A DATA KEY' : VERIFY ? 'VERIFY' : 'SETUP STEPS'}`);
    line();
    console.log(`  project   ${PROJECT}`);
    console.log(`  key       ${KEY_PATH}`);
    console.log();

    // ── verify what is configured ────────────────────────────────────
    if (VERIFY) {
        const keyName = env('SMARTWALLET_KMS_KEY');
        const wrapped = env('SMARTWALLET_WRAPPED_DEK');
        const keyId = env('SMARTWALLET_KMS_KEY_ID') ?? 'kms1';
        const envKeys = env('SMARTWALLET_KEYS');

        console.log(`  SMARTWALLET_KMS_KEY      ${keyName ?? '— not set'}`);
        console.log(`  SMARTWALLET_WRAPPED_DEK  ${wrapped ? `set (${wrapped.length} chars)` : '— not set'}`);
        console.log(`  SMARTWALLET_KMS_KEY_ID   ${keyId}`);
        console.log(`  SMARTWALLET_KEYS         ${envKeys ? 'set (kept as a readable fallback)' : '— not set'}`);
        console.log();

        if (!keyName || !wrapped) {
            console.log('  KMS is not configured, so the env provider is in use.');
            console.log('  That is fine and supported. Run --create to move to KMS.');
            line();
            return;
        }

        console.log('  unwrapping…');
        try {
            const provider = await kmsKeyProvider({
                keyName, wrappedDek: wrapped, keyId, client: await client(),
            });
            console.log(`  ✓ unwrapped. ${provider.current().key.length} bytes, keyId ${provider.current().keyId}`);
            console.log(`    last unwrapped ${provider.lastUnwrappedAt()?.toISOString()}`);
            console.log();
            if (envKeys) {
                console.log('  Both are configured, so this is mid-rotation: new writes go to');
                console.log('  KMS and env-written rows stay readable. Drop SMARTWALLET_KEYS');
                console.log('  only once no share row carries its keyId.');
            } else {
                console.log('  KMS alone. Any share still written under an env key would now');
                console.log('  be unreadable — check before assuming the rotation finished.');
            }
        } catch (err) {
            console.log();
            console.log(`  ✗ ${classify(err)}`);
            if (err instanceof SmartWalletError && err.meta.detail) {
                console.log(`    ${String(err.meta.detail)}`);
            }
            nodeProcess.exit(1);
        }
        line();
        return;
    }

    if (!CREATE) {
        printSetup();
        console.log();
        console.log('  Then:  --create   generate and wrap the data key');
        console.log('         --verify   check what is configured and that it unwraps');
        line();
        return;
    }

    // ── create ───────────────────────────────────────────────────────
    if (env('SMARTWALLET_WRAPPED_DEK')) {
        console.log('  ✗ SMARTWALLET_WRAPPED_DEK is already set.');
        console.log();
        console.log('  Creating a second data key would make every share encrypted under');
        console.log('  the first UNREADABLE. Nothing has been created.');
        console.log();
        console.log('  To replace it, rotate rather than recreate: generate the new key');
        console.log('  with a different SMARTWALLET_KMS_KEY_ID, keep both configured, run');
        console.log('  rotate() over the share rows, then drop the old one.');
        nodeProcess.exit(1);
    }

    console.log('  generating 32 random bytes locally…');
    const dek = randomBytes(32);

    console.log('  asking KMS to wrap them…');
    let wrapped: string;
    try {
        const kms = await client();
        const [response] = await kms.encrypt({ name: KEY_PATH, plaintext: dek });
        const ciphertext = response?.ciphertext;
        if (!ciphertext) throw new Error('KMS returned no ciphertext.');
        wrapped = typeof ciphertext === 'string'
            ? ciphertext
            : Buffer.from(ciphertext).toString('base64');
    } catch (err) {
        console.log();
        console.log(`  ✗ ${redact((err as Error).message).slice(0, 220)}`);
        console.log();
        console.log('  A 403 here means the service account lacks');
        console.log('  roles/cloudkms.cryptoKeyEncrypter on this key. A NOT_FOUND means the');
        console.log('  key, keyring or location does not match — note that a keyring cannot');
        console.log('  be moved between locations after it is created.');
        nodeProcess.exit(1);
    }

    // The plaintext DEK is deliberately never printed. From here only KMS
    // can recover it, which is the entire point.
    console.log();
    console.log('  ✓ wrapped. Put these in .env:');
    console.log();
    console.log(`SMARTWALLET_KMS_KEY=${KEY_PATH}`);
    console.log(`SMARTWALLET_KMS_KEY_ID=${env('SMARTWALLET_KMS_KEY_ID') ?? 'kms1'}`);
    console.log(`SMARTWALLET_WRAPPED_DEK=${wrapped}`);
    console.log();
    line();
    console.log('WHAT TO DO WITH THESE');
    line();
    console.log('  The wrapped blob above is NOT a secret in the way SMARTWALLET_KEYS is.');
    console.log('  Without IAM access to the key it is inert, which is why it can sit in');
    console.log('  .env and in a backup without the same care.');
    console.log();
    console.log('  The plaintext key was never printed and is not on this machine. Only');
    console.log('  KMS can recover it.');
    console.log();
    console.log('  If shares already exist under SMARTWALLET_KEYS, KEEP that variable.');
    console.log('  Both configured means new writes go to KMS while the old rows stay');
    console.log('  readable — that is the rotation. Removing it now would make every');
    console.log('  existing share unreadable.');
    console.log();
    console.log('  Then:  --verify   confirm it unwraps from this machine');
    line();
}

void main().catch((err) => {
    console.log(`\nunexpected: ${classify(err)} — ${redact((err as Error).message).slice(0, 200)}`);
    nodeProcess.exit(1);
});
