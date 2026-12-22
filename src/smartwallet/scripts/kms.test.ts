import 'dotenv/config';
/* eslint-disable no-console */
/**
 * The KMS key provider, against a fake KMS. No network, no GCP, no
 * @google-cloud/kms needed.
 *
 * The behaviours worth pinning are the refusals and the rotation path:
 * a wrong-length DEK must be rejected rather than used, a failed refresh
 * must DROP the key rather than carry on with a stale one, and a
 * composite must never let a fallback become the write key.
 */
import { randomBytes } from 'crypto';
import { compositeKeyProvider, kmsKeyProvider, type KmsClient } from '../store/kms';
import { decryptShare, encryptShare, envKeyProvider } from '../store/shares';
import { SmartWalletError } from '../core/errors';
import { nodeProcess } from '../core/env';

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
        console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${ok ? '' : `  got=${msg.slice(0, 90)}`}`);
    }
};

const DEK = randomBytes(32);
const KEY_NAME = 'projects/p/locations/us-central1/keyRings/vyre/cryptoKeys/smartwallet-shares';

/** A fake KMS: wrapping is just a label, so the test checks our side. */
function fakeKms(opts: { dek?: Buffer; fail?: boolean; calls?: string[] } = {}): KmsClient {
    return {
        async decrypt({ name }) {
            opts.calls?.push('decrypt');
            if (opts.fail) throw Object.assign(new Error('PERMISSION_DENIED: 403'), { code: 7 });
            if (name !== KEY_NAME) throw new Error('NOT_FOUND: key');
            return [{ plaintext: opts.dek ?? DEK }];
        },
        async encrypt({ plaintext }) {
            opts.calls?.push('encrypt');
            return [{ ciphertext: Buffer.from(`wrapped:${Buffer.from(plaintext as never).toString('base64')}`) }];
        },
    };
}

async function main() {
    const wrapped = Buffer.from('anything').toString('base64');

    // ── the happy path ───────────────────────────────────────────────
    {
        const calls: string[] = [];
        const kms = await kmsKeyProvider({
            keyName: KEY_NAME, wrappedDek: wrapped, keyId: 'kms1', client: fakeKms({ calls }),
        });
        t('unwraps once at construction', calls, ['decrypt']);
        t('exposes our keyId, not the KMS name', kms.current().keyId, 'kms1');
        t('the key is the unwrapped DEK', kms.current().key.equals(DEK), true);
        t('32 bytes', kms.current().key.length, 32);
        t('byId finds its own', kms.byId('kms1')?.equals(DEK), true);
        t('byId refuses another', kms.byId('kms2'), null);
        t('records when it unwrapped', kms.lastUnwrappedAt() !== null, true);

        // current() must not go to the network — it is called per share read.
        kms.current(); kms.current(); kms.current();
        t('current() makes no further calls', calls, ['decrypt']);

        // And it really encrypts: a share written under it reads back.
        const share = 'mpc-share-' + randomBytes(12).toString('hex');
        const blob = encryptShare(share, kms);
        t('encrypts with the KMS key', decryptShare(blob.blob, kms), share);
        t('envelope carries the keyId', blob.blob.startsWith('v1.kms1.'), true);
    }

    // ── refusals ─────────────────────────────────────────────────────
    await refuses('no key name', () => kmsKeyProvider({ keyName: '', wrappedDek: wrapped, keyId: 'k' }), 'key name is required');
    await refuses('no wrapped dek', () => kmsKeyProvider({ keyName: KEY_NAME, wrappedDek: '', keyId: 'k' }), 'wrapped DEK is required');
    await refuses('no keyId', () => kmsKeyProvider({ keyName: KEY_NAME, wrappedDek: wrapped, keyId: '' }), 'keyId is required');
    // A dot would break the envelope format, which is split on dots.
    await refuses('keyId with a dot',
        () => kmsKeyProvider({ keyName: KEY_NAME, wrappedDek: wrapped, keyId: 'a.b', client: fakeKms() }),
        'may not contain');

    // A 403 is almost always a missing IAM binding, and the message says so
    // rather than leaving someone checking the key name.
    await refuses('a KMS refusal names the IAM role',
        () => kmsKeyProvider({ keyName: KEY_NAME, wrappedDek: wrapped, keyId: 'kms1', client: fakeKms({ fail: true }) }),
        'cryptoKeyDecrypter');

    // ⚠️ The dangerous one. A DEK of the wrong length would encrypt
    // perfectly well and produce ciphertext nothing can ever read back.
    await refuses('a 16-byte DEK is rejected, not used',
        () => kmsKeyProvider({ keyName: KEY_NAME, wrappedDek: wrapped, keyId: 'kms1', client: fakeKms({ dek: randomBytes(16) }) }),
        'not 32');
    await refuses('a 64-byte DEK likewise',
        () => kmsKeyProvider({ keyName: KEY_NAME, wrappedDek: wrapped, keyId: 'kms1', client: fakeKms({ dek: randomBytes(64) }) }),
        'not 32');

    // ── refresh, and revocation ──────────────────────────────────────
    {
        const state = { fail: false, calls: [] as string[], dek: DEK };
        const client: KmsClient = {
            async decrypt() {
                state.calls.push('decrypt');
                if (state.fail) throw new Error('PERMISSION_DENIED');
                return [{ plaintext: state.dek }];
            },
            async encrypt({ plaintext }) { return [{ ciphertext: Buffer.from(plaintext as never) }]; },
        };

        const kms = await kmsKeyProvider({ keyName: KEY_NAME, wrappedDek: wrapped, keyId: 'kms1', client });
        t('works before revocation', kms.current().key.equals(DEK), true);

        await kms.refresh();
        t('refresh calls KMS again', state.calls.length, 2);
        t('and still works', kms.current().key.equals(DEK), true);

        // Now the binding is removed.
        state.fail = true;
        await refuses('a revoked refresh throws', () => kms.refresh(), 'KMS refused');
        // The cached key is DROPPED, so signing stops rather than
        // continuing on a copy that IAM no longer permits. That is the
        // whole reason refresh() exists.
        await refuses('and the key is gone, not stale',
            () => kms.current(), 'not available');
        t('and lastUnwrappedAt is cleared', kms.lastUnwrappedAt(), null);
    }

    // ── composite: what makes env → KMS a rotation ───────────────────
    {
        const envKeys = envKeyProvider(`k1:${randomBytes(32).toString('base64')}`);
        const oldShare = 'written-under-env-' + randomBytes(8).toString('hex');
        const oldBlob = encryptShare(oldShare, envKeys);
        t('old blob carries the env keyId', oldBlob.keyId, 'k1');

        const kms = await kmsKeyProvider({
            keyName: KEY_NAME, wrappedDek: wrapped, keyId: 'kms1', client: fakeKms(),
        });
        const both = compositeKeyProvider(kms, envKeys);

        // New writes go to KMS. A fallback silently becoming the write key
        // is how rows start being written under a key about to be removed.
        t('writes use the primary', both.current().keyId, 'kms1');
        const fresh = encryptShare('new-share', both);
        t('new blobs carry the KMS keyId', fresh.keyId, 'kms1');

        // Old rows stay readable, which is what lets rotate() work row by
        // row while the service is running.
        t('old env-written share still decrypts', decryptShare(oldBlob.blob, both), oldShare);
        t('new KMS-written share decrypts too', decryptShare(fresh.blob, both), 'new-share');
        t('composite finds the env key', both.byId('k1') !== null, true);
        t('composite finds the KMS key', both.byId('kms1') !== null, true);
        t('and refuses an unknown one', both.byId('nope'), null);

        // Once the env provider is dropped, old rows become unreadable —
        // which is correct, and the reason to rotate before dropping it.
        await refuses('dropping the fallback too early loses the old rows',
            () => decryptShare(oldBlob.blob, kms), 'SHARE_MISSING');
    }

    console.log(`\n${pass} passed, ${fail} failed`);
    if (fail) nodeProcess.exit(1);
}

void main();
