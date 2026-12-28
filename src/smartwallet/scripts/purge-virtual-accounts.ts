import 'dotenv/config';
/* eslint-disable no-console */
/**
 * Delete the virtual accounts the wallet purge left behind.
 *
 *   npx ts-node src/smartwallet/scripts/purge-virtual-accounts.ts            # report only
 *   npx ts-node src/smartwallet/scripts/purge-virtual-accounts.ts --dump     # + write a JSON archive
 *   npx ts-node src/smartwallet/scripts/purge-virtual-accounts.ts --execute --dump
 *
 * The wallet purge on 2026-12-27 deleted Wallet rows and left every
 * VirtualAccount standing, because nothing in the schema connects them —
 * Wallet.id is set to account.id by convention, with no foreign key. So
 * createAccount() keeps finding them (it is unique on
 * userId+currency+type+blockchain) and provisioning reattaches to accounts
 * from July and August carrying stale balances, while logging them as
 * "Virtual account created".
 *
 * ── What this refuses to do ──────────────────────────────────────────
 * FIAT accounts are excluded unless --include-fiat. They hold real customer
 * money: the last purge had ~45,900 NGN in scope before that guard was
 * added. An account still backed by a live Wallet row is excluded unless
 * --include-live, because that one is in use rather than orphaned.
 *
 * ── Deletion order ───────────────────────────────────────────────────
 * Nothing cascades — there is not one onDelete in any of these relations —
 * so children go first or the whole transaction fails on a foreign key:
 *
 *   LiveActivity → LedgerEntry → Block → VirtualTransaction
 *   → VirtualAccountAddress → VirtualAccount
 *
 * LedgerEntry and Block hang off BOTH VirtualAccount and VirtualTransaction,
 * so they are deleted by either link, and VirtualTransaction cannot go until
 * both are gone.
 *
 * One transaction, 120s. Half a purge is worse than none.
 */
import { nodeProcess } from '../core/env';
import { writeFileSync } from 'fs';

declare const console: { log(...a: unknown[]): void };

const argv = nodeProcess.argv.slice(2);
const has = (f: string) => argv.includes(`--${f}`);
const EXECUTE = has('execute');
const DUMP = has('dump');
/**
 * --everything: a true clean slate. Fiat included, live-backed accounts
 * included, and the orders attached to the blocks are DELETED rather than
 * unlinked, along with their logs and awaiting rows.
 *
 * Asked for deliberately on 2026-12-28 to start the ledger over. It takes
 * real customer balances with it — 35,425.95 NGN among them — so it is one
 * explicit flag rather than something reachable by combining two others.
 */
const EVERYTHING = has('everything');
/**
 * Delete EVERY order, not just those reachable from the blocks in scope.
 *
 * Orders are not linked to a virtual account at all — they hang off User,
 * Pair and Block. The wallet purge already took the blocks, so with zero
 * blocks left there is no path from an account to an order, and
 * --everything deletes none. That is a surprise worth a flag of its own
 * rather than widening --everything to reach things it cannot see.
 */
const ORDERS_ALL = has('orders-all') || has('everything');
/**
 * Every block, not only those reachable from the accounts in scope.
 *
 * 25 blocks survived the wallet purge with no path back to any virtual
 * account — their walletId points at wallets that no longer exist. They are
 * unreachable by definition, so only a flag that ignores reachability can
 * take them.
 */
const BLOCKS_ALL = has('blocks-all') || has('everything');
const INCLUDE_FIAT = has('include-fiat') || EVERYTHING;
const INCLUDE_LIVE = has('include-live') || EVERYTHING;
const RULE = '─'.repeat(72);

/**
 * Refuse a flag this script does not know.
 *
 * `--everything` was passed to a copy that predated it, so it was ignored in
 * silence and the run reported the DEFAULT scope — which looked like a
 * considered answer rather than a flag that went nowhere. On a script whose
 * job is deleting things, a misunderstood argument has to be loud.
 */
const KNOWN = ['execute', 'dump', 'include-fiat', 'include-live', 'everything', 'orders-all', 'blocks-all'];
const unknown = argv.filter((a) => a.startsWith('--') && !KNOWN.includes(a.slice(2)));
if (unknown.length) {
    console.log(`\n  ✗ Unknown flag: ${unknown.join(' ')}`);
    console.log(`    Known: ${KNOWN.map((k) => `--${k}`).join(' ')}`);
    console.log('    If you expected this flag to exist, git pull — nothing was read.\n');
    nodeProcess.exit(1);
}

/** Everything that is not a crypto asset. Matched case-insensitively. */
const FIAT = ['NGN', 'USD', 'GHS', 'KES', 'ZAR', 'XAF', 'XOF', 'EUR', 'GBP', 'CAD'];

async function main() {
    type Delegate = {
        count(a?: unknown): Promise<number>;
        findMany(a?: unknown): Promise<unknown[]>;
        deleteMany(a?: unknown): Promise<{ count: number }>;
        updateMany(a?: unknown): Promise<{ count: number }>;
    };
    type Db = Record<string, Delegate> & {
        $transaction<T>(
            fn: (tx: unknown) => Promise<T>,
            opts?: { timeout?: number; maxWait?: number },
        ): Promise<T>;
        $disconnect(): Promise<void>;
    };
    const prisma = (await import('../../config/prisma.client')).default as never as Db;

    console.log(RULE);
    console.log(`PURGE VIRTUAL ACCOUNTS — ${EXECUTE ? '🔴 EXECUTE' : 'REPORT ONLY'}`);
    if (EVERYTHING) {
        console.log('--everything: FIAT INCLUDED, plus EVERY order and EVERY block in the');
        console.log('database — not only those reachable from these accounts.');
    }
    if (ORDERS_ALL && !EVERYTHING) {
        console.log('--orders-all: EVERY order in the database, not only those in scope.');
    }
    if (BLOCKS_ALL && !EVERYTHING) {
        console.log('--blocks-all: EVERY block in the database.');
    }
    console.log(RULE);

    // ── 1. Who is in scope ───────────────────────────────────────────
    const all = await prisma.virtualAccount.findMany({
        select: {
            id: true, userId: true, currency: true, blockchain: true, type: true,
            status: true, label: true, balance: true, frozen: true, available: true,
            createdAt: true,
        },
    }) as Array<Record<string, any>>;

    // The link is by convention: Wallet.id === VirtualAccount.id, with no
    // foreign key. So "is it live" is a lookup, not a join.
    const liveWalletIds = new Set(
        ((await prisma.wallet.findMany({ select: { id: true } })) as Array<{ id: string }>)
            .map((w) => w.id),
    );

    const isFiat = (a: Record<string, any>) =>
        FIAT.includes(String(a.currency ?? '').toUpperCase());

    const skippedFiat = all.filter((a) => isFiat(a) && !INCLUDE_FIAT);
    const skippedLive = all.filter(
        (a) => liveWalletIds.has(a.id) && !INCLUDE_LIVE && !(isFiat(a) && !INCLUDE_FIAT),
    );
    const targets = all.filter(
        (a) => !skippedFiat.includes(a) && !skippedLive.includes(a),
    );

    const num = (v: any) => Number(v ?? 0);
    const funded = targets.filter(
        (a) => num(a.balance) !== 0 || num(a.available) !== 0 || num(a.frozen) !== 0,
    );

    console.log(`\n  ${all.length} virtual account(s) exist.`);
    console.log(`  ${targets.length} in scope · ${skippedFiat.length} fiat skipped · ${skippedLive.length} backed by a live wallet, skipped`);

    if (skippedFiat.length) {
        console.log('\n  FIAT, excluded (real customer money — pass --include-fiat to override):');
        for (const a of skippedFiat) {
            console.log(`    ${a.currency.padEnd(6)} balance=${a.balance} available=${a.available} frozen=${a.frozen}  ${a.id}`);
        }
    }
    if (skippedLive.length) {
        console.log('\n  Backed by a live Wallet row, excluded (--include-live to override):');
        for (const a of skippedLive) {
            console.log(`    ${String(a.currency).padEnd(6)} ${String(a.blockchain ?? '-').padEnd(9)} ${a.id}`);
        }
    }

    if (funded.length) {
        console.log(`\n  ⚠ ${funded.length} of the accounts to delete carry a NON-ZERO balance:`);
        for (const a of funded) {
            console.log(
                `    ${String(a.currency).padEnd(6)} ${String(a.blockchain ?? '-').padEnd(9)}` +
                ` balance=${a.balance} available=${a.available} frozen=${a.frozen}` +
                `  created ${new Date(a.createdAt).toISOString().slice(0, 10)}`,
            );
        }
        console.log('    These are ledger balances, not chain balances. Deleting them');
        console.log('    does not move or destroy any coin — but it does destroy the');
        console.log('    record of what the ledger thought was there.');
    }

    if (targets.length === 0) {
        console.log('\n  Nothing to do.\n');
        await prisma.$disconnect();
        return;
    }

    const ids = targets.map((a) => a.id);

    // ── 2. What hangs off them ───────────────────────────────────────
    const byAccount = { in: ids };
    const txRows = await prisma.virtualTransaction.findMany({
        where: { OR: [{ fromAccountId: byAccount }, { toAccountId: byAccount }] },
        select: { id: true },
    }) as Array<{ id: string }>;
    const txIds = txRows.map((t) => t.id);

    /**
     * Field names, checked against the schema rather than guessed:
     *   LedgerEntry → transactionId          (VirtualTransaction)
     *   Block       → virtualTransactionId   (NOT transactionId)
     *   LiveActivity→ virtualTransactionId
     *
     * The first run of this script used `transactionId` on Block, which the
     * model does not have, and died on the count. The two models name the
     * same relation differently and a combined grep made them look alike.
     */
    const blockWhere = {
        OR: [
            { virtualAccountId: byAccount },
            ...(txIds.length ? [{ virtualTransactionId: { in: txIds } }] : []),
        ],
    };
    const ledgerWhere = {
        OR: [
            { debitAccountId: byAccount },
            { creditAccountId: byAccount },
            ...(txIds.length ? [{ transactionId: { in: txIds } }] : []),
        ],
    };

    // Blocks have Orders hanging off them. Order.blockId is optional, so
    // they are UNLINKED, not deleted — an order is a business record and
    // nothing here is a reason to lose one.
    const blockRows = await prisma.block.findMany({
        where: BLOCKS_ALL ? {} : blockWhere, select: { id: true },
    }) as Array<{ id: string }>;
    const blockIds = blockRows.map((b) => b.id);

    const counts = {
        liveActivity: txIds.length
            ? await prisma.liveActivity.count({ where: { virtualTransactionId: { in: txIds } } })
            : 0,
        ledgerEntry: await prisma.ledgerEntry.count({ where: ledgerWhere }),
        block: blockIds.length,
        virtualTransaction: txIds.length,
        virtualAccountAddress: await prisma.virtualAccountAddress.count({
            where: { virtualAccountId: byAccount },
        }),
        virtualAccount: targets.length,
    };

    const orderRows = ORDERS_ALL
        ? await prisma.order.findMany({ select: { id: true } }) as Array<{ id: string }>
        : blockIds.length
            ? await prisma.order.findMany({ where: { blockId: { in: blockIds } }, select: { id: true } }) as Array<{ id: string }>
            : [];
    const orderIds = orderRows.map((o) => o.id);

    // Unlinked by default; deleted under --everything. OrderLog and Awaiting
    // both point at Order, so they go first either way when it is deleted.
    const ordersToUnlink = (EVERYTHING || ORDERS_ALL) ? 0 : orderIds.length;
    const ordersToDelete = (EVERYTHING || ORDERS_ALL) ? orderIds.length : 0;
    const orderLogs = (EVERYTHING || ORDERS_ALL) && orderIds.length
        ? await prisma.orderLog.count({ where: { orderId: { in: orderIds } } })
        : 0;
    const awaitingRows = (EVERYTHING || ORDERS_ALL) && orderIds.length
        ? await prisma.awaiting.findMany({
              where: { orderId: { in: orderIds } }, select: { id: true },
          }) as Array<{ id: string }>
        : [];
    const awaitingIds = awaitingRows.map((a) => a.id);
    const awaitings = awaitingIds.length;

    /**
     * postDetails.awaitingId → Awaiting.
     *
     * Found by scanning the schema for EVERY foreign key into the delete
     * set, rather than the ones I happened to look at — which is how
     * Block.Order was missed earlier. Without this the awaiting delete fails
     * on a foreign key and rolls the whole transaction back.
     *
     * awaitingId is nullable, so these could be unlinked. They are deleted:
     * a postDetail is the payout instruction attached to an awaiting row,
     * and orphaned from it, it describes nothing.
     */
    const postDetails = awaitingIds.length
        ? await prisma.postDetails.count({ where: { awaitingId: { in: awaitingIds } } })
        : 0;

    /**
     * Ledger entries that straddle the line.
     *
     * Double entry means ONE row names BOTH sides. An off-ramp writes a
     * single entry debiting the USDC account and crediting the NGN one. The
     * USDC account is in scope; the NGN account is preserved — and the entry
     * must still go, because debitAccountId is a required foreign key to an
     * account about to be deleted. Keeping it is not an option the database
     * offers.
     *
     * So a preserved balance survives as a NUMBER while the record of how it
     * got there does not. That is a real loss, it is invisible in a count of
     * rows, and it is the kind of thing found months later by someone trying
     * to explain a figure. Counted separately and said out loud.
     */
    const preservedIds = [...skippedFiat, ...skippedLive].map((a) => a.id);
    const crossing = preservedIds.length
        ? await prisma.ledgerEntry.count({
              where: {
                  AND: [
                      ledgerWhere,
                      {
                          OR: [
                              { debitAccountId: { in: preservedIds } },
                              { creditAccountId: { in: preservedIds } },
                          ],
                      },
                  ],
              },
          })
        : 0;

    /**
     * Totals for the whole database, beside the in-scope counts.
     *
     * "0 block" is ambiguous on its own: it could mean none are linked to
     * these accounts, or none exist. Those call for different decisions, and
     * the first one quietly made --everything a no-op for orders.
     */
    const totalBlocks = await prisma.block.count();
    const totalOrders = await prisma.order.count();

    console.log('\n  Rows that would be deleted:');
    for (const [k, v] of Object.entries(counts)) console.log(`    ${String(v).padStart(6)}  ${k}`);
    if (totalBlocks !== counts.block || totalOrders !== ordersToDelete + ordersToUnlink) {
        console.log('\n  For comparison, what exists in the whole database:');
        console.log(`    ${String(totalBlocks).padStart(6)}  block      (${counts.block} reachable from these accounts)`);
        console.log(`    ${String(totalOrders).padStart(6)}  order      (${ordersToDelete + ordersToUnlink} in scope)`);
        if (totalOrders > 0 && ordersToDelete + ordersToUnlink === 0) {
            console.log('\n    Orders hang off User, Pair and Block — never off a virtual');
            console.log('    account. With no blocks left there is no path to them, so');
            console.log('    --everything reaches none. Use --orders-all to delete them all.');
        }
    }
    if (crossing) {
        console.log(`\n  ⚠ ${crossing} of those ${counts.ledgerEntry} ledger entries also name an account`);
        console.log('    you are PRESERVING — almost certainly fiat. They are one half of a');
        console.log('    double entry whose other half is being deleted, so they cannot be kept:');
        console.log('    the account they point at is going away.');
        console.log('');
        console.log('    The preserved balances are not changed. Their HISTORY is what goes.');
        console.log('    If that history matters, --dump archives these rows first.');
    }
    if (ordersToUnlink) {
        console.log(`\n  ${ordersToUnlink} order(s) point at those blocks. They will be UNLINKED`);
        console.log('  (blockId set to null), not deleted — an order is a business record.');
    }
    if ((EVERYTHING || ORDERS_ALL) && (ordersToDelete || orderLogs || awaitings || postDetails)) {
        console.log('\n  --everything also deletes:');
        console.log(`    ${String(postDetails).padStart(6)}  postDetails`);
        console.log(`    ${String(awaitings).padStart(6)}  awaiting`);
        console.log(`    ${String(orderLogs).padStart(6)}  orderLog`);
        console.log(`    ${String(ordersToDelete).padStart(6)}  order`);
    }

    // ── 3. Archive ───────────────────────────────────────────────────
    if (DUMP) {
        const stamp = new Date().toISOString().replace(/[:.]/g, '-');
        const file = `virtual-accounts-${stamp}.json`;
        writeFileSync(file, JSON.stringify({
            takenAt: new Date().toISOString(),
            flags: { INCLUDE_FIAT, INCLUDE_LIVE },
            counts,
            accounts: targets,
            skippedFiat, skippedLive,
            transactionIds: txIds,
            /**
             * The rows that cannot be reconstructed from anywhere else. The
             * accounts are re-creatable; this history is not.
             */
            ledgerEntries: await prisma.ledgerEntry.findMany({ where: ledgerWhere }),
            orders: orderIds.length
                ? await prisma.order.findMany({ where: { id: { in: orderIds } } })
                : [],
            virtualTransactions: txIds.length
                ? await prisma.virtualTransaction.findMany({ where: { id: { in: txIds } } })
                : [],
        }, null, 2));
        console.log(`\n  Archive written: ${file}`);
    }

    if (!EXECUTE) {
        console.log('\n  Nothing was deleted.');
        console.log('  Next:  --dump                write the archive');
        console.log('         --execute --dump     delete\n');
        await prisma.$disconnect();
        return;
    }
    if (!DUMP) {
        console.log('\n  ✗ --execute requires --dump in the SAME run.');
        console.log('    There is no undo and these rows carry balances.\n');
        await prisma.$disconnect();
        nodeProcess.exit(1);
        return;
    }

    // ── 4. Delete ────────────────────────────────────────────────────
    console.log('\n  Deleting…');
    const done: Record<string, number> = {};
    try {
        await prisma.$transaction(async (txc) => {
            const tx = txc as Record<string, Delegate>;

            /**
             * Each statement is guarded on the count the report took. Prisma
             * validates an operation whether or not it matches a row, so an
             * unguarded call against an empty set still fails on a bad
             * argument — which is how the last purge died on
             * bankDetails.walletId.
             */
            if (counts.liveActivity) {
                done.liveActivity = (await tx.liveActivity.deleteMany({
                    where: { virtualTransactionId: { in: txIds } },
                })).count;
            }
            if (counts.ledgerEntry) {
                done.ledgerEntry = (await tx.ledgerEntry.deleteMany({ where: ledgerWhere })).count;
            }
            /**
             * Order order: OrderLog and Awaiting both point at Order, and
             * Order points at Block. Children first or the foreign keys
             * refuse, and the whole transaction rolls back.
             */
            // postDetails points at Awaiting, so it goes first.
            if (postDetails) {
                done.postDetails = (await tx.postDetails.deleteMany({
                    where: { awaitingId: { in: awaitingIds } },
                })).count;
            }
            if (awaitings) {
                done.awaiting = (await tx.awaiting.deleteMany({
                    where: { id: { in: awaitingIds } },
                })).count;
            }
            if (orderLogs) {
                done.orderLog = (await tx.orderLog.deleteMany({
                    where: { orderId: { in: orderIds } },
                })).count;
            }
            if (ordersToDelete) {
                done.order = (await tx.order.deleteMany({
                    where: { id: { in: orderIds } },
                })).count;
            }
            if (ordersToUnlink) {
                done.ordersUnlinked = (await tx.order.updateMany({
                    where: { blockId: { in: blockIds } },
                    data: { blockId: null },
                })).count;
            }
            if (counts.block) {
                done.block = (await tx.block.deleteMany({ where: { id: { in: blockIds } } })).count;
            }
            if (counts.virtualTransaction) {
                done.virtualTransaction = (await tx.virtualTransaction.deleteMany({
                    where: { id: { in: txIds } },
                })).count;
            }
            if (counts.virtualAccountAddress) {
                done.virtualAccountAddress = (await tx.virtualAccountAddress.deleteMany({
                    where: { virtualAccountId: byAccount },
                })).count;
            }
            done.virtualAccount = (await tx.virtualAccount.deleteMany({
                where: { id: byAccount },
            })).count;
        }, {
            // The last purge died at Prisma's 5s default on statement seven
            // of nine. Atomicity is the point: the alternative to one
            // transaction is a purge that half-succeeds.
            timeout: 120_000,
            maxWait: 10_000,
        });
    } catch (err) {
        console.log('\n  ✗ THE TRANSACTION ROLLED BACK. NOTHING WAS DELETED.');
        console.log(`    ${(err as Error)?.message?.split('\n').slice(0, 6).join('\n    ')}`);
        await prisma.$disconnect();
        nodeProcess.exit(1);
        return;
    }

    console.log('\n  ✓ Done:');
    for (const [k, v] of Object.entries(done)) console.log(`    ${String(v).padStart(6)}  ${k}`);
    console.log('\n  Provisioning will now create fresh accounts rather than');
    console.log('  reattaching to these.\n');

    await prisma.$disconnect();
}

void main().catch((err) => {
    /**
     * The first run of this script died in the COUNTING phase on a field
     * that does not exist, and it surfaced as an unhandled rejection: 170
     * lines of Prisma internals, no statement of what had happened.
     *
     * Nothing destructive runs before the transaction, so reaching here
     * always means nothing was deleted — say so plainly, because that is
     * the only question worth answering when a purge script crashes.
     */
    console.log('\n  ✗ The script failed before completing. NOTHING WAS DELETED.');
    const msg = (err as Error)?.message ?? String(err);
    // Prisma prints the entire offending query, which here is thousands of
    // ids. The last line is the sentence that says what was wrong.
    const lines = msg.split('\n').map((l) => l.trim()).filter(Boolean);
    console.log(`    ${lines[0]}`);
    if (lines.length > 1) console.log(`    ${lines[lines.length - 1]}`);
    console.log('');
    nodeProcess.exit(1);
});
