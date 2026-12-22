/**
 * ═══════════════════════════════════════════════════════════════════════
 *  The only file that handles plaintext share material
 * ═══════════════════════════════════════════════════════════════════════
 *
 * A Smart Wallet is 2-of-2: Tatum holds one share, we hold the other.
 * `generateWallet()` returns ours ONCE and Tatum never stores it, so this
 * file holds the replacement for the eleven master mnemonics — and deserves
 * better handling than those got, since they are currently sent over the
 * wire to derive keys.
 *
 * Two rules, and every signature here follows from them:
 *
 *   1. No function returns plaintext. `withShare` hands it to a callback.
 *      A returned secret gets assigned, logged, and captured by an error
 *      reporter; a callback-scoped one is harder to leak by accident.
 *
 *   2. Persistence is a port, not Prisma. The crypto is then testable
 *      without a database, which is why this ships before anything that
 *      talks to Tatum.
 *
 * ── An honest limitation ─────────────────────────────────────────────
 *
 * The SDK takes the share as a `string`, and a JavaScript string cannot be
 * wiped: V8 may copy or intern it, and there is no way to overwrite it
 * afterwards. So "lets it fall out of scope" is the real guarantee, not
 * "erases it". The mitigations that do work are the ones applied here —
 * narrow scope, never logged, never in `meta`, never cached — plus heap
 * snapshots being off in production. Claiming more than that would be
 * false comfort.
 */

import { createCipheriv, createDecipheriv, randomBytes, timingSafeEqual } from 'crypto';
import { env } from '../core/env';
import { SmartWalletError } from '../core/errors';
import type { Curve } from '../config/chains';

/* ═══════════════════════════════════════════════════════════════════════
   Format
   ═══════════════════════════════════════════════════════════════════════ */

const ALGORITHM = 'aes-256-gcm';

/**
 * 12 bytes, which is the standard GCM nonce length and what the SDK's own
 * documentation uses. `utils/encryption.ts` in this repo uses 16, which
 * works but is non-standard; this module does not reuse that helper, so it
 * takes the conventional size.
 */
const IV_BYTES = 12;
const TAG_BYTES = 16;

/**
 * Stored as `v1.<keyId>.<iv>.<tag>.<ciphertext>`, all base64url.
 *
 * Versioned and key-tagged from the first write. These records outlive
 * several deploys, and a key rotation or an algorithm change against an
 * unversioned blob means guessing at read time. The keyId travels with the
 * ciphertext so a rotation can re-encrypt lazily rather than in one pass
 * over every row.
 */
const FORMAT = 'v1';

export interface EncryptedShare {
    blob: string;
    keyId: string;
}

/* ═══════════════════════════════════════════════════════════════════════
   Keys
   ═══════════════════════════════════════════════════════════════════════ */

export interface KeyProvider {
    /** The key new writes use. */
    current(): { keyId: string; key: Buffer };
    /** Any key we can still read with, including retired ones. */
    byId(keyId: string): Buffer | null;
}

/**
 * Env-backed keys, for development and as the shape a KMS provider mimics.
 *
 * Production should pass a KMS-backed provider instead: these shares are
 * the root secret for every user wallet, and a 32-byte string in an
 * environment variable is exactly how the current mnemonics are held.
 *
 * `SMARTWALLET_KEYS` is `keyId:base64key` entries, comma separated, newest
 * first. One entry is the normal case; two exist only during a rotation.
 */
export function envKeyProvider(raw?: string): KeyProvider {
    const source = raw ?? env('SMARTWALLET_KEYS') ?? '';
    const parsed: Array<{ keyId: string; key: Buffer }> = [];

    for (const entry of source.split(',').map((s) => s.trim()).filter(Boolean)) {
        const idx = entry.indexOf(':');
        if (idx <= 0) throw new Error('SMARTWALLET_KEYS entries must be "keyId:base64key".');
        const keyId = entry.slice(0, idx);
        const key = Buffer.from(entry.slice(idx + 1), 'base64');
        if (key.length !== 32) {
            throw new Error(`Key "${keyId}" must decode to exactly 32 bytes, got ${key.length}.`);
        }
        parsed.push({ keyId, key });
    }

    return {
        current() {
            if (!parsed.length) {
                throw new Error(
                    'SMARTWALLET_KEYS is not set. Smart Wallet shares cannot be stored without it.',
                );
            }
            return parsed[0];
        },
        byId(keyId) {
            return parsed.find((k) => k.keyId === keyId)?.key ?? null;
        },
    };
}

/* ═══════════════════════════════════════════════════════════════════════
   Crypto
   ═══════════════════════════════════════════════════════════════════════ */

export function encryptShare(plaintext: string, keys: KeyProvider): EncryptedShare {
    if (!plaintext) throw new Error('Refusing to encrypt an empty share.');
    const { keyId, key } = keys.current();
    if (keyId.includes('.')) throw new Error('A keyId may not contain "." — it is the field separator.');

    const iv = randomBytes(IV_BYTES);
    const cipher = createCipheriv(ALGORITHM, key, iv);
    const ct = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
    const tag = cipher.getAuthTag();

    return {
        keyId,
        blob: [
            FORMAT,
            keyId,
            iv.toString('base64url'),
            tag.toString('base64url'),
            ct.toString('base64url'),
        ].join('.'),
    };
}

/**
 * Authenticated, so tampering fails loudly rather than yielding garbage
 * that gets sent to a signing service.
 */
export function decryptShare(blob: string, keys: KeyProvider): string {
    const parts = blob.split('.');
    if (parts.length !== 5 || parts[0] !== FORMAT) {
        throw new SmartWalletError('SHARE_MISSING', 'Stored share is not in a recognised format.', {
            format: parts[0] ?? 'none',
            parts: parts.length,
        });
    }

    const [, keyId, ivB64, tagB64, ctB64] = parts;
    const key = keys.byId(keyId);
    if (!key) {
        throw new SmartWalletError('SHARE_MISSING', 'No key available to read this share.', { keyId });
    }

    const iv = Buffer.from(ivB64, 'base64url');
    const tag = Buffer.from(tagB64, 'base64url');
    if (iv.length !== IV_BYTES || tag.length !== TAG_BYTES) {
        throw new SmartWalletError('SHARE_MISSING', 'Stored share has a malformed envelope.', {
            ivBytes: iv.length, tagBytes: tag.length,
        });
    }

    try {
        const decipher = createDecipheriv(ALGORITHM, key, iv);
        decipher.setAuthTag(tag);
        return Buffer.concat([
            decipher.update(Buffer.from(ctB64, 'base64url')),
            decipher.final(),
        ]).toString('utf8');
    } catch {
        // The thrown error is swallowed deliberately: a GCM failure message
        // carries nothing useful and the blob must not be echoed.
        throw new SmartWalletError('SHARE_MISSING', 'Stored share failed authentication.', { keyId });
    }
}

/* ═══════════════════════════════════════════════════════════════════════
   Persistence port
   ═══════════════════════════════════════════════════════════════════════ */

export type ShareKind = 'SIGNING' | 'BACKUP';

export interface ShareRecord {
    userId: string;
    curve: Curve;
    kind: ShareKind;
    sharePairId: string;
    blob: string;
    keyId: string;
    createdAt: Date;
}

export interface SharePort {
    /**
     * Must be an INSERT that fails on a duplicate `(userId, curve, kind)`,
     * not an upsert. A second `generateWallet()` silently shadowing the
     * first is how a wallet becomes unrecoverable while looking healthy.
     */
    insert(record: ShareRecord): Promise<void>;
    get(userId: string, curve: Curve, kind: ShareKind): Promise<ShareRecord | null>;
    listCurves(userId: string, kind: ShareKind): Promise<Curve[]>;
    /** Rotation only: replace the blob for a record that already exists. */
    replaceBlob(userId: string, curve: Curve, kind: ShareKind, blob: string, keyId: string): Promise<void>;

    /**
     * Every userId holding at least one share of this kind, with how many.
     *
     * For the health check, which needs to find wallets whose BACKUP is
     * incomplete — the one state where funds can arrive at a wallet nobody
     * can recover.
     *
     * Returns rows rather than a count because the interesting answer is
     * WHICH wallets, not how many. At current volumes that is a short
     * list; past a few thousand wallets it wants a groupBy with a having
     * clause instead.
     */
    countByUser(kind: ShareKind): Promise<Array<{ userId: string; curves: number }>>;
}

/** In-memory port, for tests. Not for production: it forgets everything. */
export function memoryPort(): SharePort & { size(): number } {
    const rows = new Map<string, ShareRecord>();
    const k = (u: string, c: Curve, n: ShareKind) => `${u}|${c}|${n}`;
    return {
        async insert(record) {
            const key = k(record.userId, record.curve, record.kind);
            if (rows.has(key)) {
                throw new SmartWalletError('INVALID_REQUEST',
                    'A share already exists for this user, curve and kind.',
                    { curve: record.curve, kind: record.kind });
            }
            rows.set(key, record);
        },
        async get(userId, curve, kind) {
            return rows.get(k(userId, curve, kind)) ?? null;
        },
        async listCurves(userId, kind) {
            return [...rows.values()]
                .filter((r) => r.userId === userId && r.kind === kind)
                .map((r) => r.curve);
        },
        async replaceBlob(userId, curve, kind, blob, keyId) {
            const key = k(userId, curve, kind);
            const existing = rows.get(key);
            if (!existing) throw new SmartWalletError('SHARE_MISSING', 'Nothing to rotate.', { curve, kind });
            rows.set(key, { ...existing, blob, keyId });
        },
        async countByUser(kind) {
            const counts = new Map<string, number>();
            for (const r of rows.values()) {
                if (r.kind !== kind) continue;
                counts.set(r.userId, (counts.get(r.userId) ?? 0) + 1);
            }
            return [...counts.entries()].map(([userId, curves]) => ({ userId, curves }));
        },
        size: () => rows.size,
    };
}

/* ═══════════════════════════════════════════════════════════════════════
   The surface
   ═══════════════════════════════════════════════════════════════════════ */

export interface ShareStore {
    put(args: {
        userId: string; curve: Curve; kind: ShareKind;
        share: string; sharePairId: string;
    }): Promise<void>;

    withShare<T>(args: {
        userId: string; curve: Curve; kind?: ShareKind;
    }, use: (share: string) => Promise<T>): Promise<T>;

    has(userId: string, curve: Curve, kind?: ShareKind): Promise<boolean>;
    curvesHeld(userId: string, kind?: ShareKind): Promise<Curve[]>;
    rotate(userId: string, curve: Curve, kind?: ShareKind): Promise<{ from: string; to: string }>;
}

export function shareStore(port: SharePort, keys: KeyProvider): ShareStore {
    return {
        async put({ userId, curve, kind, share, sharePairId }) {
            const { blob, keyId } = encryptShare(share, keys);
            await port.insert({
                userId, curve, kind, sharePairId, blob, keyId, createdAt: new Date(),
            });
        },

        /**
         * The ONLY read path.
         *
         * Decrypts, runs the callback, returns the callback's value. The
         * plaintext is never returned, never logged, and never attached to
         * an error — including one thrown by `use`, which is re-thrown
         * untouched so a caller's own error handling still works.
         */
        async withShare({ userId, curve, kind = 'SIGNING' }, use) {
            const record = await port.get(userId, curve, kind);
            if (!record) {
                throw new SmartWalletError('SHARE_MISSING',
                    'This wallet needs attention before it can be used.',
                    { curve, kind });
            }
            const plaintext = decryptShare(record.blob, keys);
            return use(plaintext);
        },

        async has(userId, curve, kind = 'SIGNING') {
            return (await port.get(userId, curve, kind)) !== null;
        },

        async curvesHeld(userId, kind = 'SIGNING') {
            return port.listCurves(userId, kind);
        },

        /**
         * Re-encrypt under the current key.
         *
         * Reads with the old key and writes with the new one, so a rotation
         * can run lazily over live rows. Verifies the round trip before
         * writing: a rotation that corrupts a share destroys the only copy
         * we hold, and there is no undo.
         */
        async rotate(userId, curve, kind = 'SIGNING') {
            const record = await port.get(userId, curve, kind);
            if (!record) throw new SmartWalletError('SHARE_MISSING', 'Nothing to rotate.', { curve, kind });

            const plaintext = decryptShare(record.blob, keys);
            const next = encryptShare(plaintext, keys);

            const check = decryptShare(next.blob, keys);
            const a = Buffer.from(check, 'utf8');
            const b = Buffer.from(plaintext, 'utf8');
            if (a.length !== b.length || !timingSafeEqual(a, b)) {
                throw new SmartWalletError('INVALID_REQUEST',
                    'Refusing to rotate: the re-encrypted share did not round-trip.',
                    { curve, kind });
            }

            await port.replaceBlob(userId, curve, kind, next.blob, next.keyId);
            return { from: record.keyId, to: next.keyId };
        },
    };
}
