/**
 * ═══════════════════════════════════════════════════════════════════════
 *  Provisioning: one call, no separable steps
 * ═══════════════════════════════════════════════════════════════════════
 *
 * `generateWallet()` returns the client shares ONCE and Tatum never stores
 * them. A wallet generated without a stored share is unusable; one without
 * a backup cannot be recovered or ejected. Exposing the steps separately
 * invites exactly those states, so there is one entry point.
 *
 * The Tatum surface is injected as `WalletApi` rather than imported, so
 * the whole lifecycle — including every partial-failure path — is testable
 * without a network. That matters more here than anywhere else in the
 * module: the failure modes involve a share that exists and is not saved,
 * which is not something to discover in production.
 */

import { SmartWalletError, wrap } from '../core/errors';
import type { Curve } from '../config/chains';
import type { ProvisioningStatus, ProvisionState, WalletRef } from '../core/types';
import type { ClientStore } from '../store/clients';
import type { LockStore } from '../store/locks';
import type { ShareStore } from '../store/shares';

/** One share per curve, exactly as `CurveShares` declares them. */
export interface GeneratedShares {
    SECP256K1: { share: string; id: string };
    ED25519: { share: string; id: string };
}

/**
 * The slice of Tatum this file needs. Narrow on purpose: a port with four
 * methods can be faked honestly, where a port mirroring the whole SDK
 * cannot.
 */
export interface WalletApi {
    createClient(args: { isAccountAbstracted: boolean }): Promise<{
        id?: string; clientApiKey?: string; isAccountAbstracted?: boolean;
    }>;
    generateWallet(clientApiKey: string): Promise<GeneratedShares>;
    confirmSigningStored(clientApiKey: string, sharePairIds: string[]): Promise<void>;
    backupWallet(clientApiKey: string, generateResponse: GeneratedShares): Promise<GeneratedShares>;
    confirmBackupStored(clientApiKey: string, backupPairIds: string[]): Promise<void>;
    addresses(clientApiKey: string): Promise<Record<string, string>>;

    /**
     * Rebuild signing shares from backup shares.
     *
     * Returns NEW share strings for the SAME wallet — functionally
     * equivalent to the originals, per Tatum's documentation, with the
     * same addresses. Used two ways: to verify a backup without keeping
     * the result, and to actually recover after a loss.
     */
    recoverWallet(clientApiKey: string, backupResponse: GeneratedShares): Promise<GeneratedShares>;
}

const CURVES: Curve[] = ['SECP256K1', 'ED25519'];

export interface Provisioner {
    provision(userId: string): Promise<WalletRef>;
    status(userId: string): Promise<ProvisioningStatus>;
    isReadyToSign(userId: string): Promise<boolean>;

    /**
     * Prove the backup can rebuild the signing shares, and THROW THE
     * RESULT AWAY.
     *
     * Tatum's own best-practice page says to run a simulated recovery
     * rather than assume the backup works, and a backup nobody has
     * restored is a backup nobody should rely on.
     *
     * Deliberately non-destructive. A real recovery replaces the stored
     * signing shares, and doing that to prove a point would mean a bug in
     * the replacement path breaks a working wallet — the schema's
     * @@unique(userId, curve, kind) also means there is nowhere to hold a
     * candidate while it is checked. So this verifies and discards.
     */
    verifyBackup(userId: string): Promise<{
        ok: boolean;
        curves: Curve[];
        /** Why it failed, when it did. */
        reason?: string;
    }>;
}

export function provisioner(deps: {
    api: WalletApi;
    clients: ClientStore;
    shares: ShareStore;
    /**
     * Account abstraction is what enables gas sponsorship on EVM, and it
     * also makes every EVM address an ERC-4337 contract account rather than
     * an EOA. Configurable because that is a real decision, defaulted on
     * because sponsorship is the point of the migration.
     */
    accountAbstracted?: boolean;
    /**
     * Serialises provisioning per user.
     *
     * Optional so existing callers and the pure tests keep working, but a
     * production wiring MUST pass one. Without it two concurrent calls for
     * the same user both reach createClient, and the second client at Tatum
     * can never be recorded, adopted or deleted. See store/locks.ts.
     */
    locks?: LockStore;
}): Provisioner {
    const { api, clients, shares } = deps;
    const accountAbstracted = deps.accountAbstracted ?? true;

    /**
     * Resume from wherever the last attempt stopped.
     *
     * Each step checks whether its own work is already done, so calling
     * `provision` again after a failure continues rather than restarting.
     * It never calls `generateWallet` twice for a client: a second set of
     * shares would be a second wallet, the funds would sit at the first
     * address, and the store's unique constraint would reject the write
     * only AFTER the shares had been generated and lost.
     */
    async function run(userId: string): Promise<WalletRef> {
        let record = await clients.get(userId);

        // ── 1. the client ────────────────────────────────────────────
        if (!record) {
            let created;
            try {
                created = await api.createClient({ isAccountAbstracted: accountAbstracted });
            } catch (err) {
                // Nothing was created, so nothing is stranded.
                throw wrap(err, { userId, step: 'createClient' });
            }

            /**
             * Past this line a client EXISTS at Tatum and cannot be undone.
             *
             * `clientApiKey` is returned ONLY by this call — getClient
             * returns id, createdAt, isAccountAbstracted and wallets, never
             * the key. And the custodian API has no delete. So a client we
             * fail to record is permanently unusable: visible in
             * listClients, impossible to adopt, impossible to remove.
             *
             * It holds nothing. generateWallet has not run, so there are no
             * shares, no addresses, and nothing can be sent to it. The cost
             * is a dead record, not funds.
             *
             * This check used to live inside clients.put, which made it a
             * GUARANTEED stranding path: put refused a client with no id,
             * and by then the client existed. Same refusal, but the error
             * now says what happened instead of reading like a request that
             * never went out.
             */
            if (!created.id || !created.clientApiKey) {
                throw new SmartWalletError('PROVIDER_UNAVAILABLE',
                    `Tatum created a client but returned no ${!created.id ? 'id' : 'API key'}. ` +
                    'That client is stranded: its key is returned only once and there is no ' +
                    'delete, so it can never be recorded or reused. It holds no keys and no ' +
                    'funds. Retrying is safe and creates a new one.',
                    { userId, step: 'createClient', stranded: true });
            }

            await clients.put({
                userId,
                // No `?? ''` — checked above. The fallback was what let an
                // empty id reach put() and turn a bad response into a
                // refusal that hid a remote write.
                clientId: created.id,
                clientApiKey: created.clientApiKey,
                isAccountAbstracted: created.isAccountAbstracted ?? accountAbstracted,
            });
            record = await clients.get(userId);
        }

        if (!record) throw new SmartWalletError('NO_WALLET', 'Client record vanished after creation.', { userId });
        if (record.state === 'EJECTED') {
            throw new SmartWalletError('NO_WALLET',
                'This wallet has been ejected and cannot be re-provisioned.', { userId });
        }

        const held = await shares.curvesHeld(userId, 'SIGNING');

        await clients.withApiKey(userId, async (apiKey) => {
            // ── 2-4. shares, stored BEFORE confirmation ──────────────
            if (held.length < CURVES.length) {
                if (held.length > 0) {
                    // Half the curves stored means a previous run died
                    // between the two writes. Generating again would mint a
                    // different wallet, so this needs a human.
                    throw new SmartWalletError('SHARE_MISSING',
                        'This wallet holds some but not all of its signing shares. ' +
                        'Generating again would create a different wallet; recover from backup instead.',
                        { userId, held });
                }

                let generated: GeneratedShares;
                try {
                    generated = await api.generateWallet(apiKey);
                } catch (err) {
                    throw wrap(err, { userId, step: 'generateWallet' });
                }

                // Written first, confirmed second. If the confirmation call
                // fails the shares are safe and the next run resumes; the
                // other order loses them.
                for (const curve of CURVES) {
                    await shares.put({
                        userId, curve, kind: 'SIGNING',
                        share: generated[curve].share,
                        sharePairId: generated[curve].id,
                    });
                }

                try {
                    await api.confirmSigningStored(apiKey, CURVES.map((c) => generated[c].id));
                } catch (err) {
                    throw wrap(err, { userId, step: 'confirmSigningStored' });
                }

                // ── 5-6. the backup, in the same flow ────────────────
                // Not deferred. A wallet without a backup is one lost share
                // away from funds nobody can reach, and this is the only
                // moment the generate response is in hand.
                let backup: GeneratedShares;
                try {
                    backup = await api.backupWallet(apiKey, generated);
                } catch (err) {
                    throw wrap(err, { userId, step: 'backupWallet' });
                }

                for (const curve of CURVES) {
                    await shares.put({
                        userId, curve, kind: 'BACKUP',
                        share: backup[curve].share,
                        sharePairId: backup[curve].id,
                    });
                }

                try {
                    await api.confirmBackupStored(apiKey, CURVES.map((c) => backup[c].id));
                } catch (err) {
                    throw wrap(err, { userId, step: 'confirmBackupStored' });
                }
            }

            // ── 7. addresses ─────────────────────────────────────────
            // Cached so a balance view or a webhook lookup is not a round
            // trip to Tatum, and so displaying an address does not depend
            // on them being up.
            if (Object.keys(record!.addresses).length === 0) {
                let found: Record<string, string>;
                try {
                    found = await api.addresses(apiKey);
                } catch (err) {
                    throw wrap(err, { userId, step: 'addresses' });
                }
                if (Object.keys(found).length === 0) {
                    throw new SmartWalletError('NO_WALLET',
                        'Tatum returned no addresses for this client.', { userId });
                }
                await clients.setAddresses(userId, found);
            }
        });

        const signing = await shares.curvesHeld(userId, 'SIGNING');
        const backups = await shares.curvesHeld(userId, 'BACKUP');
        if (signing.length === CURVES.length && backups.length === CURVES.length) {
            await clients.setState(userId, 'READY');
        }

        const final = await clients.get(userId);
        return {
            userId,
            clientId: final!.clientId,
            isAccountAbstracted: final!.isAccountAbstracted,
        };
    }

    return {
        /**
         * Idempotent on userId: an already-READY wallet returns its ref
         * without touching Tatum.
         */
        async provision(userId) {
            if (!userId) throw new SmartWalletError('INVALID_REQUEST', 'A userId is required.');
            const existing = await clients.get(userId);
            if (existing?.state === 'READY') {
                return {
                    userId,
                    clientId: existing.clientId,
                    isAccountAbstracted: existing.isAccountAbstracted,
                };
            }
            /**
             * The READY check above is a fast path, not the guard: it reads
             * without locking, so two callers can both see "not ready".
             * Everything that WRITES happens inside the lock, and run()
             * re-reads there, so the loser of the race finds the work done
             * rather than redoing it.
             */
            if (!deps.locks) return run(userId);
            return deps.locks.withLock(userId, () => run(userId));
        },

        async status(userId) {
            const record = await clients.get(userId);
            if (!record) {
                return { state: 'NONE', signingCurves: [], backupCurves: [], missing: ['No Tatum client yet.'] };
            }

            const signingCurves = await shares.curvesHeld(userId, 'SIGNING');
            const backupCurves = await shares.curvesHeld(userId, 'BACKUP');
            const missing: string[] = [];

            for (const curve of CURVES) {
                if (!signingCurves.includes(curve)) missing.push(`No ${curve} signing share stored.`);
                if (!backupCurves.includes(curve)) missing.push(`No ${curve} backup share stored.`);
            }
            if (Object.keys(record.addresses).length === 0) missing.push('No addresses cached.');

            let state: ProvisionState = record.state;
            if (record.state !== 'EJECTED') state = missing.length === 0 ? 'READY' : 'INCOMPLETE';

            return { state, clientId: record.clientId, signingCurves, backupCurves, missing };
        },

        /**
         * Gated on the BACKUP, not just the shares.
         *
         * A wallet that can hold funds but cannot be recovered should not
         * be put to work, so that window is closed deliberately rather
         * than left to chance.
         */
        async isReadyToSign(userId) {
            const s = await this.status(userId);
            return s.state === 'READY';
        },

        async verifyBackup(userId) {
            const held = await shares.curvesHeld(userId, 'BACKUP');
            if (held.length < CURVES.length) {
                return {
                    ok: false,
                    curves: held,
                    reason: `Only ${held.length} of ${CURVES.length} backup shares are stored. ` +
                        'There is nothing to recover from for the missing curve.',
                };
            }

            // Both plaintext backup shares have to be in hand at once:
            // recoverWallet takes the whole backup response, not one curve.
            // Nested withShare keeps each inside its own callback rather
            // than returning either.
            try {
                const recovered = await clients.withApiKey(userId, (apiKey) =>
                    shares.withShare({ userId, curve: 'SECP256K1', kind: 'BACKUP' }, (secp) =>
                        shares.withShare({ userId, curve: 'ED25519', kind: 'BACKUP' }, (ed) =>
                            api.recoverWallet(apiKey, {
                                SECP256K1: { share: secp, id: '' },
                                ED25519: { share: ed, id: '' },
                            }),
                        ),
                    ),
                );

                const got = CURVES.filter((c) => Boolean(recovered?.[c]?.share));
                if (got.length < CURVES.length) {
                    return {
                        ok: false,
                        curves: got,
                        reason: 'Recovery returned no share for ' +
                            CURVES.filter((c) => !got.includes(c)).join(', ') +
                            '. The backup exists but does not rebuild a usable wallet.',
                    };
                }
                // The shares are NOT stored. They go out of scope here,
                // which is the whole point of verifying rather than
                // recovering.
                return { ok: true, curves: got };
            } catch (err) {
                const wrapped = wrap(err, { userId, step: 'recoverWallet' });
                return {
                    ok: false,
                    curves: [],
                    reason: `${wrapped.code}: ${String(wrapped.meta.detail ?? wrapped.message)}`,
                };
            }
        },
    };
}

/* ═══════════════════════════════════════════════════════════════════════
   The real Tatum-backed implementation
   ═══════════════════════════════════════════════════════════════════════ */

/**
 * Wraps the SDK into `WalletApi`. The only file besides core/sdk.ts that
 * touches it, and the reason every other file here is offline-testable.
 */
export function tatumWalletApi(sdkDeps: {
    custodian: () => Promise<{
        createClient(options: { body: { isAccountAbstracted: boolean } }): Promise<{
            id?: string; clientApiKey?: string; isAccountAbstracted?: boolean;
        }>;
    }>;
    forClient: (token: string) => Promise<{
        generateWallet(): Promise<GeneratedShares>;
        backupWallet(options: { body: { generateResponse: string } }): Promise<GeneratedShares>;
        updateSigningSharePairs(options: { body: { signingSharePairIds: string[]; status: string } }): Promise<void>;
        updateBackupSharePairs(options: { body: { backupSharePairIds: string[]; status: string } }): Promise<void>;
        getClientDetails(): Promise<{ metadata?: { namespaces?: Record<string, { address?: string }> } }>;
        recoverWallet(options: { body: { backupResponse: string } }): Promise<GeneratedShares>;
    }>;
}): WalletApi {
    return {
        async createClient({ isAccountAbstracted }) {
            const c = await sdkDeps.custodian();
            return c.createClient({ body: { isAccountAbstracted } });
        },

        async generateWallet(clientApiKey) {
            const client = await sdkDeps.forClient(clientApiKey);
            return client.generateWallet();
        },

        async confirmSigningStored(clientApiKey, signingSharePairIds) {
            const client = await sdkDeps.forClient(clientApiKey);
            // 'STORED_CLIENT' means the share is held client-side, which is
            // what we do. 'STORED_DATABASE' would be a different claim.
            await client.updateSigningSharePairs({
                body: { signingSharePairIds, status: 'STORED_CLIENT' },
            });
        },

        async backupWallet(clientApiKey, generateResponse) {
            const client = await sdkDeps.forClient(clientApiKey);
            // The SDK wants the ORIGINAL generate response, JSON-stringified.
            return client.backupWallet({
                body: { generateResponse: JSON.stringify(generateResponse) },
            });
        },

        async confirmBackupStored(clientApiKey, backupSharePairIds) {
            const client = await sdkDeps.forClient(clientApiKey);
            // 'STORED_CLIENT_BACKUP_SHARE' because we hold the ciphertext
            // ourselves. The _KEY variant is for passkey/hardware methods.
            await client.updateBackupSharePairs({
                body: { backupSharePairIds, status: 'STORED_CLIENT_BACKUP_SHARE' },
            });
        },

        async recoverWallet(clientApiKey, backupResponse) {
            const client = await sdkDeps.forClient(clientApiKey);
            return client.recoverWallet({
                body: { backupResponse: JSON.stringify(backupResponse) },
            });
        },

        async addresses(clientApiKey) {
            const client = await sdkDeps.forClient(clientApiKey);
            const details = await client.getClientDetails();
            const out: Record<string, string> = {};
            for (const [ns, entry] of Object.entries(details.metadata?.namespaces ?? {})) {
                if (entry?.address) out[ns] = entry.address;
            }
            return out;
        },
    };
}
