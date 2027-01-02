import 'dotenv/config';

/* eslint-disable no-console */
// src/payouts/scripts/payout-watch.ts
//
//   npx ts-node src/payouts/scripts/payout-watch.ts --wallet <walletId>
//   npx ts-node src/payouts/scripts/payout-watch.ts --reference <ref>
//   npx ts-node src/payouts/scripts/payout-watch.ts --wallet <id> --every 1
//
// ── WHAT THIS IS FOR ────────────────────────────────────────────────
//
// Watching a payout go through and CHECKING it went through correctly are
// different things. The app can only tell you a number changed; it cannot
// tell you it changed by the right amount, in the right direction, in the
// right table, at the right moment. On 2027-01-01 a payout settled, the
// ledger was correct, the cache was stale, the screen showed the old figure
// and three separate hypotheses fitted the evidence before the real cause
// turned up. This exists so that does not happen twice.
//
// Start it BEFORE confirming the payout. It snapshots the wallet, then polls
// and asserts an invariant set at each stage, printing PASS or FAIL per
// check rather than a wall of numbers to interpret by eye.
//
// ── THE INVARIANTS ──────────────────────────────────────────────────
//
// A payout moves money in two steps and the two look completely different
// in the ledger. Conflating them is how the original bug hid.
//
//   At the HOLD (status PROCESSING)
//     frozen    rose by totalDebitUsd
//     available fell by totalDebitUsd
//     balance   UNCHANGED - nothing has left yet
//     block     active, amount = totalDebitUsd, both links populated
//     cache     matches the ledger
//
//   At SETTLEMENT (status COMPLETED)
//     frozen    back to its starting value
//     available still down by totalDebitUsd
//     balance   NOW down by totalDebitUsd  <- the step that was broken
//     block     inactive, amount 0
//     ledger    one LedgerEntry debiting this wallet for totalDebitUsd
//     cache     matches the ledger
//
// The cache check is the one that caught nothing for a month, because
// walletService.getAccount() silently repairs it on the wallet detail route.
// Do not open that screen while this is running or the check is worthless.
//
// ── SAFETY ──────────────────────────────────────────────────────────
//
// Reads only. Writes nothing, to any table. Safe to leave running, and safe
// to Ctrl-C at any point.

import prisma from '../../config/prisma.client';

const args = process.argv.slice(2);
function flag(name: string): string | null {
    const i = args.indexOf(`--${name}`);
    return i === -1 ? null : (args[i + 1] ?? null);
}
const WALLET = flag('wallet');
const REFERENCE = flag('reference');
const EVERY = Number(flag('every') ?? '2') * 1000;

let passed = 0;
let failed = 0;

function check(label: string, ok: boolean, detail?: string) {
    if (ok) passed++;
    else failed++;
    console.log(`     ${ok ? '✓' : '✗'} ${label}${detail ? `   ${detail}` : ''}`);
}

/** Decimal columns render with trailing zeros; compare as numbers. */
function eq(a: unknown, b: unknown, tolerance = 0): boolean {
    return Math.abs(Number(a) - Number(b)) <= tolerance;
}

function n(v: unknown): string {
    return Number(v).toString();
}

/**
 * Declared rather than inferred. With the Prisma client ungenerated, every
 * query returns `{}`, and `tr` below is assigned from a three-way ternary
 * whose branches feed `trackedId`, which the ternary then reads — so
 * inference goes circular and tsc reports TS7022 on `tr` itself. Naming the
 * shape breaks the cycle and keeps the file honest about what it reads.
 */
interface TransferRow {
    id: string;
    reference: string | null;
    status: string;
    amount: { toString(): string };
}

interface Snapshot {
    balance: string;
    available: string;
    frozen: string;
    cacheHeld: string;
    cacheAvail: string;
}

async function snapshot(walletId: string): Promise<Snapshot | null> {
    const [acc, w] = await Promise.all([
        prisma.virtualAccount.findUnique({ where: { id: walletId } }),
        prisma.wallet.findUnique({ where: { id: walletId } }),
    ]);
    if (!acc || !w) return null;
    return {
        balance: acc.balance.toString(),
        available: acc.available.toString(),
        frozen: acc.frozen.toString(),
        cacheHeld: w.accountBalance.toString(),
        cacheAvail: w.availableBalance.toString(),
    };
}

async function resolveWalletId(): Promise<string | null> {
    if (WALLET) return WALLET;
    if (!REFERENCE) return null;
    const tr = await prisma.transferRequest.findFirst({
        where: { reference: REFERENCE },
        select: { userId: true, currencyId: true },
    });
    if (!tr) return null;
    const w = await prisma.wallet.findFirst({
        where: { userId: tr.userId, currencyId: tr.currencyId },
        select: { id: true },
    });
    return w?.id ?? null;
}

async function main() {
    if (!WALLET && !REFERENCE) {
        console.log('\nGive it --wallet <walletId> (start this BEFORE confirming) or');
        console.log('--reference <ref> to examine a payout that already ran.\n');
        return;
    }

    const walletId = await resolveWalletId();
    if (!walletId) {
        console.log('\nCould not resolve a wallet from that input.\n');
        return;
    }

    const base = await snapshot(walletId);
    if (!base) {
        console.log(`\nNo wallet or ledger account with id ${walletId}.\n`);
        return;
    }

    const wallet = await prisma.wallet.findUnique({
        where: { id: walletId },
        select: { userId: true, currencyId: true, currency: { select: { ISO: true, chain: true } } },
    });

    console.log(`\n═══ Watching ${wallet?.currency?.ISO ?? '?'}`
        + `${wallet?.currency?.chain ? ` on ${wallet.currency.chain}` : ''} ═══\n`);
    console.log(`   wallet     ${walletId}`);
    console.log(`   baseline   balance ${n(base.balance)}   available ${n(base.available)}   frozen ${n(base.frozen)}`);
    console.log(`   cache      held ${n(base.cacheHeld)}   available ${n(base.cacheAvail)}`);
    check('cache agrees with the ledger at baseline',
        eq(base.balance, base.cacheHeld) && eq(base.available, base.cacheAvail));

    if (!eq(base.frozen, 0)) {
        console.log(`\n   ⚠ frozen is already ${n(base.frozen)} before this test starts.`);
        console.log('     An earlier hold never released. The settle checks below');
        console.log('     allow for it, but that is worth a look on its own.\n');
    }

    // Everything already on this wallet, so a payout started after this
    // moment is recognisable as the one under test.
    const known = new Set(
        (
            await prisma.transferRequest.findMany({
                where: { userId: wallet!.userId, currencyId: wallet!.currencyId },
                select: { id: true },
            })
        ).map((t: { id: string }) => t.id),
    );

    console.log(REFERENCE
        ? `\n   Examining ${REFERENCE}\n`
        : '\n   Waiting for a payout on this wallet. Confirm it in the app now.\n');

    let seenHold = false;
    let seenSettle = false;
    let trackedId: string | null = null;
    let totalDebit = '0';

    for (;;) {
        const tr: TransferRow | null = trackedId
            ? await prisma.transferRequest.findUnique({ where: { id: trackedId } })
            : REFERENCE
              ? await prisma.transferRequest.findFirst({ where: { reference: REFERENCE } })
              : await prisma.transferRequest.findFirst({
                    where: {
                        userId: wallet!.userId,
                        currencyId: wallet!.currencyId,
                        id: { notIn: [...known] },
                    },
                    orderBy: { createdAt: 'desc' },
                });

        if (!tr) {
            await new Promise((r) => setTimeout(r, EVERY));
            continue;
        }

        if (!trackedId) {
            trackedId = tr.id;
            const q = await prisma.payoutQuote.findFirst({
                where: { transferRequestId: tr.id },
                select: { totalDebitUsd: true, recipientAmount: true, destinationCurrency: true },
            });
            totalDebit = q?.totalDebitUsd?.toString() ?? tr.amount.toString();
            console.log(`   ▸ ${tr.reference}`);
            console.log(`     total debit ${n(totalDebit)} USD`
                + (q ? `  ->  ${n(q.recipientAmount)} ${q.destinationCurrency}` : ''));
            console.log('');
        }

        const now = await snapshot(walletId);
        if (!now) break;

        const block = await prisma.block.findFirst({
            where: { walletId, description: { contains: tr.reference ?? '' } },
            orderBy: { createdAt: 'desc' },
        });
        const vtxn = await prisma.virtualTransaction.findFirst({
            where: { reference: tr.reference ?? '' },
        });

        /* ── The hold ─────────────────────────────────────────────── */
        if (!seenHold && tr.status === 'PROCESSING') {
            seenHold = true;
            console.log(`   ── HOLD (${tr.status}) ───────────────────────────────`);
            check('frozen rose by the total debit',
                eq(now.frozen, Number(base.frozen) + Number(totalDebit)),
                `${n(base.frozen)} -> ${n(now.frozen)}`);
            check('available fell by the total debit',
                eq(now.available, Number(base.available) - Number(totalDebit)),
                `${n(base.available)} -> ${n(now.available)}`);
            check('balance unchanged — nothing has left yet',
                eq(now.balance, base.balance),
                `${n(now.balance)}`);
            check('block exists and is active', !!block && block.active);
            if (block) {
                check('block amount equals the total debit',
                    eq(block.amount, totalDebit), `${n(block.amount)}`);
                check('block links to its account', !!block.virtualAccountId,
                    block.virtualAccountId ?? 'NULL');
                check('block links to its movement', !!block.virtualTransactionId,
                    block.virtualTransactionId ?? 'NULL');
            }
            check('movement is pending', vtxn?.status === 'PENDING', vtxn?.status ?? 'missing');
            check('cache followed the ledger',
                eq(now.balance, now.cacheHeld) && eq(now.available, now.cacheAvail),
                `held ${n(now.cacheHeld)}  available ${n(now.cacheAvail)}`);
            console.log('');
        }

        /* ── Settlement ───────────────────────────────────────────── */
        if (!seenSettle && (tr.status === 'COMPLETED' || tr.status === 'FAILED')) {
            seenSettle = true;
            const won = tr.status === 'COMPLETED';
            console.log(`   ── ${won ? 'SETTLED' : 'FAILED'} (${tr.status}) ──────────────────────────`);

            check('frozen released', eq(now.frozen, base.frozen),
                `${n(now.frozen)}`);

            if (won) {
                check('balance fell by the total debit',
                    eq(now.balance, Number(base.balance) - Number(totalDebit)),
                    `${n(base.balance)} -> ${n(now.balance)}`);
                check('available still down by the total debit',
                    eq(now.available, Number(base.available) - Number(totalDebit)),
                    `${n(now.available)}`);
                check('block closed at zero', !!block && !block.active && eq(block.amount, 0),
                    block ? `active=${block.active} amount=${n(block.amount)}` : 'missing');
                check('movement completed', vtxn?.status === 'COMPLETED', vtxn?.status ?? 'missing');

                const entry = await prisma.ledgerEntry.findFirst({
                    where: { debitAccountId: walletId },
                    orderBy: { createdAt: 'desc' },
                });
                check('a ledger entry debits this wallet',
                    !!entry && eq(entry.amount, totalDebit),
                    entry ? `${n(entry.amount)} ${entry.currency}` : 'none');
            } else {
                check('balance unchanged — the money came back',
                    eq(now.balance, base.balance), `${n(now.balance)}`);
                check('available restored',
                    eq(now.available, base.available), `${n(now.available)}`);
                check('block deactivated', !!block && !block.active);
                check('movement failed', vtxn?.status === 'FAILED', vtxn?.status ?? 'missing');
            }

            check('cache followed the ledger',
                eq(now.balance, now.cacheHeld) && eq(now.available, now.cacheAvail),
                `held ${n(now.cacheHeld)}  available ${n(now.cacheAvail)}`);

            const hook = await prisma.koraWebhookEvent.findFirst({
                where: { reference: tr.reference ?? '' },
                orderBy: { receivedAt: 'desc' },
            });
            check('the provider callback arrived and processed',
                hook?.status === 'PROCESSED',
                hook ? `${hook.eventType} ${hook.status}` : 'no webhook row');

            console.log('');
            break;
        }

        await new Promise((r) => setTimeout(r, EVERY));
    }

    console.log('─'.repeat(64));
    console.log(`   ${passed} passed, ${failed} failed`);
    if (failed === 0 && seenHold && seenSettle) {
        console.log('\n   Hold and settlement both correct, and the cache tracked both.');
        console.log('   Do not trust this if the wallet detail screen was opened while');
        console.log('   it ran — getAccount() repairs the cache as a side effect.');
    } else if (failed > 0) {
        console.log('\n   Check the logs for [BALANCE CACHE — STALE] and');
        console.log('   [PAYOUT LEDGER — MANUAL ACTION NEEDED] on both Cloud Run and the VM.');
    }
    console.log('');
}

main()
    .catch((e) => {
        console.error(e);
        process.exitCode = 1;
    })
    .finally(() => prisma.$disconnect());
