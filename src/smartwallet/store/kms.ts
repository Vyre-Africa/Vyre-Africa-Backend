/**
 * ═══════════════════════════════════════════════════════════════════════
 *  Keys from Google Cloud KMS
 * ═══════════════════════════════════════════════════════════════════════
 *
 * Envelope encryption, which is the normal way to use a KMS and not an
 * extra layer for its own sake:
 *
 *   KEK   the key encryption key. Lives inside Google, cannot be
 *         exported, and is only ever ASKED to do things. Access is an IAM
 *         binding, so revoking it is removing a binding rather than
 *         rotating a secret.
 *
 *   DEK   the data encryption key. 32 random bytes, generated once by us,
 *         and the thing that actually encrypts a share. We hold it only
 *         in its WRAPPED form, which KMS produced and only KMS can undo.
 *
 * Shares are not encrypted with the KEK directly, because that would be
 * one network call per share read — on the withdrawal path, in front of a
 * user. One unwrap per process instead.
 *
 * ── Why this needed an async factory ─────────────────────────────────
 *
 * KeyProvider.current() is synchronous, and KMS is not. Rather than make
 * every caller async for the sake of one provider, the unwrap happens
 * once in the factory and current() reads the cached bytes. Everything
 * downstream — shareStore, withShare, rotate — is untouched, which was
 * the point of having the interface.
 *
 * ── Authentication ───────────────────────────────────────────────────
 *
 * Application Default Credentials, exactly as storage.service.ts does it:
 * on GCE and Cloud Run the attached service account is used and there is
 * NO credential to distribute. That is the main gain over an environment
 * variable, more than the cryptography.
 */

import { SmartWalletError } from '../core/errors';
import { env } from '../core/env';
import type { KeyProvider } from './shares';

/**
 * The slice of @google-cloud/kms used here, described structurally so this
 * file compiles without the package installed and can be faked in a test.
 * The real client satisfies it.
 */
export interface KmsClient {
    decrypt(request: { name: string; ciphertext: Buffer | Uint8Array | string }): Promise<[
        { plaintext?: Buffer | Uint8Array | string | null },
        ...unknown[],
    ]>;
    encrypt(request: { name: string; plaintext: Buffer | Uint8Array | string }): Promise<[
        { ciphertext?: Buffer | Uint8Array | string | null },
        ...unknown[],
    ]>;
}

export interface RefreshableKeyProvider extends KeyProvider {
    /**
     * Unwrap again.
     *
     * Deliberately NOT on a timer inside this module. A library that
     * starts its own interval keeps the process alive, is awkward to test,
     * and hides when the network call happens. The health check or a
     * scheduled task calls this, and the caller decides how often.
     *
     * Call it to make an IAM revocation take effect without a restart:
     * once the binding is gone, this throws and the provider stops
     * handing out a key.
     */
    refresh(): Promise<void>;
    lastUnwrappedAt(): Date | null;
}

/**
 * A dynamic import the compiler does not resolve.
 *
 * @google-cloud/kms is OPTIONAL — this module has to compile and its tests
 * have to run wherever the package is absent, which is anywhere using the
 * env provider. A plain `await import('@google-cloud/kms')` is a static
 * reference, so TypeScript reports TS2307 and the whole file stops
 * compiling for a dependency that may never be used.
 *
 * Same mechanism as core/sdk.ts, for a different reason: there it is
 * because tsc downlevels `await import()` into `require()` and the Tatum
 * SDK is ESM-only; here it is to keep an optional dependency optional.
 */
const optionalImport = new Function('s', 'return import(s)') as (s: string) => Promise<unknown>;

/** Load the real client, lazily, so the package is needed only in use. */
async function defaultClient(): Promise<KmsClient> {
    try {
        const mod = (await optionalImport('@google-cloud/kms')) as {
            KeyManagementServiceClient: new () => KmsClient;
        };
        return new mod.KeyManagementServiceClient();
    } catch (err) {
        throw new SmartWalletError('INVALID_REQUEST',
            '@google-cloud/kms is not installed. Add it, or use the env key provider.',
            { detail: (err as Error).message.slice(0, 120) });
    }
}

function toBuffer(value: Buffer | Uint8Array | string | null | undefined): Buffer | null {
    if (value === null || value === undefined) return null;
    if (typeof value === 'string') return Buffer.from(value, 'base64');
    return Buffer.from(value);
}

export interface KmsProviderOptions {
    /** Full resource name: projects/…/locations/…/keyRings/…/cryptoKeys/… */
    keyName: string;
    /** The wrapped DEK, base64. Inert without IAM access to keyName. */
    wrappedDek: string;
    /**
     * Our own label for this key, as it is written into every share's
     * envelope. Must not contain "." — that is the field separator.
     */
    keyId: string;
    client?: KmsClient;
}

/**
 * Unwraps once and returns a provider over the result.
 *
 * Throws rather than degrading. A provider that quietly returns no key
 * would surface later as SHARE_MISSING on a wallet that is perfectly
 * fine, and send somebody looking in the wrong place.
 */
export async function kmsKeyProvider(
    options: KmsProviderOptions,
): Promise<RefreshableKeyProvider> {
    const { keyName, wrappedDek, keyId } = options;

    if (!keyName) throw new SmartWalletError('INVALID_REQUEST', 'A KMS key name is required.');
    if (!wrappedDek) throw new SmartWalletError('INVALID_REQUEST', 'A wrapped DEK is required.');
    if (!keyId) throw new SmartWalletError('INVALID_REQUEST', 'A keyId is required.');
    if (keyId.includes('.')) {
        throw new SmartWalletError('INVALID_REQUEST',
            'A keyId may not contain "." — it is the envelope field separator.', { keyId });
    }

    const client = options.client ?? (await defaultClient());

    let dek: Buffer | null = null;
    let unwrappedAt: Date | null = null;

    async function unwrap(): Promise<void> {
        let response;
        try {
            response = await client.decrypt({
                name: keyName,
                ciphertext: Buffer.from(wrappedDek, 'base64'),
            });
        } catch (err) {
            // The common causes, named, because a KMS error message alone
            // sends people to the wrong place. A 403 here is almost always
            // a missing IAM binding rather than a wrong key name.
            throw new SmartWalletError('PROVIDER_UNAUTHORIZED',
                'KMS refused to unwrap the data key. Check that the service account has ' +
                'roles/cloudkms.cryptoKeyDecrypter on this key, and that the key name and ' +
                'location are right.',
                { keyName, detail: (err as Error).message.slice(0, 200) });
        }

        const plaintext = toBuffer(response?.[0]?.plaintext);
        if (!plaintext) {
            throw new SmartWalletError('PROVIDER_UNAVAILABLE',
                'KMS returned no plaintext for the data key.', { keyName });
        }
        if (plaintext.length !== 32) {
            // A DEK of the wrong length means the wrapped blob is not what
            // we think it is. Using it would produce ciphertext nothing can
            // read back, which is a silent, permanent loss.
            throw new SmartWalletError('INVALID_REQUEST',
                `The unwrapped data key is ${plaintext.length} bytes, not 32. ` +
                'The wrapped DEK does not belong to this key, or was not generated as a 32-byte key.',
                { keyName, bytes: plaintext.length });
        }

        dek = plaintext;
        unwrappedAt = new Date();
    }

    await unwrap();

    return {
        current() {
            if (!dek) {
                throw new SmartWalletError('SHARE_MISSING',
                    'The KMS data key is not available. A refresh may have failed.', { keyId });
            }
            return { keyId, key: dek };
        },

        byId(id: string) {
            // Only this one. An older key stays readable by keeping its
            // provider in the composite below, not by this provider
            // pretending to know it.
            return id === keyId && dek ? dek : null;
        },

        async refresh() {
            // On failure the cached key is DROPPED, so a revoked binding
            // stops signing rather than continuing on a stale copy. That is
            // the point of being able to refresh at all.
            try {
                await unwrap();
            } catch (err) {
                dek = null;
                unwrappedAt = null;
                throw err;
            }
        },

        lastUnwrappedAt() {
            return unwrappedAt;
        },
    };
}

/**
 * Read several providers as one.
 *
 * This is what makes env → KMS a ROTATION rather than a migration. New
 * writes use the primary; anything written under an older key stays
 * readable through the fallbacks, so rotate() can work row by row while
 * the service runs.
 *
 *   const keys = compositeKeyProvider(await kmsKeyProvider({…}), envKeyProvider());
 *
 * Drop the env provider once no row carries its keyId, which
 * `keyIdsInUse()` on the store side can tell you.
 */
export function compositeKeyProvider(
    primary: KeyProvider,
    ...fallbacks: KeyProvider[]
): KeyProvider {
    return {
        current() {
            // Always the primary. A fallback becoming the write key by
            // accident is how rows quietly start being written under a key
            // that is about to be removed.
            return primary.current();
        },
        byId(keyId: string) {
            const found = primary.byId(keyId);
            if (found) return found;
            for (const provider of fallbacks) {
                const alt = provider.byId(keyId);
                if (alt) return alt;
            }
            return null;
        },
    };
}

/**
 * Build whichever provider the environment describes.
 *
 * KMS when SMARTWALLET_KMS_KEY and SMARTWALLET_WRAPPED_DEK are both set,
 * with SMARTWALLET_KEYS kept as a readable fallback when present, so a
 * half-finished rotation does not lock anything out. Env alone otherwise.
 */
export async function keyProviderFromEnv(
    deps: { envProvider: () => KeyProvider; client?: KmsClient } ,
): Promise<KeyProvider> {
    const keyName = env('SMARTWALLET_KMS_KEY');
    const wrappedDek = env('SMARTWALLET_WRAPPED_DEK');
    const keyId = env('SMARTWALLET_KMS_KEY_ID') ?? 'kms1';

    if (!keyName || !wrappedDek) {
        return deps.envProvider();
    }

    const kms = await kmsKeyProvider({ keyName, wrappedDek, keyId, client: deps.client });

    // Keep the env keys readable if any are configured — mid-rotation
    // there are rows under both.
    if (env('SMARTWALLET_KEYS')) {
        return compositeKeyProvider(kms, deps.envProvider());
    }
    return kms;
}
