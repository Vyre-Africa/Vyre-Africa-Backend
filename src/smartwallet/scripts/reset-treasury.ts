import 'dotenv/config';
/* eslint-disable no-console */
/**
 * Delete one user's wallets and everything hanging off them, so creation can
 * be run again from nothing.
 *
 *   npx ts-node src/smartwallet/scripts/reset-treasury.ts                       # report
 *   npx ts-node src/smartwallet/scripts/reset-treasury.ts --execute --dump
 *   npx ts-node src/smartwallet/scripts/reset-treasury.ts --user <id> --execute --dump
 *   npx ts-node src/smartwallet/scripts/reset-treasury.ts --execute --dump --cancel-subscriptions
 *
 * Defaults to the treasury (config.Admin_Id). Written for the partial state
 * left by debugging wallet creation: some wallets made, some failed, some
 * subscriptions adopted — nothing wrong with the data, just not a clean
 * place to start from.
 *
 * ── What it does NOT do ──────────────────────────────────────────────
 * It does not touch the Smart Wallet itself. The Tatum client, its shares in
 * KMS and the namespace addresses all survive, so the addresses after a
 * reset are the SAME addresses. That is deliberate: re-provisioning would
 * mint a new client and strand the old one, and Tatum's custodian surface
 * has no delete.
 *
 * Which is also why --cancel-subscriptions is optional and off by default.
 * The subscriptions point at addresses that are still correct, and the next
 * creation run adopts them. Cancel them only to prove the subscribe path
 * from scratch — and know that each cancelled one is 50 credits a day you
 * stop paying, so the orphans from an earlier purge are worth clearing.
 */
import { nodeProcess, envAny } from '../core/env';
import { writeFileSync } from 'fs';
import axios from 'axios';

declare const console: { log(...a: unknown[]): void };

const argv = nodeProcess.argv.slice(2);
const KNOWN = ['execute', 'dump', 'user', 'cancel-subscriptions', 'include-fiat'];
const badFlags = argv.filter((a, i) =>
    a.startsWith('--') && !KNOWN.includes(a.slice(2)) && !argv[i - 1]?.startsWith('--'));
if (badFlags.length) {
    console.log(`\n  ✗ Unknown flag: ${badFlags.join(' ')}`);
    console.log(`    Known: ${KNOWN.map((k) => `--${k}`).join(' ')}\n`);
    nodeProcess.exit(1);
}
const has = (f: string) => argv.includes(`--${f}`);
const val = (f: string) => { const i = argv.indexOf(`--${f}`); return i >= 0 ? argv[i + 1] : undefined; };
const EXECUTE = has('execute');
const DUMP = has('dump');
const CANCEL_SUBS = has('cancel-subscriptions');
/**
 * Fiat wallets are excluded by default.
 *
 * The first run of this script put the treasury's NGN wallet in scope —
 * depositAddress null, accountBalance 35425.95 — alongside the EVM wallets
 * it was written to clear. It predates all of this and has nothing to do
 * with wallet creation; its virtual account was already taken by the
 * earlier purge, leaving the Wallet row as the last record of that balance.
 *
 * The same guard on the virtual-account purge caught the same money. Twice
 * is a pattern: fiat does not get swept up in a crypto reset.
 */
const INCLUDE_FIAT = has('include-fiat');
const RULE = '─'.repeat(72);

async function main() {
    type Delegate = {
        count(a?: unknown): Promise<number>;
        findMany(a?: unknown): Promise<unknown[]>;
        deleteMany(a?: unknown): Promise<{ count: number }>;
        updateMany(a?: unknown): Promise<{ count: number }>;
    };
    type Db = Record<string, Delegate> & {
        $transaction<T>(fn: (tx: unknown) => Promise<T>, o?: { timeout?: number; maxWait?: number }): Promise<T>;
        $disconnect(): Promise<void>;
    };
    const prisma = (await import('../../config/prisma.client')).default as never as Db;
    const config = (await import('../../config/env.config')).default as { Admin_Id?: string };
    const userId = val('user') ?? config.Admin_Id;

    console.log(RULE);
    console.log(`RESET WALLETS — ${EXECUTE ? '🔴 EXECUTE' : 'REPORT ONLY'}`);
    console.log(RULE);

    if (!userId) {
        console.log('\n  ✗ No user. Pass --user <id>, or set Admin_Id.\n');
        await prisma.$disconnect();
        nodeProcess.exit(1);
        return;
    }

    const allWallets = await prisma.wallet.findMany({
        where: { userId },
        select: {
            id: true, currencyId: true, depositAddress: true, derivationKey: true,
            subscriptionId: true, accountBalance: true, availableBalance: true,
            currency: { select: { ISO: true, type: true, chain: true } },
        },
    }) as Array<Record<string, any>>;

    // No chain means fiat, whatever `type` says — and `type` can be absent.
    const isFiat = (w: any) =>
        w.currency?.type === 'FIAT' || !w.currency?.chain;

    const skippedFiat = INCLUDE_FIAT ? [] : allWallets.filter(isFiat);
    const wallets = allWallets.filter((w) => !skippedFiat.includes(w));

    console.log(`\n  user   ${userId}${userId === config.Admin_Id ? '  (treasury)' : ''}`);
    console.log(`  wallets ${allWallets.length} total · ${wallets.length} in scope · ${skippedFiat.length} fiat skipped`);

    if (skippedFiat.length) {
        console.log('\n  FIAT, excluded (--include-fiat to override):');
        for (const w of skippedFiat) {
            console.log(`    ${String(w.currency?.ISO ?? '?').padEnd(5)} account=${w.accountBalance} available=${w.availableBalance}  ${w.id}`);
        }
    }

    if (wallets.length === 0) {
        console.log('\n  Nothing to do — already clean.\n');
        await prisma.$disconnect();
        return;
    }

    const num = (v: any) => Number(v ?? 0);
    const funded = wallets.filter((w) => num(w.accountBalance) !== 0 || num(w.availableBalance) !== 0);
    if (funded.length) {
        console.log(`\n  ⚠ ${funded.length} wallet(s) hold a NON-ZERO ledger balance:`);
        for (const w of funded) {
            console.log(`    ${w.depositAddress}  account=${w.accountBalance} available=${w.availableBalance}`);
        }
    }

    const ids = wallets.map((w) => w.id);
    const byWallet = { in: ids };
    // Wallet.id is set to VirtualAccount.id at creation. No foreign key says
    // so, which is why the earlier purge left the accounts standing.
    const accountIds = ids;

    const subs = [...new Set(wallets.map((w) => w.subscriptionId).filter(Boolean))] as string[];
    const addresses = [...new Set(wallets.map((w) => w.depositAddress).filter(Boolean))] as string[];
    console.log(`\n  distinct addresses:    ${addresses.length}`);
    console.log(`  distinct subscriptions: ${subs.length}`);
    for (const a of addresses) console.log(`    ${a}`);

    // ── What points at these ─────────────────────────────────────────
    const blockRows = await prisma.block.findMany({
        where: { OR: [{ walletId: byWallet }, { virtualAccountId: { in: accountIds } }] },
        select: { id: true },
    }) as Array<{ id: string }>;
    const blockIds = blockRows.map((b) => b.id);

    const txRows = await prisma.virtualTransaction.findMany({
        where: { OR: [{ fromAccountId: { in: accountIds } }, { toAccountId: { in: accountIds } }] },
        select: { id: true },
    }) as Array<{ id: string }>;
    const txIds = txRows.map((t) => t.id);

    const awaitingRows = await prisma.awaiting.findMany({
        where: { walletId: byWallet }, select: { id: true },
    }) as Array<{ id: string }>;
    const awaitingIds = awaitingRows.map((a) => a.id);

    const counts = {
        postDetails: await prisma.postDetails.count({
            where: {
                OR: [
                    { walletId: byWallet },
                    ...(awaitingIds.length ? [{ awaitingId: { in: awaitingIds } }] : []),
                ],
            },
        }),
        awaiting: awaitingIds.length,
        liveActivity: txIds.length
            ? await prisma.liveActivity.count({ where: { virtualTransactionId: { in: txIds } } })
            : 0,
        ledgerEntry: await prisma.ledgerEntry.count({
            where: {
                OR: [
                    { debitAccountId: { in: accountIds } },
                    { creditAccountId: { in: accountIds } },
                    ...(txIds.length ? [{ transactionId: { in: txIds } }] : []),
                ],
            },
        }),
        block: blockIds.length,
        virtualTransaction: txIds.length,
        sweepLog: await prisma.sweepLog.count({ where: { walletId: byWallet } }),
        bankDetails: await prisma.bankDetails.count({ where: { walletId: byWallet } }),
        gasPumpAddress: await prisma.gasPumpAddress.count({ where: { walletId: byWallet } }),
        transaction: await prisma.transaction.count({ where: { walletId: byWallet } }),
        virtualAccountAddress: await prisma.virtualAccountAddress.count({
            where: { virtualAccountId: { in: accountIds } },
        }),
        wallet: wallets.length,
        virtualAccount: await prisma.virtualAccount.count({ where: { id: { in: accountIds } } }),
    };

    /**
     * Pairs point at the TREASURY's wallets — that is what makes them the
     * exchange's liquidity side. baseWalletId and quoteWalletId are nullable,
     * so they are UNLINKED rather than deleted: a Pair is configuration, not
     * a consequence of these wallets, and deleting one would take the
     * trading pair with it.
     */
    const pairsToUnlink = await prisma.pair.count({
        where: { OR: [{ baseWalletId: byWallet }, { quoteWalletId: byWallet }] },
    });

    const ordersToUnlink = blockIds.length
        ? await prisma.order.count({ where: { blockId: { in: blockIds } } })
        : 0;

    console.log('\n  Rows that would be deleted:');
    for (const [k, v] of Object.entries(counts)) console.log(`    ${String(v).padStart(6)}  ${k}`);
    if (pairsToUnlink) {
        console.log(`\n  ${pairsToUnlink} Pair row(s) point at these wallets and will be UNLINKED,`);
        console.log('  not deleted — a Pair is exchange configuration, and deleting one');
        console.log('  would take the trading pair with it. Re-point them after the new');
        console.log('  wallets exist, or the pair has no liquidity side.');
    }
    if (ordersToUnlink) {
        console.log(`\n  ${ordersToUnlink} order(s) point at those blocks and will be unlinked.`);
    }
    if (counts.bankDetails) {
        console.log(`\n  ⚠ ${counts.bankDetails} bankDetails row(s) will be DELETED, not unlinked:`);
        console.log('    walletId is required there, so Prisma does not expose it for');
        console.log('    nulling. These are virtual bank accounts for funding.');
    }

    if (DUMP) {
        const stamp = new Date().toISOString().replace(/[:.]/g, '-');
        const file = `treasury-reset-${stamp}.json`;
        writeFileSync(file, JSON.stringify({
            takenAt: new Date().toISOString(), userId, counts,
            wallets, addresses, subscriptions: subs,
            blockIds, txIds, awaitingIds,
        }, null, 2));
        console.log(`\n  Archive written: ${file}`);
    }

    if (!EXECUTE) {
        console.log('\n  Nothing was deleted.');
        console.log('  Next:  --execute --dump\n');
        await prisma.$disconnect();
        return;
    }
    if (!DUMP) {
        console.log('\n  ✗ --execute requires --dump in the same run.\n');
        await prisma.$disconnect();
        nodeProcess.exit(1);
        return;
    }

    console.log('\n  Deleting…');
    const done: Record<string, number> = {};
    try {
        await prisma.$transaction(async (txc) => {
            const tx = txc as Record<string, Delegate>;

            // Children first. postDetails → Awaiting, Order → Block,
            // LedgerEntry/Block → VirtualTransaction.
            if (counts.postDetails) {
                done.postDetails = (await tx.postDetails.deleteMany({
                    where: {
                        OR: [
                            { walletId: byWallet },
                            ...(awaitingIds.length ? [{ awaitingId: { in: awaitingIds } }] : []),
                        ],
                    },
                })).count;
            }
            if (counts.awaiting) {
                done.awaiting = (await tx.awaiting.deleteMany({ where: { id: { in: awaitingIds } } })).count;
            }
            if (counts.liveActivity) {
                done.liveActivity = (await tx.liveActivity.deleteMany({
                    where: { virtualTransactionId: { in: txIds } },
                })).count;
            }
            if (counts.ledgerEntry) {
                done.ledgerEntry = (await tx.ledgerEntry.deleteMany({
                    where: {
                        OR: [
                            { debitAccountId: { in: accountIds } },
                            { creditAccountId: { in: accountIds } },
                            ...(txIds.length ? [{ transactionId: { in: txIds } }] : []),
                        ],
                    },
                })).count;
            }
            if (ordersToUnlink) {
                done.ordersUnlinked = (await tx.order.updateMany({
                    where: { blockId: { in: blockIds } }, data: { blockId: null },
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
            if (counts.sweepLog) {
                done.sweepLog = (await tx.sweepLog.deleteMany({ where: { walletId: byWallet } })).count;
            }
            if (counts.bankDetails) {
                done.bankDetails = (await tx.bankDetails.deleteMany({ where: { walletId: byWallet } })).count;
            }
            if (counts.gasPumpAddress) {
                done.gasPumpAddress = (await tx.gasPumpAddress.deleteMany({ where: { walletId: byWallet } })).count;
            }
            if (counts.transaction) {
                done.transaction = (await tx.transaction.deleteMany({ where: { walletId: byWallet } })).count;
            }
            if (pairsToUnlink) {
                done.pairsBaseUnlinked = (await tx.pair.updateMany({
                    where: { baseWalletId: byWallet }, data: { baseWalletId: null },
                })).count;
                done.pairsQuoteUnlinked = (await tx.pair.updateMany({
                    where: { quoteWalletId: byWallet }, data: { quoteWalletId: null },
                })).count;
            }
            if (counts.virtualAccountAddress) {
                done.virtualAccountAddress = (await tx.virtualAccountAddress.deleteMany({
                    where: { virtualAccountId: { in: accountIds } },
                })).count;
            }
            done.wallet = (await tx.wallet.deleteMany({ where: { id: byWallet } })).count;
            if (counts.virtualAccount) {
                done.virtualAccount = (await tx.virtualAccount.deleteMany({
                    where: { id: { in: accountIds } },
                })).count;
            }
        }, { timeout: 120_000, maxWait: 10_000 });
    } catch (err) {
        console.log('\n  ✗ THE TRANSACTION ROLLED BACK. NOTHING WAS DELETED.');
        console.log(`    ${(err as Error)?.message?.split('\n').slice(0, 6).join('\n    ')}`);
        await prisma.$disconnect();
        nodeProcess.exit(1);
        return;
    }

    console.log('\n  ✓ Done:');
    for (const [k, v] of Object.entries(done)) console.log(`    ${String(v).padStart(6)}  ${k}`);

    // ── Tatum subscriptions ──────────────────────────────────────────
    if (CANCEL_SUBS && subs.length) {
        const key = envAny('TATUM_LIVE_KEY', 'TATUM_API_KEY');
        if (!key) {
            console.log('\n  ⚠ No Tatum key, so subscriptions were left in place.');
        } else {
            const api = axios.create({
                baseURL: 'https://api.tatum.io/v4',
                headers: { 'x-api-key': key },
            });
            console.log(`\n  Cancelling ${subs.length} subscription(s):`);
            for (const id of subs) {
                try {
                    await api.delete(`/subscription/${id}`);
                    console.log(`    ✓ ${id}`);
                } catch (err: any) {
                    console.log(`    ✗ ${id} — ${err?.response?.status} ${JSON.stringify(err?.response?.data ?? '').slice(0, 160)}`);
                }
            }
        }
    } else if (subs.length) {
        console.log(`\n  ${subs.length} Tatum subscription(s) left in place, pointing at:`);
        for (const a of addresses) console.log(`    ${a}`);
        console.log('    Those addresses do not change — the Smart Wallet is untouched —');
        console.log('    so the next creation run adopts them. --cancel-subscriptions to');
        console.log('    clear them and prove the subscribe path from scratch.');
    }

    console.log('');
    await prisma.$disconnect();
}

void main().catch((err) => {
    console.log('\n  ✗ Failed before completing. NOTHING WAS DELETED.');
    const lines = String((err as Error)?.message ?? err).split('\n').map((l) => l.trim()).filter(Boolean);
    console.log(`    ${lines[0]}`);
    if (lines.length > 1) console.log(`    ${lines[lines.length - 1]}`);
    console.log('');
    nodeProcess.exit(1);
});
