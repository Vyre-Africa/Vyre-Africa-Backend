/**
 * The shape of the Prisma delegates the Smart Wallet adapters use.
 *
 * Written by hand so store/prisma.ts type-checks without a generated
 * client — see the note there. prisma-conformance.ts asserts that the
 * REAL client satisfies this, which is what catches a wrong column name.
 *
 * Only what is used. A fuller mirror would drift from the generated types
 * and hide a genuine mismatch behind a hand-written signature.
 */

export interface ShareRow {
    userId: string;
    curve: string;
    kind: string;
    sharePairId: string;
    blob: string;
    keyId: string;
    createdAt: Date;
}

export interface ClientRow {
    userId: string;
    clientId: string;
    apiKeyBlob: string;
    keyId: string;
    isAccountAbstracted: boolean;
    state: string;
    addresses: unknown;
    ejectedAt: Date | null;
    createdAt: Date;
}

export interface TransferRow {
    reference: string;
    chain: string;
    status: string;
    hash: string | null;
    hashKind: string | null;
    txHash: string | null;
    amount: string | null;
    rawAmount: string | null;
    tokenAddress: string | null;
    sponsored: boolean;
    claimedAt: Date;
    settledAt: Date | null;
}

export interface LockRow {
    userId: string;
    acquiredAt: Date;
    holder: string | null;
}

export interface SmartWalletPrisma {
    smartWalletShare: {
        create(args: { data: Record<string, unknown> }): Promise<unknown>;
        findUnique(args: {
            where: { userId_curve_kind: { userId: string; curve: string; kind: string } };
        }): Promise<ShareRow | null>;
        findMany(args: {
            where: { userId: string; kind: string };
            select: { curve: true };
        }): Promise<Array<{ curve: string }>>;
        /**
         * Overload for the health check, which needs userId across ALL
         * users of one kind. Spelled separately rather than loosening the
         * one above: a `select` that does not name a field does not return
         * it, and an earlier version selected only `curve` and then read
         * `userId` off the result — which type-checks through a cast and
         * returns undefined at runtime.
         */
        findMany(args: {
            where: { kind: string };
            select: { userId: true; curve: true };
        }): Promise<Array<{ userId: string; curve: string }>>;
        updateMany(args: {
            where: Record<string, unknown>;
            data: Record<string, unknown>;
        }): Promise<{ count: number }>;
    };
    smartWalletClient: {
        create(args: { data: Record<string, unknown> }): Promise<unknown>;
        findUnique(args: { where: { userId: string } }): Promise<ClientRow | null>;
        updateMany(args: {
            where: Record<string, unknown>;
            data: Record<string, unknown>;
        }): Promise<{ count: number }>;
        count(args: { where: Record<string, unknown> }): Promise<number>;
    };
    smartWalletProvisionLock: {
        /** MUST reject a duplicate userId. The unique constraint is the lock. */
        create(args: { data: Record<string, unknown> }): Promise<unknown>;
        findUnique(args: { where: { userId: string } }): Promise<LockRow | null>;
        /**
         * deleteMany, not delete: releasing a lock that is already gone must
         * not throw. Prisma's `delete` raises P2025 on a missing row, and a
         * release runs in a finally block where a second error would replace
         * the real one.
         */
        deleteMany(args: { where: Record<string, unknown> }): Promise<{ count: number }>;
    };
    smartWalletTransfer: {
        create(args: { data: Record<string, unknown> }): Promise<unknown>;
        findUnique(args: { where: { reference: string } }): Promise<TransferRow | null>;
        updateMany(args: {
            where: Record<string, unknown>;
            data: Record<string, unknown>;
        }): Promise<{ count: number }>;
        deleteMany(args: { where: Record<string, unknown> }): Promise<{ count: number }>;
    };
}
