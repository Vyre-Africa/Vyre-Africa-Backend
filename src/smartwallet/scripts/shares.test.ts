import 'dotenv/config';
/* eslint-disable no-console */
/**
 * Offline checks on share encryption and the store.
 * No API key, no network, no database — the port is in-memory.
 */
import { randomBytes } from 'crypto';
import {
    decryptShare,
    encryptShare,
    envKeyProvider,
    memoryPort,
    shareStore,
    type KeyProvider,
} from '../store/shares';
import { SmartWalletError } from '../core/errors';

declare const console: { log(...a: unknown[]): void };
declare const process: { exit(c?: number): never };

let pass = 0, fail = 0;
const t = (name: string, got: unknown, want: unknown) => {
    const ok = JSON.stringify(got) === JSON.stringify(want);
    ok ? pass++ : fail++;
    console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${ok ? '' : `  got=${JSON.stringify(got)} want=${JSON.stringify(want)}`}`);
};
const throwsWith = async (name: string, fn: () => unknown, code?: string) => {
    try {
        await fn();
        fail++;
        console.log(`FAIL ${name}  (did not throw)`);
    } catch (e) {
        const got = e instanceof SmartWalletError ? e.code : (e as Error).message;
        const ok = !code || got === code || (e as Error).message.includes(code);
        ok ? pass++ : fail++;
        console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${ok ? '' : `  got=${got} want=${code}`}`);
    }
};

const k1 = randomBytes(32).toString('base64');
const k2 = randomBytes(32).toString('base64');
const keys = envKeyProvider(`key1:${k1}`);
const rotated = envKeyProvider(`key2:${k2},key1:${k1}`);
const SHARE = 'mpc-share-' + 'x'.repeat(200);

async function main() {
    // ── key provider ─────────────────────────────────────────────────
    t('parses one key', keys.current().keyId, 'key1');
    t('finds by id', keys.byId('key1')?.length, 32);
    t('unknown id is null', keys.byId('nope'), null);
    t('newest key is current', rotated.current().keyId, 'key2');
    t('old key still readable', rotated.byId('key1')?.length, 32);
    await throwsWith('empty config throws on use', () => envKeyProvider('').current(), 'SMARTWALLET_KEYS is not set');
    await throwsWith('short key rejected', () => envKeyProvider(`k:${Buffer.alloc(16).toString('base64')}`), 'exactly 32 bytes');
    await throwsWith('malformed entry rejected', () => envKeyProvider('nocolon'), 'keyId:base64key');

    // ── round trip ───────────────────────────────────────────────────
    const enc = encryptShare(SHARE, keys);
    t('round trips', decryptShare(enc.blob, keys), SHARE);
    t('records the key id', enc.keyId, 'key1');
    t('blob is versioned', enc.blob.startsWith('v1.key1.'), true);
    t('blob has five parts', enc.blob.split('.').length, 5);
    t('plaintext absent from the blob', enc.blob.includes(SHARE), false);
    // A fresh IV per write, so two encryptions of one share differ.
    t('not deterministic', encryptShare(SHARE, keys).blob === enc.blob, false);
    t('both still decrypt', decryptShare(encryptShare(SHARE, keys).blob, keys), SHARE);
    await throwsWith('refuses an empty share', () => encryptShare('', keys), 'empty share');
    await throwsWith('keyId with a dot is rejected',
        () => encryptShare('x', envKeyProvider(`a.b:${k1}`)), 'may not contain');

    // ── tampering is caught ──────────────────────────────────────────
    // GCM is authenticated: a flipped byte must fail, not yield garbage
    // that gets handed to a signing service.
    const parts = enc.blob.split('.');
    const bitFlip = (s: string) => (s[0] === 'A' ? 'B' : 'A') + s.slice(1);
    await throwsWith('tampered ciphertext fails',
        () => decryptShare([parts[0], parts[1], parts[2], parts[3], bitFlip(parts[4])].join('.'), keys),
        'SHARE_MISSING');
    await throwsWith('tampered tag fails',
        () => decryptShare([parts[0], parts[1], parts[2], bitFlip(parts[3]), parts[4]].join('.'), keys),
        'SHARE_MISSING');
    await throwsWith('tampered iv fails',
        () => decryptShare([parts[0], parts[1], bitFlip(parts[2]), parts[3], parts[4]].join('.'), keys),
        'SHARE_MISSING');
    await throwsWith('wrong key fails', () => decryptShare(enc.blob, envKeyProvider(`key1:${k2}`)), 'SHARE_MISSING');
    await throwsWith('unknown keyId fails', () => decryptShare(enc.blob, envKeyProvider(`other:${k1}`)), 'SHARE_MISSING');
    await throwsWith('garbage fails', () => decryptShare('not-a-blob', keys), 'SHARE_MISSING');
    await throwsWith('wrong version fails', () => decryptShare('v2.key1.a.b.c', keys), 'SHARE_MISSING');
    await throwsWith('short iv fails',
        () => decryptShare(['v1', 'key1', Buffer.alloc(8).toString('base64url'), parts[3], parts[4]].join('.'), keys),
        'SHARE_MISSING');

    // A decryption failure must not echo the blob or the plaintext.
    try {
        decryptShare([parts[0], parts[1], parts[2], parts[3], bitFlip(parts[4])].join('.'), keys);
    } catch (e) {
        const text = JSON.stringify({ m: (e as Error).message, meta: (e as SmartWalletError).meta });
        t('failure leaks no ciphertext', text.includes(parts[4].slice(0, 24)), false);
        t('failure leaks no plaintext', text.includes(SHARE.slice(0, 24)), false);
    }

    // ── the store ────────────────────────────────────────────────────
    const port = memoryPort();
    const store = shareStore(port, keys);

    await store.put({ userId: 'u1', curve: 'SECP256K1', kind: 'SIGNING', share: SHARE, sharePairId: 'sp1' });
    t('has it', await store.has('u1', 'SECP256K1'), true);
    t('not another curve', await store.has('u1', 'ED25519'), false);
    t('not another user', await store.has('u2', 'SECP256K1'), false);
    t('curves held', await store.curvesHeld('u1'), ['SECP256K1']);

    // withShare is the only read path, and it hands plaintext to a callback.
    let seen = '';
    const returned = await store.withShare({ userId: 'u1', curve: 'SECP256K1' }, async (s) => {
        seen = s;
        return 'callback-result';
    });
    t('callback sees the share', seen, SHARE);
    t('returns the callback value, not the share', returned, 'callback-result');

    // The store exposes no other way to get one.
    t('no getShare on the surface', 'getShare' in store, false);
    t('no exportShare on the surface', 'exportShare' in store, false);
    t('surface is exactly five functions',
      Object.keys(store).sort(), ['curvesHeld', 'has', 'put', 'rotate', 'withShare']);

    // A callback's own error passes through untouched, so existing
    // try/catch around a caller still behaves.
    await throwsWith('callback errors propagate',
        () => store.withShare({ userId: 'u1', curve: 'SECP256K1' }, async () => { throw new Error('inner'); }),
        'inner');

    await throwsWith('missing share is SHARE_MISSING, not null',
        () => store.withShare({ userId: 'nobody', curve: 'SECP256K1' }, async () => 'x'),
        'SHARE_MISSING');

    // ── duplicate protection ─────────────────────────────────────────
    // An upsert here is how a wallet becomes unrecoverable while looking
    // healthy: a second generateWallet() shadows the first, and the funds
    // sit at the first address.
    await throwsWith('a second share for the same slot is refused',
        () => store.put({ userId: 'u1', curve: 'SECP256K1', kind: 'SIGNING', share: 'other', sharePairId: 'sp9' }),
        'INVALID_REQUEST');
    t('store still holds the original', await store.withShare({ userId: 'u1', curve: 'SECP256K1' }, async (s) => s === SHARE), true);

    // Backup shares are a different slot, not a conflict.
    await store.put({ userId: 'u1', curve: 'SECP256K1', kind: 'BACKUP', share: 'backup-share', sharePairId: 'bp1' });
    t('backup coexists with signing', port.size(), 2);
    t('backup read separately',
      await store.withShare({ userId: 'u1', curve: 'SECP256K1', kind: 'BACKUP' }, async (s) => s),
      'backup-share');
    t('signing unaffected',
      await store.withShare({ userId: 'u1', curve: 'SECP256K1' }, async (s) => s), SHARE);

    // ── rotation ─────────────────────────────────────────────────────
    const store2 = shareStore(port, rotated);
    const moved = await store2.rotate('u1', 'SECP256K1');
    t('rotated key1 to key2', moved, { from: 'key1', to: 'key2' });
    t('still decrypts after rotation',
      await store2.withShare({ userId: 'u1', curve: 'SECP256K1' }, async (s) => s), SHARE);
    t('stored under the new key', (await port.get('u1', 'SECP256K1', 'SIGNING'))?.keyId, 'key2');
    // The old provider can no longer read it, which is the point of rotating.
    await throwsWith('old key alone cannot read the rotated blob',
        () => store.withShare({ userId: 'u1', curve: 'SECP256K1' }, async (s) => s),
        'SHARE_MISSING');
    await throwsWith('rotating a missing share throws',
        () => store2.rotate('nobody', 'SECP256K1'), 'SHARE_MISSING');

    // ── binary safety ────────────────────────────────────────────────
    // Shares are opaque; nothing should assume they are ASCII.
    for (const odd of ['{"json":"share"}', 'emoji-🔐-share', '\u0000\u001f\u007f', 'a'.repeat(4096)]) {
        t(`round trips ${odd.slice(0, 12)}`, decryptShare(encryptShare(odd, keys).blob, keys), odd);
    }

    console.log(`\n${pass} passed, ${fail} failed`);
    if (fail) process.exit(1);
}

void main();
