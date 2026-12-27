/**
 * ═══════════════════════════════════════════════════════════════════════
 *  Prisma adapters for the three ports
 * ═══════════════════════════════════════════════════════════════════════
 *
 * ⚠️ THIS FILE COULD NOT BE TYPE-CHECKED WHERE IT WAS WRITTEN.
 *
 * The Prisma client is ungenerated in that environment (binaries.prisma.sh
 * is unreachable), and `prisma.smartWalletShare` is therefore an `any`-ish
 * error type — so TypeScript checks NOTHING behind it. A misspelled column
 * or a field that is really a relation compiles clean and fails at
 * runtime. That exact trap broke a build earlier this month:
 * `payout-state.ts` read `r.currency` as a column when it is a relation,
 * and no local check could see it.
 *
 * So this file is deliberately dull. No relations, no nested writes, no
 * `include`, no computed selects — only scalar columns, named to match
 * schema.prisma exactly. Everything interesting lives in the pure files
 * that have 287 tests.
 *
 * BEFORE RELYING ON IT:
 *
 *     npx prisma validate
 *     npx prisma generate
 *     npx tsc --noEmit        # must stay at the 125 baseline
 *     npx prisma migrate dev --name smart_wallets
 *
 * `postinstall` runs `tsc`, and one error there fails the whole build —
 * which is how the VM worker died for three days. Check before deploying,
 * not after.
 */

/**
 * The delegates this file uses, described structurally instead of
 * imported from '@prisma/client'.
 *
 * Importing the generated type makes this whole file uncheckable wherever
 * the client is ungenerated: one TS2305 at the import, and every other
 * error in the file hides behind it. Describing the shape keeps the rest
 * honest.
 *
 * The cost is that the real client is no longer checked against it here —
 * so prisma-conformance.ts does exactly that, in one statement, and fails
 * loudly if a column name is wrong. Run it after `prisma generate`.
 */
import type { SmartWalletPrisma } from './prisma-shape';
import { SmartWalletError } from '../core/errors';
import type { Curve } from '../config/chains';
import type { ProvisionState, SendResult, ChainKey } from '../core/types';
import type { LockPort } from './locks';
import type { ClientPort, ClientRecord } from './clients';
import type { ShareKind, SharePort, ShareRecord } from './shares';
import type { ClaimRecord, IdempotencyPort } from '../tx/idempotency';

/**
 * Prisma's unique-constraint violation.
 *
 * Checked by code rather than by message: P2002 is stable across versions
 * and locales, where the text is not. This is load-bearing — the insert
 * failing is what stops a second wallet shadowing the first, so the
 * failure has to be recognised reliably rather than nearly always.
 */
function isUniqueViolation(err: unknown): boolean {
    return typeof (err as { code?: unknown })?.code === 'string'
        && (err as { code: string }).code === 'P2002';
}

/* ═══════════════════════════════════════════════════════════════════════
   Shares
   ═══════════════════════════════════════════════════════════════════════ */

export function prismaSharePort(prisma: SmartWalletPrisma): SharePort {
    const table = prisma.smartWalletShare;

    return {
        async insert(record: ShareRecord) {
            try {
                await table.create({
                    data: {
                        userId: record.userId,
                        curve: record.curve,
                        kind: record.kind,
                        sharePairId: record.sharePairId,
                        blob: record.blob,
                        keyId: record.keyId,
                    },
                });
            } catch (err) {
                // NOT an upsert. The unique constraint on
                // (userId, curve, kind) is the guard, and this is where it
                // turns into a refusal the caller can act on.
                if (isUniqueViolation(err)) {
                    throw new SmartWalletError('INVALID_REQUEST',
                        'A share already exists for this user, curve and kind.',
                        { curve: record.curve, kind: record.kind });
                }
                throw err;
            }
        },

        async get(userId: string, curve: Curve, kind: ShareKind) {
            const row = await table.findUnique({
                where: { userId_curve_kind: { userId, curve, kind } },
            });
            if (!row) return null;
            return {
                userId: row.userId,
                curve: row.curve as Curve,
                kind: row.kind as ShareKind,
                sharePairId: row.sharePairId,
                blob: row.blob,
                keyId: row.keyId,
                createdAt: row.createdAt,
            };
        },

        async listCurves(userId: string, kind: ShareKind) {
            const rows = await table.findMany({
                where: { userId, kind },
                select: { curve: true },
            });
            return rows.map((r: { curve: string }) => r.curve as Curve);
        },

        async countByUser(kind: ShareKind) {
            // findMany then count in JS, not a groupBy. The structural
            // shape covers only what is used, and adding groupBy would mean
            // hand-writing a signature this file cannot check against the
            // generated client. Fine at current volumes; past a few
            // thousand wallets this wants a groupBy with a having clause.
            //
            // `select` NAMES userId. An earlier version selected only
            // `curve` and read `userId` off the rows — which passes through
            // a cast and is undefined at runtime, so every wallet would
            // have looked like one user with no backups.
            const rows = await table.findMany({
                where: { kind },
                select: { userId: true, curve: true },
            });
            const counts = new Map<string, number>();
            for (const r of rows) counts.set(r.userId, (counts.get(r.userId) ?? 0) + 1);
            return [...counts.entries()].map(([userId, curves]) => ({ userId, curves }));
        },

        async replaceBlob(userId: string, curve: Curve, kind: ShareKind, blob: string, keyId: string) {
            const result = await table.updateMany({
                where: { userId, curve, kind },
                data: { blob, keyId },
            });
            // updateMany rather than update, so a missing row is a count of
            // zero instead of a thrown P2025 — and then our own error.
            if (result.count === 0) {
                throw new SmartWalletError('SHARE_MISSING', 'Nothing to rotate.', { curve, kind });
            }
        },
    };
}

/* ═══════════════════════════════════════════════════════════════════════
   Clients
   ═══════════════════════════════════════════════════════════════════════ */

export function prismaClientPort(prisma: SmartWalletPrisma): ClientPort {
    const table = prisma.smartWalletClient;

    const toRecord = (row: {
        userId: string; clientId: string; apiKeyBlob: string; keyId: string;
        isAccountAbstracted: boolean; state: string; addresses: unknown;
        ejectedAt: Date | null; createdAt: Date;
    }): ClientRecord => ({
        userId: row.userId,
        clientId: row.clientId,
        apiKeyBlob: row.apiKeyBlob,
        keyId: row.keyId,
        isAccountAbstracted: row.isAccountAbstracted,
        state: row.state as ProvisionState,
        // Json column. Narrowed rather than cast: a malformed value here
        // would otherwise surface as `undefined.address` at a deposit.
        addresses: isAddressMap(row.addresses) ? row.addresses : {},
        ejectedAt: row.ejectedAt,
        createdAt: row.createdAt,
    });

    return {
        async insert(record: ClientRecord) {
            try {
                await table.create({
                    data: {
                        userId: record.userId,
                        clientId: record.clientId,
                        apiKeyBlob: record.apiKeyBlob,
                        keyId: record.keyId,
                        isAccountAbstracted: record.isAccountAbstracted,
                        state: record.state,
                        addresses: record.addresses,
                    },
                });
            } catch (err) {
                if (isUniqueViolation(err)) {
                    throw new SmartWalletError('INVALID_REQUEST',
                        'A Smart Wallet client already exists for this user.',
                        { userId: record.userId });
                }
                throw err;
            }
        },

        async byUserId(userId: string) {
            const row = await table.findUnique({ where: { userId } });
            return row ? toRecord(row) : null;
        },

        async setState(userId: string, state: ProvisionState) {
            await table.updateMany({ where: { userId }, data: { state } });
        },

        async setAddresses(userId: string, addresses: Record<string, string>) {
            await table.updateMany({ where: { userId }, data: { addresses } });
        },

        async markEjected(userId: string, at: Date) {
            await table.updateMany({
                where: { userId },
                data: { ejectedAt: at, state: 'EJECTED' },
            });
        },

        async countByState(state: ProvisionState) {
            // NONE is not a stored state — it means no row at all — so it
            // can never be counted here and must answer zero rather than
            // querying for a value the enum does not have.
            if (state === 'NONE') return 0;
            return table.count({ where: { state } });
        },
    };
}

/** A Json column is `unknown` until proven otherwise. */
function isAddressMap(value: unknown): value is Record<string, string> {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
    return Object.values(value as Record<string, unknown>)
        .every((v) => typeof v === 'string');
}

/* ═══════════════════════════════════════════════════════════════════════
   Idempotency
   ═══════════════════════════════════════════════════════════════════════ */

export function prismaIdempotencyPort(prisma: SmartWalletPrisma): IdempotencyPort {
    const table = prisma.smartWalletTransfer;

    const toClaim = (row: {
        reference: string; chain: string; status: string;
        hash: string | null; hashKind: string | null; txHash: string | null;
        amount: string | null; rawAmount: string | null; tokenAddress: string | null;
        sponsored: boolean; claimedAt: Date; settledAt: Date | null;
    }): ClaimRecord => ({
        reference: row.reference,
        chain: row.chain as ChainKey,
        state: row.status === 'DONE' ? 'done' : 'in_flight',
        result: row.status === 'DONE' && row.hash
            ? {
                hash: row.hash,
                hashKind: (row.hashKind === 'userOperation' ? 'userOperation' : 'transaction'),
                chain: row.chain as ChainKey,
                amount: row.amount ?? '',
                rawAmount: row.rawAmount,
                tokenAddress: row.tokenAddress ?? '',
                tokenDecimals: 0,
                reference: row.reference,
                sponsored: row.sponsored,
                submittedAt: row.claimedAt,
            }
            : null,
        claimedAt: row.claimedAt,
        settledAt: row.settledAt,
    });

    return {
        /**
         * An atomic insert-if-absent, NOT a read then write.
         *
         * Two workers racing one reference is precisely what this exists
         * for, and a check followed by an insert loses that race — both
         * read "absent", both insert, one wins and the other sends a
         * second transfer. The unique constraint on `reference` is the
         * only thing that actually decides it, so the write goes first and
         * the conflict is read afterwards.
         */
        async claim(record: ClaimRecord) {
            try {
                await table.create({
                    data: {
                        reference: record.reference,
                        chain: record.chain,
                        status: 'IN_FLIGHT',
                    },
                });
                return null;
            } catch (err) {
                if (!isUniqueViolation(err)) throw err;
                const existing = await table.findUnique({
                    where: { reference: record.reference },
                });
                if (!existing) {
                    // Lost the race and then found nothing: the row was
                    // removed between the two statements. Treating that as
                    // "free to send" would be the one unrecoverable
                    // mistake, so it reads as in flight.
                    return {
                        ...record,
                        state: 'in_flight' as const,
                        result: null,
                    };
                }
                return toClaim(existing);
            }
        },

        async get(reference: string) {
            const row = await table.findUnique({ where: { reference } });
            return row ? toClaim(row) : null;
        },

        async settle(reference: string, result: SendResult) {
            const updated = await table.updateMany({
                where: { reference },
                data: {
                    status: 'DONE',
                    hash: result.hash,
                    hashKind: result.hashKind,
                    amount: result.amount,
                    rawAmount: result.rawAmount,
                    tokenAddress: result.tokenAddress,
                    sponsored: result.sponsored,
                    settledAt: new Date(),
                },
            });
            if (updated.count === 0) {
                throw new SmartWalletError('INVALID_REQUEST',
                    'Settling a reference that was never claimed.', { reference });
            }
        },

        /**
         * ⚠️ Deletes the row, so the reference becomes free again. Only
         * ever called for a send that provably never left — see the
         * warning on `release` in tx/idempotency.ts. After an unanswered
         * request this must NOT be called: the transfer may be on chain,
         * and freeing the reference turns a retry into a double send.
         */
        async release(reference: string) {
            await table.deleteMany({ where: { reference } });
        },
    };
}

/* ═══════════════════════════════════════════════════════════════════════
   Assembly
   ═══════════════════════════════════════════════════════════════════════ */

/**
 * One call to wire the stores to a real database.
 *
 * Takes the PrismaClient rather than importing a singleton, so a caller
 * can pass a transaction client and so nothing here reaches for global
 * state.
 */
export function prismaPorts(prisma: SmartWalletPrisma) {
    return {
        shares: prismaSharePort(prisma),
        clients: prismaClientPort(prisma),
        idempotency: prismaIdempotencyPort(prisma),
        // Declared after this function; a function declaration is hoisted,
        // so the reference is fine and the reading order stays sensible.
        locks: prismaLockPort(prisma),
    };
}

/**
 * The provisioning lock, backed by Postgres.
 *
 * The unique constraint on userId does the work: `create` either succeeds or
 * raises P2002, and that is the whole mutual exclusion. Nothing here needs a
 * transaction, which is the point — an advisory lock would have to be
 * released on the connection that took it, and Prisma pools connections.
 */
export function prismaLockPort(prisma: SmartWalletPrisma): LockPort {
    const table = prisma.smartWalletProvisionLock;
    return {
        async insert(userId, holder) {
            // Deliberately NOT upsert. A duplicate must throw: the throw is
            // how a caller learns somebody else is provisioning this user.
            await table.create({ data: { userId, holder } });
        },
        async byUserId(userId) {
            const row = await table.findUnique({ where: { userId } });
            return row ? { userId: row.userId, acquiredAt: row.acquiredAt, holder: row.holder } : null;
        },
        async remove(userId) {
            await table.deleteMany({ where: { userId } });
        },
        async removeIfAcquiredAt(userId, acquiredAt) {
            /**
             * Conditional on the acquisition time, so two processes that both
             * find the same stale lock cannot both steal it — the second
             * deletes nothing and is told so by the count.
             */
            const { count } = await table.deleteMany({ where: { userId, acquiredAt } });
            return count > 0;
        },
    };
}
