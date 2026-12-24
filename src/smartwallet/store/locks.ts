/**
 * A per-user provisioning lock.
 *
 * ── why this exists ──────────────────────────────────────────────────
 *
 * `createClient` at Tatum cannot be undone. The `clientApiKey` comes back
 * from that one call and never again, and the custodian API has no delete.
 * A client created twice for one user leaves one permanently stranded:
 * listed, unusable, unremovable.
 *
 * The provisioner is idempotent across SEQUENTIAL retries — every step
 * checks whether its own work is already done, so a failed attempt resumes.
 * It was never safe against CONCURRENT ones. Both callers read "no record",
 * both call createClient, and the database's unique constraint rejects the
 * second write AFTER the second client already exists.
 *
 * That was tolerable while provisioning was a manual probe. With lazy
 * provisioning it is the ordinary path: one signup creating USDC, USDT and
 * a native wallet fires three provisions for the same user at once.
 *
 * ── why a table and not an advisory lock ─────────────────────────────
 *
 * `pg_advisory_lock` is session-scoped and must be released on the same
 * connection that took it. Prisma hands out pooled connections and gives no
 * such guarantee outside a transaction, and the alternative — holding a
 * transaction open for the whole provision — pins a connection for ~31
 * seconds out of a pool of 20.
 *
 * A row with `userId @unique` needs neither. Inserting is acquiring, the
 * loser gets P2002, and nothing is held open in between.
 */

import { SmartWalletError } from '../core/errors';

export interface LockPort {
    /**
     * Must FAIL rather than upsert when the userId is already held — the
     * unique constraint is the entire mechanism. Returns the acquisition
     * time so the caller can reason about staleness.
     */
    insert(userId: string, holder: string | null): Promise<void>;
    byUserId(userId: string): Promise<{ userId: string; acquiredAt: Date; holder: string | null } | null>;
    remove(userId: string): Promise<void>;
    /** Delete only if still the same acquisition. Prevents stealing a lock twice. */
    removeIfAcquiredAt(userId: string, acquiredAt: Date): Promise<boolean>;
}

export interface LockStore {
    /**
     * Run `fn` with the user's provisioning lock held, or throw.
     *
     * Never silently proceeds without the lock. A caller that cannot take it
     * must not create a client — that is the whole point — so contention is
     * an error the caller can retry, not a condition to work around.
     */
    withLock<T>(userId: string, fn: () => Promise<T>): Promise<T>;
}

/**
 * How long before a lock is assumed abandoned.
 *
 * A process that dies mid-provision leaves its row behind and would block
 * that user forever. Stealing is therefore necessary and also dangerous: if
 * the original holder is in fact alive and between createClient and the
 * insert, a steal re-creates exactly the race this file prevents.
 *
 * Provisioning was measured end to end at ~31 seconds. Ten minutes is
 * roughly twenty times that, which makes a false steal mean a process that
 * hung for ten minutes and then resumed — rare enough to accept, and far
 * better than a user who can never be provisioned again.
 */
export const STALE_AFTER_MS = 10 * 60 * 1000;

export function lockStore(deps: {
    port: LockPort;
    holder?: string;
    now?: () => Date;
}): LockStore {
    const now = deps.now ?? (() => new Date());

    return {
        async withLock(userId, fn) {
            if (!userId) {
                throw new SmartWalletError('INVALID_REQUEST',
                    'A userId is required to take a provisioning lock.', {});
            }

            let held = false;
            try {
                await deps.port.insert(userId, deps.holder ?? null);
                held = true;
            } catch {
                // Someone holds it. The only question is whether they are alive.
                const existing = await deps.port.byUserId(userId);
                if (!existing) {
                    /**
                     * Gone between the failed insert and this read, which
                     * means the other holder finished. Do NOT retry blindly:
                     * the work it finished is very likely the work we were
                     * about to do, so the caller should re-read state first.
                     */
                    throw new SmartWalletError('PROVISION_IN_PROGRESS',
                        'Another provisioning attempt for this user just finished. ' +
                        'Re-read the client record before trying again; it probably ' +
                        'exists now.', { userId, step: 'lock' });
                }

                const age = now().getTime() - existing.acquiredAt.getTime();
                if (age < STALE_AFTER_MS) {
                    throw new SmartWalletError('PROVISION_IN_PROGRESS',
                        'This user is being provisioned right now by another process. ' +
                        'Creating a client anyway would strand one at Tatum permanently, ' +
                        `so this attempt stops instead. Held for ${Math.round(age / 1000)}s ` +
                        `by ${existing.holder ?? 'an unnamed holder'}.`,
                        { userId, step: 'lock', heldForMs: age, holder: existing.holder });
                }

                /**
                 * Stale. Take it over, but only if nobody else does first —
                 * removeIfAcquiredAt fails for every loser, so exactly one
                 * of several simultaneous stealers proceeds.
                 */
                const stolen = await deps.port.removeIfAcquiredAt(userId, existing.acquiredAt);
                if (!stolen) {
                    throw new SmartWalletError('PROVISION_IN_PROGRESS',
                        'A stale provisioning lock for this user was taken over by ' +
                        'another process first.', { userId, step: 'lock' });
                }
                try {
                    await deps.port.insert(userId, deps.holder ?? null);
                    held = true;
                } catch {
                    throw new SmartWalletError('PROVISION_IN_PROGRESS',
                        'A stale provisioning lock was cleared but another process ' +
                        'claimed it before this one.', { userId, step: 'lock' });
                }
            }

            try {
                return await fn();
            } finally {
                /**
                 * Release even when fn throws. A failed provision must be
                 * retryable, and the provisioner resumes from whatever it
                 * managed to write.
                 *
                 * A failure to release is swallowed: the work is already
                 * done or already lost, and throwing here would replace the
                 * real error with a janitorial one. The staleness window
                 * clears it either way.
                 */
                if (held) {
                    try { await deps.port.remove(userId); } catch { /* staleness clears it */ }
                }
            }
        },
    };
}

/** In-memory port, for tests. Mirrors the unique constraint exactly. */
export function memoryLockPort(): LockPort & { size(): number } {
    const rows = new Map<string, { userId: string; acquiredAt: Date; holder: string | null }>();
    return {
        async insert(userId, holder) {
            if (rows.has(userId)) {
                // Shaped like Prisma's duplicate-key failure, because the
                // real constraint is what this stands in for.
                throw Object.assign(new Error('Unique constraint failed on userId'), { code: 'P2002' });
            }
            rows.set(userId, { userId, acquiredAt: new Date(), holder });
        },
        async byUserId(userId) { return rows.get(userId) ?? null; },
        async remove(userId) { rows.delete(userId); },
        async removeIfAcquiredAt(userId, acquiredAt) {
            const row = rows.get(userId);
            if (!row || row.acquiredAt.getTime() !== acquiredAt.getTime()) return false;
            rows.delete(userId);
            return true;
        },
        size() { return rows.size; },
    };
}
