/**
 * ═══════════════════════════════════════════════════════════════════════
 *  What would break silently
 * ═══════════════════════════════════════════════════════════════════════
 *
 * Every check here exists because its failure does NOT announce itself. A
 * missing environment variable on one runtime, an exhausted gas allowance,
 * a wallet holding funds with half a backup — none of those raise an
 * error until somebody tries to move money, and on the worker that means
 * a job that fails quietly.
 *
 * NOTHING HERE THROWS. A health check that throws cannot report, and the
 * whole point is to answer even when the answer is bad.
 */

import { allChains, type ChainKey } from '../config/chains';
import { classify, redact } from '../core/errors';
import type { KeyProvider } from '../store/shares';
import type { SharePort } from '../store/shares';
import type { ClientStore } from '../store/clients';
import type { Sponsorship } from '../tx/sponsorship';

export interface HealthReport {
    ok: boolean;

    /**
     * Can the key provider resolve at all?
     *
     * The deployment trap: KMS is configured in one place and the shares
     * are read in another. The env vars live wherever someone set them,
     * and @google-cloud/kms has to be installed on the runtime that reads.
     * Without both, every share read fails — on the VM that is a worker
     * that looks healthy and dies on its first job.
     */
    keyProvider: { ok: boolean; keyId?: string; reason?: string };

    /** Can the ESM-only SDK be loaded from this process? */
    sdk: { ok: boolean; reason?: string };

    /** Does the custodian API answer, with this key, from this runtime? */
    custodian: { ok: boolean; clients?: number; reason?: string };

    /**
     * Clients Tatum has that we have no row for.
     *
     * A client at Tatum with no row here is a wallet we cannot reach. The
     * way it happens: createClient succeeds and the database write that
     * follows does not. Our schema has userId @unique, so OUR side cannot
     * hold two clients for one user — but the next provision for that user
     * creates a SECOND client at Tatum, and any funds sent to the first
     * address belong to a wallet whose share we never stored.
     *
     * Informational, not red. The activation client is a known, deliberate
     * stray — it has no wallet and no addresses, so it can hold nothing —
     * and a permanently red field is a field nobody reads.
     */
    orphanedClients: { tatum: number; tracked: number; difference: number; note?: string };

    wallets: {
        total: number;
        incomplete: number;
        ejected: number;
        /**
         * THE NUMBER THAT MATTERS. A wallet whose backup is missing or
         * half-written cannot be recovered if its signing share is lost,
         * and cannot be ejected either. It should be zero, and anything
         * else is worth waking somebody for.
         */
        withoutCompleteBackup: number;
        /** Which ones, so it can be acted on rather than just counted. */
        withoutCompleteBackupUserIds: string[];
    };

    sponsorship: {
        ok: boolean;
        /** Listed but with a zero allowance — pays for nothing. */
        unfunded: string[];
        /** Allowance mostly spent. A sweep that cannot buy gas strands deposits. */
        low: Array<{ chain: string; used: string; limit: string }>;
        reason?: string;
    };

    checkedAt: Date;
}

const CURVES_PER_WALLET = 2;

export function healthCheck(deps: {
    keys: () => Promise<KeyProvider>;
    shares: SharePort;
    clients: ClientStore;
    sponsorship: Sponsorship;
    loadSdk: () => Promise<unknown>;
    listClients: () => Promise<number>;
}) {
    return {
        async run(): Promise<HealthReport> {
            const checkedAt = new Date();

            // ── the key provider ─────────────────────────────────────
            const keyProvider: HealthReport['keyProvider'] = await (async () => {
                try {
                    const provider = await deps.keys();
                    const { keyId } = provider.current();
                    return { ok: true, keyId };
                } catch (err) {
                    return {
                        ok: false,
                        reason: redact(err instanceof Error ? err.message : String(err)).slice(0, 200),
                    };
                }
            })();

            // ── the SDK ──────────────────────────────────────────────
            const sdk: HealthReport['sdk'] = await (async () => {
                try {
                    await deps.loadSdk();
                    return { ok: true };
                } catch (err) {
                    return {
                        ok: false,
                        reason: redact(err instanceof Error ? err.message : String(err)).slice(0, 200),
                    };
                }
            })();

            // ── the provider, reachable from HERE ────────────────────
            // Deliberately a live call rather than a cached flag: the
            // interesting failures are per-runtime, and a flag set at boot
            // on one machine says nothing about another.
            const custodian: HealthReport['custodian'] = await (async () => {
                try {
                    const clients = await deps.listClients();
                    return { ok: true, clients };
                } catch (err) {
                    return { ok: false, reason: `${classify(err)}` };
                }
            })();

            // ── wallets ──────────────────────────────────────────────
            const wallets = await (async (): Promise<HealthReport['wallets']> => {
                try {
                    const counts = await deps.clients.counts();
                    const backups = await deps.shares.countByUser('BACKUP');
                    const complete = new Set(
                        backups.filter((b) => b.curves >= CURVES_PER_WALLET).map((b) => b.userId),
                    );
                    const signing = await deps.shares.countByUser('SIGNING');

                    // A wallet with signing shares but no complete backup.
                    // Measured from the shares rather than the client state,
                    // because state is derived and could be stale while the
                    // rows are the fact.
                    const exposed = signing
                        .filter((srow) => srow.curves > 0 && !complete.has(srow.userId))
                        .map((srow) => srow.userId);

                    return {
                        total: counts.INCOMPLETE + counts.READY + counts.EJECTED,
                        incomplete: counts.INCOMPLETE,
                        ejected: counts.EJECTED,
                        withoutCompleteBackup: exposed.length,
                        withoutCompleteBackupUserIds: exposed.slice(0, 50),
                    };
                } catch {
                    return {
                        total: -1, incomplete: -1, ejected: -1,
                        withoutCompleteBackup: -1, withoutCompleteBackupUserIds: [],
                    };
                }
            })();

            // ── clients Tatum knows and we do not ────────────────────
            const orphanedClients: HealthReport['orphanedClients'] = (() => {
                const tatum = custodian.clients ?? -1;
                const tracked = wallets.total;
                if (tatum < 0 || tracked < 0) {
                    return { tatum, tracked, difference: -1, note: 'could not be compared' };
                }
                const difference = tatum - tracked;
                if (difference === 0) return { tatum, tracked, difference };
                return {
                    tatum, tracked, difference,
                    note: difference > 0
                        ? `${difference} client(s) at Tatum have no row here. One is expected: ` +
                          'the activation client, which has no wallet and can hold nothing. ' +
                          'More than one means a createClient that was not recorded — and the ' +
                          'next provision for that user would make a second wallet.'
                        : `${-difference} row(s) here have no client at Tatum, which should be ` +
                          'impossible and is worth looking at before anything else.',
                };
            })();

            // ── sponsorship ──────────────────────────────────────────
            const sponsorship = await (async (): Promise<HealthReport['sponsorship']> => {
                try {
                    const unfunded = (await deps.sponsorship.unfundedChains())
                        .map(String)
                        // Only the chains we serve. Tatum lists forty, most
                        // of which are nothing to do with us, and a wall of
                        // them buries the four that matter.
                        .filter((c) => allChains().some((e) => e.key === (c as ChainKey)));
                    const low = (await deps.sponsorship.lowChains(0.8))
                        .map((l) => ({ chain: String(l.chain), used: l.used, limit: l.limit }));
                    return { ok: true, unfunded, low };
                } catch (err) {
                    return { ok: false, unfunded: [], low: [], reason: `${classify(err)}` };
                }
            })();

            /**
             * `ok` is deliberately narrow.
             *
             * An unfunded allowance is NOT a failure here: it is the normal
             * state before one is set, and flagging it red would train
             * people to ignore the field. A wallet with no complete backup
             * IS a failure — it is the only item on this report that means
             * funds may already be unreachable.
             */
            const ok = keyProvider.ok
                && sdk.ok
                && custodian.ok
                && wallets.withoutCompleteBackup === 0;

            return { ok, keyProvider, sdk, custodian, orphanedClients, wallets, sponsorship, checkedAt };
        },
    };
}
