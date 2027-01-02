import 'dotenv/config';

/* eslint-disable no-console */
// src/scripts/repair-balance-cache.ts
//
//   npx ts-node src/scripts/repair-balance-cache.ts              # report only
//   npx ts-node src/scripts/repair-balance-cache.ts --fix        # write
//   npx ts-node src/scripts/repair-balance-cache.ts --user <id>  # one customer
//
// ── WHAT THIS REPAIRS ───────────────────────────────────────────────
//
// Two tables hold a balance, and only one of them is the truth:
//
//   VirtualAccount.balance / .available   the ledger. Every movement writes
//                                         here, and this is what decides
//                                         whether a payout may happen.
//   Wallet.accountBalance / .availableBalance
//                                         a CACHE of the above, and the only
//                                         thing GET /user/balance reads — so
//                                         the only thing a customer sees.
//
// Until 2027-01-02 the payout path updated the ledger and never the cache.
// A settled payout left the displayed balance showing the pre-payout figure
// until someone happened to open that wallet's detail route, which is the
// one place that resynced. There is no periodic reconcile, so rows that were
// wrong stayed wrong.
//
// The code fix stops new drift. It cannot fix rows that already drifted,
// because the cache has no record of what it missed. This does, by copying
// the ledger over the cache — which is always safe in that direction, and
// never safe in the other.
//
// ── WHAT IT WILL NOT DO ─────────────────────────────────────────────
//
// It never touches VirtualAccount. If the ledger itself is wrong, this will
// faithfully copy the wrong number onto the screen, so a discrepancy it
// reports is a question to answer, not a number to clear. Dry run by default
// for that reason: read the report before passing --fix.
//
// Accounts with no Wallet row are admin and treasury accounts. They have no
// customer looking at them and no cache to repair, so they are skipped.

import prisma from '../config/prisma.client';
import { DecimalUtil } from '../services/decimal.util';

const args = process.argv.slice(2);
const FIX = args.includes('--fix');
const userIx = args.indexOf('--user');
const USER = userIx >= 0 ? args[userIx + 1] : null;

interface WalletRow {
    id: string;
    userId: string | null;
    accountBalance: { toString(): string };
    availableBalance: { toString(): string };
    currency: { ISO: string } | null;
}

interface AccountRow {
    id: string;
    balance: { toString(): string };
    available: { toString(): string };
}

async function main() {
    const wallets: WalletRow[] = await prisma.wallet.findMany({
        where: USER ? { userId: USER } : {},
        select: {
            id: true,
            userId: true,
            accountBalance: true,
            availableBalance: true,
            currency: { select: { ISO: true } },
        },
    });

    if (wallets.length === 0) {
        console.log('\nNo wallets matched.\n');
        return;
    }

    const accounts: AccountRow[] = await prisma.virtualAccount.findMany({
        where: { id: { in: wallets.map((w: WalletRow) => w.id) } },
        select: { id: true, balance: true, available: true },
    });
    const ledgerBy = new Map<string, AccountRow>(
        accounts.map((a: AccountRow) => [a.id, a] as const),
    );

    let drifted = 0;
    let repaired = 0;
    let orphaned = 0;

    console.log(`\n═══ Balance cache vs ledger ${FIX ? '(WRITING)' : '(dry run)'} ═══\n`);

    for (const w of wallets) {
        const led = ledgerBy.get(w.id);
        if (!led) {
            orphaned++;
            continue;
        }

        const iso = w.currency?.ISO ?? 'USDC';
        const wantHeld = DecimalUtil.roundForStorage(led.balance.toString(), iso).toString();
        const wantAvail = DecimalUtil.roundForStorage(led.available.toString(), iso).toString();

        // Compare as numbers: the column is Decimal(20,8) and renders with
        // trailing zeros, so "4.60000000" and "4.6" are the same balance and
        // must not be reported as drift.
        const sameHeld = Number(w.accountBalance.toString()) === Number(wantHeld);
        const sameAvail = Number(w.availableBalance.toString()) === Number(wantAvail);
        if (sameHeld && sameAvail) continue;

        drifted++;
        console.log(`   wallet ${w.id}  ${iso}`);
        if (!sameHeld) {
            console.log(`     held       cache ${w.accountBalance.toString()}  ->  ledger ${wantHeld}`);
        }
        if (!sameAvail) {
            console.log(`     available  cache ${w.availableBalance.toString()}  ->  ledger ${wantAvail}`);
        }

        if (FIX) {
            await prisma.wallet.update({
                where: { id: w.id },
                data: {
                    accountBalance: wantHeld,
                    availableBalance: wantAvail,
                    updatedAt: new Date(),
                },
            });
            repaired++;
        }
        console.log('');
    }

    console.log('─'.repeat(64));
    console.log(`   ${wallets.length} wallets checked`);
    console.log(`   ${drifted} drifted from the ledger`);
    if (orphaned) console.log(`   ${orphaned} had no ledger account (admin or treasury — skipped)`);
    if (FIX) {
        console.log(`   ${repaired} repaired`);
    } else if (drifted) {
        console.log('\n   Dry run. Read the rows above, then re-run with --fix.');
        console.log('   A difference here means the SCREEN was wrong, not the ledger —');
        console.log('   spending was always checked against the ledger.');
    }
    console.log('');
}

main()
    .catch((e) => {
        console.error(e);
        process.exitCode = 1;
    })
    .finally(() => prisma.$disconnect());
