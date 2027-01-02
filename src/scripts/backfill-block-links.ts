import 'dotenv/config';

/* eslint-disable no-console */
// src/scripts/backfill-block-links.ts
//
//   npx ts-node src/scripts/backfill-block-links.ts         # report only
//   npx ts-node src/scripts/backfill-block-links.ts --fix   # write
//
// ── WHAT THIS REPAIRS ───────────────────────────────────────────────
//
// Block carries two optional relations and, until 2027-01-02, all four
// block.create() call sites wrote neither:
//
//   Block.virtualAccountId     which account the hold is against
//   Block.virtualTransactionId which movement the hold belongs to
//
// So every hold ever taken was an island. You could get from a
// VirtualTransaction to its block (VirtualTransaction.blockId was set, on
// two of the four paths) but never the other way, and never from an account
// to its holds. Diagnosing a stuck payout meant reading descriptions.
//
// The code now writes both. This reconstructs them for rows already on disk.
//
// ── HOW EACH LINK IS RECOVERED ──────────────────────────────────────
//
// virtualAccountId is not a guess. VirtualAccount.id IS Wallet.id in this
// schema — initiateGlobalPayoutBlock looks the account up by `wallet.id` —
// so a block's walletId already names its account. This copies it across and
// verifies the account exists before writing.
//
// virtualTransactionId is recovered two ways, in order of trust:
//
//   1. The reverse link. VirtualTransaction.blockId = this block. Exact and
//      authoritative, because something deliberately wrote it.
//   2. The reference in the description. Holds are described as
//      "Global payout pending - <reference>", so the reference can be read
//      back out and matched. Only accepted when exactly ONE transaction
//      matches AND its fromAccountId equals the block's walletId — a
//      reference that matches two movements, or one on another account, is
//      reported and left alone.
//
// Crypto withdrawals need route 2: that path set the link in NEITHER
// direction, so there is nothing authoritative to follow.
//
// Anything neither route resolves is listed, not guessed. A wrong link in a
// money ledger is worse than a missing one, because a missing one is
// obviously missing.
//
// Writes only to Block, and only to the two columns. Never touches amounts,
// balances, `active`, or any transaction.

import prisma from '../config/prisma.client';

const FIX = process.argv.slice(2).includes('--fix');

interface BlockRow {
    id: string;
    walletId: string | null;
    description: string;
    active: boolean;
    createdAt: Date;
    virtualAccountId: string | null;
    virtualTransactionId: string | null;
}

interface TxnRow {
    id: string;
    reference: string | null;
    blockId: string | null;
    fromAccountId: string | null;
}

/** "Global payout pending - vyre-payout-01ABC" -> "vyre-payout-01ABC" */
function referenceFrom(description: string): string | null {
    const ix = description.lastIndexOf(' - ');
    if (ix === -1) return null;
    const ref = description.slice(ix + 3).trim();
    return ref.length > 0 ? ref : null;
}

async function main() {
    const blocks: BlockRow[] = await prisma.block.findMany({
        orderBy: { createdAt: 'asc' },
        select: {
            id: true,
            walletId: true,
            description: true,
            active: true,
            createdAt: true,
            virtualAccountId: true,
            virtualTransactionId: true,
        },
    });

    if (blocks.length === 0) {
        console.log('\nNo blocks on record.\n');
        return;
    }

    // Every transaction that names a block, plus every reference we might
    // need to match on. Two lookups rather than one per block.
    const byBlockId = new Map<string, TxnRow>();
    const byReference = new Map<string, TxnRow[]>();

    const txns: TxnRow[] = await prisma.virtualTransaction.findMany({
        select: { id: true, reference: true, blockId: true, fromAccountId: true },
    });
    for (const t of txns) {
        if (t.blockId) byBlockId.set(t.blockId, t);
        if (t.reference) {
            const list = byReference.get(t.reference) ?? [];
            list.push(t);
            byReference.set(t.reference, list);
        }
    }

    const accountIds = new Set(
        (await prisma.virtualAccount.findMany({ select: { id: true } })).map(
            (a: { id: string }) => a.id,
        ),
    );

    let linkedAccount = 0;
    let linkedByReverse = 0;
    let linkedByReference = 0;
    let alreadyFine = 0;
    const unresolved: BlockRow[] = [];
    const ambiguous: { block: BlockRow; count: number }[] = [];

    console.log(`\n═══ Block links ${FIX ? '(WRITING)' : '(dry run)'} ═══\n`);

    for (const b of blocks) {
        const data: { virtualAccountId?: string; virtualTransactionId?: string } = {};
        const why: string[] = [];

        if (!b.virtualAccountId && b.walletId && accountIds.has(b.walletId)) {
            data.virtualAccountId = b.walletId;
            why.push(`account <- walletId`);
        }

        if (!b.virtualTransactionId) {
            const reverse = byBlockId.get(b.id);
            if (reverse) {
                data.virtualTransactionId = reverse.id;
                why.push(`txn <- reverse link`);
            } else {
                const ref = referenceFrom(b.description);
                const candidates = ref ? (byReference.get(ref) ?? []) : [];
                const onThisAccount = candidates.filter(
                    (t) => t.fromAccountId === b.walletId,
                );
                if (onThisAccount.length === 1) {
                    data.virtualTransactionId = onThisAccount[0].id;
                    why.push(`txn <- reference "${ref}"`);
                } else if (candidates.length > 1) {
                    ambiguous.push({ block: b, count: candidates.length });
                }
            }
        }

        if (Object.keys(data).length === 0) {
            if (b.virtualAccountId && b.virtualTransactionId) alreadyFine++;
            else if (!ambiguous.some((a) => a.block.id === b.id)) unresolved.push(b);
            continue;
        }

        if (data.virtualAccountId) linkedAccount++;
        if (why.some((w) => w.includes('reverse'))) linkedByReverse++;
        if (why.some((w) => w.includes('reference'))) linkedByReference++;

        console.log(`   ${b.id}  ${b.active ? 'active ' : 'closed '} ${b.description}`);
        console.log(`     ${why.join(', ')}`);

        if (FIX) await prisma.block.update({ where: { id: b.id }, data });
        console.log('');
    }

    if (ambiguous.length) {
        console.log('── Ambiguous, left alone ───────────────────────────────\n');
        for (const { block, count } of ambiguous) {
            console.log(`   ${block.id}  ${block.description}`);
            console.log(`     ${count} transactions share that reference — link by hand\n`);
        }
    }

    if (unresolved.length) {
        console.log('── No transaction found ────────────────────────────────\n');
        for (const b of unresolved) {
            console.log(`   ${b.id}  ${b.createdAt.toISOString().slice(0, 19)}  ${b.description}`);
        }
        console.log('');
    }

    console.log('─'.repeat(64));
    console.log(`   ${blocks.length} blocks`);
    console.log(`   ${alreadyFine} already linked both ways`);
    console.log(`   ${linkedAccount} account links recovered`);
    console.log(`   ${linkedByReverse} transaction links from the reverse FK`);
    console.log(`   ${linkedByReference} transaction links from the description reference`);
    if (ambiguous.length) console.log(`   ${ambiguous.length} ambiguous — not written`);
    if (unresolved.length) console.log(`   ${unresolved.length} with no transaction to link`);
    if (!FIX) console.log('\n   Dry run. Read the above, then re-run with --fix.');
    console.log('');
}

main()
    .catch((e) => {
        console.error(e);
        process.exitCode = 1;
    })
    .finally(() => prisma.$disconnect());
