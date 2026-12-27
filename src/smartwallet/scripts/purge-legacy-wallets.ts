import 'dotenv/config';
/* eslint-disable no-console */
/**
 * Delete the legacy wallets and everything that hangs off them.
 *
 *   npx ts-node src/smartwallet/scripts/purge-legacy-wallets.ts            # report only
 *   npx ts-node src/smartwallet/scripts/purge-legacy-wallets.ts --dump     # + write a JSON archive
 *   npx ts-node src/smartwallet/scripts/purge-legacy-wallets.ts --execute  # delete, needs --dump first
 *
 * ── what this is for ─────────────────────────────────────────────────
 *
 * The HD and gas-pump addresses are being replaced by Smart Wallet
 * addresses, and the old rows are to go rather than be retired.
 *
 * ── what it will NOT do without being told ───────────────────────────
 *
 * The ADMIN wallets are excluded by default. They are the treasury that
 * user deposits are swept into, they stay on HD by an earlier decision, and
 * Pair.baseWalletId / quoteWalletId — the exchange's trading pair config —
 * very likely point at them. Deleting those breaks the exchange, not one
 * user's balance. Pass --include-admin only deliberately.
 *
 * It also refuses to run with --execute unless a dump exists. Nine tables
 * are involved and two of them (Awaiting, Block) can hold in-flight state;
 * a dump is the difference between a mistake and an incident.
 *
 * ── two tables are NULLED, not deleted ───────────────────────────────
 *
 *   bankDetails   customer account number, name and bank. KYC data that
 *                 happens to carry a walletId. Deleting it would remove a
 *                 payout destination the user still needs.
 *   Pair          trading pair CONFIGURATION, global, not per user.
 *
 * Everything else is deleted, children before parents, in one transaction.
 */
import { nodeProcess } from '../core/env';
import { writeFileSync } from 'fs';

declare const console: { log(...a: unknown[]): void };

const argv = nodeProcess.argv.slice(2);
const has = (f: string) => argv.includes(`--${f}`);
const EXECUTE = has('execute');
const DUMP = has('dump');
const INCLUDE_ADMIN = has('include-admin');
const INCLUDE_FIAT = has('include-fiat');
const RULE = '─'.repeat(72);

async function main() {
    /**
     * An intersection, not one object literal with an index signature: a
     * `[k: string]` signature has to cover $transaction and $disconnect too,
     * and neither is a table delegate.
     */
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
    const config = (await import('../../config/env.config')).default as { Admin_Id?: string };
    const adminId = config.Admin_Id;

    console.log(RULE);
    console.log(`PURGE LEGACY WALLETS — ${EXECUTE ? '🔴 EXECUTE' : 'REPORT ONLY'}`);
    console.log(RULE);

    if (!adminId && !INCLUDE_ADMIN) {
        console.log('  ✗ config.Admin_Id is not set, so the treasury cannot be excluded.');
        console.log('    Refusing to continue: without it this would delete the admin');
        console.log('    wallets too, and the exchange\'s trading pairs point at them.');
        await prisma.$disconnect();
        nodeProcess.exit(1);
        return;
    }

    /**
     * FIAT WALLETS ARE NOT IN THIS MIGRATION.
     *
     * The first report found ~45,900 NGN spread across six wallets. Those
     * are customer money. They have no deposit address, no subscription and
     * no blockchain anything — nothing about replacing HD addresses with
     * Smart Wallet addresses touches them, and draining crypto did not drain
     * them either, because there was nothing to drain FROM.
     *
     * Deleting them would destroy balances the migration has no reason to
     * touch, so they are excluded unless somebody says otherwise out loud.
     */
    const cryptoOnly = INCLUDE_FIAT ? {} : { currency: { type: 'CRYPTO' as const } };
    const scope = {
        ...(INCLUDE_ADMIN ? {} : { userId: { not: adminId } }),
        ...cryptoOnly,
    };
    const walletIds = (await prisma.wallet.findMany({
        where: scope, select: { id: true },
    }) as Array<{ id: string }>).map((w) => w.id);

    console.log(`  wallets in scope       ${walletIds.length}`);
    console.log(`  admin wallets          ${INCLUDE_ADMIN ? 'INCLUDED ⚠️' : 'excluded (treasury stays on HD)'}`);
    console.log(`  fiat wallets           ${INCLUDE_FIAT ? 'INCLUDED ⚠️  customer NGN balances' : 'excluded (not part of this migration)'}`);
    console.log();

    if (INCLUDE_ADMIN) {
        /**
         * event.service.ts:490
         *
         *     if (!adminWallet) {
         *       logger.warn('Ignored — admin wallet not found', { txId })
         *       return { status: 'ignored', reason: 'admin_wallet_not_found' }
         *     }
         *
         * That guard sits BEFORE the credit, not just before the sweep
         * logic. With no admin wallet row, every deposit webhook is
         * ignored — for every user, on every chain.
         *
         * The lookup is findFirst({ userId: Admin_Id }) with no chain
         * filter, so ANY one admin wallet satisfies it. Recreating a single
         * one restores deposit processing; it does not restore sweeping to
         * the right chain, which that missing filter never guaranteed
         * either.
         */
        const adminCount = await prisma.wallet.count({ where: { userId: adminId } });
        console.log('  🔴 DELETING THE ADMIN WALLETS STOPS DEPOSIT PROCESSING.');
        console.log();
        console.log(`      ${adminCount} admin wallet(s) are in scope. event.service.ts:490`);
        console.log('      returns `admin_wallet_not_found` and IGNORES the webhook when');
        console.log('      none exists — before crediting, for every user and every chain.');
        console.log();
        console.log('      Recreate at least one admin wallet IMMEDIATELY after this runs,');
        console.log('      before any user deposit lands. The lookup has no chain filter,');
        console.log('      so any single one satisfies the guard.');
        console.log();
    }

    if (walletIds.length === 0) {
        console.log('  Nothing to do.');
        await prisma.$disconnect();
        return;
    }

    const inScope = { walletId: { in: walletIds } };

    /**
     * Balances first, and loudest.
     *
     * A row with a balance is a user's money. The drain was supposed to
     * happen before this; if anything is still non-zero either it did not
     * finish or a deposit landed since.
     */
    /**
     * accountBalance and availableBalance — there is no `balance` column.
     * The first version of this queried one and would have thrown on the
     * first run, which is the good outcome; the bad one is a `NOT: {balance:
     * '0'}` that silently matches nothing and reports every wallet as empty.
     *
     * BOTH are checked. availableBalance can be zero while accountBalance
     * still holds funds behind an active Block, and a wallet like that is
     * not drained, it is encumbered.
     */
    const reallyFunded = await prisma.wallet.findMany({
        where: { ...scope, OR: [{ accountBalance: { gt: 0 } }, { availableBalance: { gt: 0 } }] },
        select: { id: true, userId: true, accountBalance: true, availableBalance: true,
                  depositAddress: true, currency: { select: { ISO: true, chain: true } } },
    }) as Array<Record<string, unknown>>;

    if (reallyFunded.length) {
        console.log(`  ⚠️  ${reallyFunded.length} WALLETS STILL HOLD A BALANCE:`);
        for (const w of reallyFunded.slice(0, 15)) {
            const c = w.currency as { ISO: string; chain: string | null };
            console.log(`      acct=${String(w.accountBalance).padStart(14)} avail=${String(w.availableBalance).padStart(14)}` +
                        `  ${c.ISO}/${c.chain ?? '-'}  user=${w.userId}`);
        }
        if (reallyFunded.length > 15) console.log(`      … and ${reallyFunded.length - 15} more`);
        console.log();

        /**
         * availableBalance should never exceed accountBalance, and neither
         * should be negative. Rows like that were found on the first run.
         * Whatever they mean, deleting them removes the only evidence of it.
         */
        const incoherent = reallyFunded.filter((w) =>
            Number(w.accountBalance) < 0 || Number(w.availableBalance) > Number(w.accountBalance));
        if (incoherent.length) {
            console.log(`  ⚠️  ${incoherent.length} WALLET(S) HAVE INCOHERENT BALANCES:`);
            for (const w of incoherent) {
                const c = w.currency as { ISO: string; chain: string | null };
                console.log(`      acct=${String(w.accountBalance).padStart(12)} avail=${String(w.availableBalance).padStart(12)}` +
                            `  ${c.ISO}/${c.chain ?? '-'}  user=${w.userId}`);
            }
            console.log('      A negative account balance, or an available balance above the');
            console.log('      account balance, is not a drained wallet — it is an accounting');
            console.log('      state nobody has explained yet. Deleting these removes the');
            console.log('      only record of how it happened.');
            console.log();
        }
    } else {
        console.log('  ✓ every wallet in scope has a zero balance');
        console.log();
    }

    // ── what each table contributes ──────────────────────────────────
    const DELETE_TABLES: Array<[string, string]> = [
        ['postDetails',    'order detail rows'],
        ['awaiting',       'pending orders'],
        ['block',          'balance holds'],
        ['sweepLog',       'sweep history'],
        ['gasPumpAddress', 'gas pump addresses'],
        ['transaction',    'TRANSACTION HISTORY'],
    ];
    const counts: Record<string, number> = {};
    console.log('  to be DELETED:');
    for (const [table, label] of DELETE_TABLES) {
        const n = await prisma[table].count({ where: inScope });
        counts[table] = n;
        console.log(`    ${String(n).padStart(7)}  ${table.padEnd(16)} ${label}`);
    }
    console.log(`    ${String(walletIds.length).padStart(7)}  ${'wallet'.padEnd(16)} the wallets themselves`);
    console.log();

    const bankN = await prisma.bankDetails.count({ where: inScope });
    const pairBase = await prisma.pair.count({ where: { baseWalletId: { in: walletIds } } });
    const pairQuote = await prisma.pair.count({ where: { quoteWalletId: { in: walletIds } } });
    console.log('  to be UNLINKED (rows kept, walletId set to null):');
    console.log(`    ${String(bankN).padStart(7)}  bankDetails      customer account details — KYC data`);
    console.log(`    ${String(pairBase + pairQuote).padStart(7)}  pair             TRADING PAIR CONFIG`);
    console.log();

    if (pairBase + pairQuote > 0) {
        const dangling = await prisma.pair.findMany({
            where: { OR: [{ baseWalletId: { in: walletIds } }, { quoteWalletId: { in: walletIds } }] },
            select: { id: true, name: true, baseWalletId: true, quoteWalletId: true },
        }) as Array<Record<string, unknown>>;
        console.log('  ⚠️  THESE TRADING PAIRS LOSE A WALLET REFERENCE:');
        for (const p of dangling) {
            const sides = [
                walletIds.includes(p.baseWalletId as string) ? 'base' : null,
                walletIds.includes(p.quoteWalletId as string) ? 'quote' : null,
            ].filter(Boolean).join(' + ');
            console.log(`      ${String(p.name ?? p.id).padEnd(24)} loses: ${sides}`);
        }
        console.log();
        console.log('      They are unlinked, not deleted — they are exchange config, not');
        console.log('      user data. But a pair without its liquidity wallet cannot trade,');
        console.log('      so each one above must be REPOINTED at a new wallet before the');
        console.log('      exchange works again. Write this list down.');
        console.log();
    }

    /**
     * Subscriptions live at TATUM, not here. Deleting the row deletes our
     * record of the id, not the subscription — it keeps firing webhooks for
     * an address no wallet row matches, which event.service.ts resolves to
     * nothing. Harmless but noisy, and it consumes Tatum quota forever.
     *
     * The ids are in the archive so they can be cancelled afterwards. This
     * script does not call Tatum: a purge that deletes rows AND makes remote
     * changes in one pass has two failure modes that cannot be told apart.
     */
    const subs = await prisma.wallet.count({
        where: { ...scope, NOT: { subscriptionId: null } },
    });
    if (subs) {
        console.log(`  ℹ️  ${subs} live Tatum subscription(s) will be ORPHANED.`);
        console.log('      Deleting the row does not cancel the subscription. They will');
        console.log('      keep firing webhooks that match no wallet, and keep using quota.');
        console.log('      Their ids are in the archive; cancel them at Tatum afterwards.');
        console.log();
    }

    /**
     * AwaitingStatus is an ENUM: PENDING | CONFIRMED | PROCESSING |
     * CONFIRMING | SUCCESS | REFUNDED | FAILED | EXPIRED.
     *
     * The first version guessed lowercase variants too and wrapped the query
     * in `.catch(() => 0)`. Prisma rejected the value, the catch swallowed
     * it, and the report printed "0 pending order(s)" — which read as a
     * measurement and was a failure. It said that directly above a deletion
     * prompt.
     *
     * No catch now. If this cannot be counted, the run stops, because an
     * uncounted in-flight order is the thing the check exists to find.
     */
    const IN_FLIGHT = ['PENDING', 'PROCESSING', 'CONFIRMING', 'CONFIRMED'] as const;
    const pendingAwaiting = await prisma.awaiting.count({
        where: { ...inScope, status: { in: IN_FLIGHT as unknown as string[] } },
    });
    const activeBlocks = await prisma.block.count({
        where: { ...inScope, active: true },
    });
    if (pendingAwaiting || activeBlocks) {
        console.log(`  ⚠️  IN-FLIGHT STATE: ${pendingAwaiting} pending order(s), ${activeBlocks} active hold(s).`);
        console.log('      Deleting these abandons work that has not settled. Let them');
        console.log('      finish, or settle them by hand, before purging.');
        console.log();
    }

    // ── the dump ─────────────────────────────────────────────────────
    if (DUMP) {
        const stamp = new Date().toISOString().replace(/[:.]/g, '-');
        const file = `legacy-wallets-${stamp}.json`;
        const archive: Record<string, unknown> = {
            takenAt: new Date().toISOString(),
            adminExcluded: !INCLUDE_ADMIN,
            walletCount: walletIds.length,
            wallets: await prisma.wallet.findMany({ where: scope }),
        };
        for (const [table] of DELETE_TABLES) {
            archive[table] = await prisma[table].findMany({ where: inScope });
        }
        archive.bankDetails = await prisma.bankDetails.findMany({ where: inScope });
        archive.pairs = await prisma.pair.findMany({
            where: { OR: [{ baseWalletId: { in: walletIds } }, { quoteWalletId: { in: walletIds } }] },
        });
        writeFileSync(file, JSON.stringify(archive, null, 2));
        console.log(`  ✓ archive written: ${file}`);
        console.log('    Keep this. It is the only copy of what follows.');
        console.log();
    }

    if (!EXECUTE) {
        console.log('  Report only. Nothing was changed.');
        console.log();
        console.log('  Next:  --dump      write the archive');
        console.log('         --execute   delete (requires an archive to exist)');
        console.log(RULE);
        await prisma.$disconnect();
        return;
    }

    if (!DUMP) {
        console.log('  ✗ --execute requires --dump in the SAME run.');
        console.log('    Nine tables are involved and two can hold in-flight state. The');
        console.log('    archive is what separates a mistake from an incident.');
        console.log(RULE);
        await prisma.$disconnect();
        nodeProcess.exit(1);
        return;
    }

    /**
     * bankDetails.walletId is `String @unique` — REQUIRED — beside a
     * `wallet Wallet?` relation marked optional. An inconsistent pair, and
     * because the scalar is required Prisma does not expose it in `data` at
     * all: `{ walletId: null }` is rejected as an unknown argument, not as a
     * null violation.
     *
     * So a bankDetails row CANNOT be unlinked. The only options are deleting
     * it — which loses a customer's account number, name and bank — or
     * repointing it at another wallet, which this script has no basis to
     * choose. It refuses and says so, rather than discovering it mid-way
     * through a transaction as it did the first time.
     */
    if (bankN > 0 && !has('delete-bank-details')) {
        console.log(`  ✗ ${bankN} bankDetails row(s) point at wallets in scope, and they`);
        console.log('    CANNOT be unlinked: bankDetails.walletId is required, so Prisma');
        console.log('    will not accept null for it.');
        console.log();
        console.log('    The choices are to delete those rows — losing the account number,');
        console.log('    name and bank for that customer — or to repoint them at a wallet');
        console.log('    that survives. This script will not pick for you.');
        console.log();
        console.log('    Pass --delete-bank-details to delete them, or repoint them first.');
        console.log(RULE);
        await prisma.$disconnect();
        nodeProcess.exit(1);
        return;
    }

    if (reallyFunded.length && !has('force-funded')) {
        console.log('  ✗ Refusing: wallets in scope still hold balances, listed above.');
        console.log('    Those rows are a record of money. Drain them, or pass');
        console.log('    --force-funded if the balances are known to be stale.');
        console.log(RULE);
        await prisma.$disconnect();
        nodeProcess.exit(1);
        return;
    }

    console.log('  🔴 DELETING. This cannot be undone.');
    console.log();

    /**
     * One transaction, children before parents.
     *
     * None of these relations declares onDelete: Cascade, so the order is
     * load-bearing — a wallet deleted while a SweepLog still points at it
     * fails on the foreign key, and SweepLog.walletId is NOT nullable, so
     * those rows must go rather than be unlinked.
     */
    let result: Record<string, number>;
    try {
    result = await prisma.$transaction(async (tx: unknown) => {
        const t = tx as Db;
        const done: Record<string, number> = {};

        /**
         * Every statement is guarded on the count the report already took.
         *
         * Prisma validates an operation whether or not it matches a row, so
         * the first run died inside the transaction on a bankDetails update
         * that the report had already measured as affecting ZERO rows. A
         * no-op that can still fail is worth not issuing.
         */
        if (bankN > 0) {
            // Only reachable with --delete-bank-details; see the refusal above.
            done['bankDetails(DELETED)'] =
                (await t.bankDetails.deleteMany({ where: inScope })).count;
        }
        if (pairBase > 0) {
            done['pair.base(unlinked)'] =
                (await t.pair.updateMany({ where: { baseWalletId: { in: walletIds } }, data: { baseWalletId: null } })).count;
        }
        if (pairQuote > 0) {
            done['pair.quote(unlinked)'] =
                (await t.pair.updateMany({ where: { quoteWalletId: { in: walletIds } }, data: { quoteWalletId: null } })).count;
        }

        for (const [table] of DELETE_TABLES) {
            if (counts[table] === 0) continue;
            done[table] = (await t[table].deleteMany({ where: inScope })).count;
        }
        done['wallet'] = (await t.wallet.deleteMany({ where: scope })).count;
        return done;
    }, {
        /**
         * Prisma's interactive transaction defaults to FIVE SECONDS, and the
         * first real attempt spent 6,246 ms before being killed on the
         * seventh statement. Nine statements against a remote database is
         * nine round trips, and `block` alone was a hundred rows.
         *
         * Two minutes. This is a one-off maintenance operation on a few
         * hundred rows, run deliberately, and the alternative to one long
         * transaction is several short ones — which is the alternative to
         * atomicity. A purge that half-succeeds leaves wallets deleted with
         * their transactions still pointing at them, or the reverse, and
         * nothing to tell you which.
         *
         * maxWait is how long to wait for a pooled connection before
         * starting, which is unrelated and short.
         */
        timeout: 120_000,
        maxWait: 10_000,
    });
    } catch (err) {
        /**
         * The first run surfaced this as an UNHANDLED REJECTION — a wall of
         * Prisma internals with no statement of what it meant. What it meant
         * was: the transaction rolled back and NOTHING was deleted, which is
         * the one thing a reader needs to know and the only thing the output
         * did not say.
         */
        console.log();
        console.log('  ✗ THE TRANSACTION FAILED AND ROLLED BACK.');
        console.log('    Nothing was deleted. Every row is still there.');
        console.log();
        console.log(`    ${(err as Error).message.split('\n').slice(0, 6).join('\n    ')}`);
        console.log();
        console.log('    The archive from this run is still valid; re-running is safe.');
        console.log(RULE);
        await prisma.$disconnect();
        nodeProcess.exit(1);
        return;
    }

    for (const [k, v] of Object.entries(result)) {
        console.log(`    ${String(v).padStart(7)}  ${k}`);
    }
    console.log();
    console.log('  ✓ done. Users will be re-provisioned on their next wallet creation.');
    console.log(RULE);
    await prisma.$disconnect();
}

void main();
