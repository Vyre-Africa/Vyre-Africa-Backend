import 'dotenv/config';

/* eslint-disable no-console */
// src/payouts/scripts/payout-state.ts
//
// Why is a payout still pending?
//
//   npx ts-node src/payouts/scripts/payout-state.ts            # the last one
//   npx ts-node src/payouts/scripts/payout-state.ts <reference>
//   npx ts-node src/payouts/scripts/payout-state.ts --last 5
//
// ── WHAT THIS IS FOR ────────────────────────────────────────────────
//
// A payout that sits at PROCESSING has exactly three possible stories, and
// guessing between them cost about five hours in December:
//
//   1. We never told Kora. The disburse call failed or never ran, so there
//      is nothing to come back. errorMessage usually says so.
//   2. We told Kora and it accepted. Kora has it; the webhook has not
//      arrived or has not matched. Kora retries a non-200 for 72 hours.
//   3. The webhook ARRIVED and did not match or did not process. The row is
//      in KoraWebhookEvent with a status and an error.
//
// Each leaves a different trace, and this prints all three at once so the
// answer is read rather than inferred. It writes nothing and moves nothing.
//
// The recipient's account number is NEVER printed. Whether a payout settled
// has nothing to do with whose account it was, and a terminal scrollback
// full of account numbers outlives the question it answered.

import prisma from '../../config/prisma.client';

const args = process.argv.slice(2);
const flag = (name: string) => {
    const i = args.indexOf(name);
    return i === -1 ? null : args[i + 1];
};
const reference = args.find((a) => !a.startsWith('--') && args[args.indexOf(a) - 1] !== '--last');
const count = Number(flag('--last') ?? (reference ? 1 : 1));

function age(from?: Date | null) {
    if (!from) return '—';
    const ms = Date.now() - from.getTime();
    const m = Math.floor(ms / 60000);
    if (m < 60) return `${m}m ago`;
    const h = Math.floor(m / 60);
    return h < 48 ? `${h}h ${m % 60}m ago` : `${Math.floor(h / 24)}d ago`;
}

async function main() {
    const requests = await prisma.transferRequest.findMany({
        where: reference ? { OR: [{ reference }, { idempotencyKey: reference }] } : {},
        orderBy: { createdAt: 'desc' },
        take: Math.max(1, count),
        // `currency` is a RELATION, not a column — the scalar is currencyId.
        // Without this include it is simply absent, which is what broke the
        // first version of this script on the VM.
        include: { currency: { select: { ISO: true, name: true } } },
    });

    if (!requests.length) {
        console.log(reference ? `No transfer request for ${reference}` : 'No transfer requests at all.');
        return;
    }

    for (const r of requests) {
        console.log('\n' + '═'.repeat(70));
        const iso = r.currency?.ISO ?? r.currencyId;
        console.log(`${r.status}   ${iso}  ${r.amount}   ${age(r.createdAt)}`);
        console.log('═'.repeat(70));
        console.log(`  id              ${r.id}`);
        console.log(`  idempotencyKey  ${r.idempotencyKey}`);
        console.log(`  reference       ${r.reference ?? '—'}`);
        console.log(`  provider        ${r.payoutProvider ?? '—'}`);
        console.log(`  type            ${r.type}   mobileMoney=${r.mobileMoney}  bank=${r.bank}`);
        console.log(`  created         ${r.createdAt?.toISOString()}`);
        console.log(`  completed       ${r.completedAt?.toISOString() ?? '—'}`);
        console.log(`  failed          ${r.failedAt?.toISOString() ?? '—'}`);
        console.log(`  fxRate          ${r.fxRate ?? '—'}  quote=${r.fxQuoteReference ?? '—'}`);
        console.log(`  fee quoted      ${r.estimatedFeeUsd ?? '—'} USD`);
        console.log(`  fee settled     ${r.actualFeeAmount ?? '—'} ${r.actualFeeCurrency ?? ''}` +
                    `  (${r.actualFeeUsd ?? '—'} USD)`);
        if (r.errorMessage) console.log(`\n  errorMessage    ${r.errorMessage}`);

        // Both keys are tried: the payout is sent under our idempotencyKey,
        // and Kora may answer against either that or its own reference.
        const keys = [r.idempotencyKey, r.reference].filter(Boolean) as string[];
        const events = await prisma.koraWebhookEvent.findMany({
            where: { reference: { in: keys } },
            orderBy: { receivedAt: 'asc' },
        });

        console.log(`\n  ── webhooks for ${keys.join(' / ')} ──`);
        if (!events.length) {
            console.log('  NONE RECEIVED.');
            console.log('  Kora has either not finished, or never accepted it. An accepted');
            console.log('  payout that then fails still sends a webhook, and Kora retries a');
            console.log('  non-200 for 72 hours — so no row at all points upstream, not at us.');
        }
        for (const e of events) {
            console.log(`  ${e.receivedAt?.toISOString()}  ${e.eventType}  status=${e.status}` +
                        `  attempts=${e.attempts}  processed=${e.processedAt?.toISOString() ?? 'NO'}`);
            if (e.error) console.log(`      error: ${e.error}`);
            // The payload holds the account number; only the outcome fields
            // are pulled out of it.
            const d = (e.payload as any)?.data ?? {};
            console.log(`      data: status=${d.status ?? '—'} amount=${d.amount ?? '—'}` +
                        ` fee=${d.fee ?? '—'} currency=${d.currency ?? '—'}`);
        }

        console.log('\n  ── what this means ──');
        if (r.status !== 'PENDING' && r.status !== 'PROCESSING') {
            console.log(`  Settled as ${r.status}. Nothing is outstanding.`);
        } else if (!events.length && r.errorMessage) {
            console.log('  (1) We never got a usable answer from Kora. errorMessage above is');
            console.log('      the reason; the hold should have been released with it.');
        } else if (!events.length) {
            console.log('  (2) Kora has it and has not called back. For mobile money check');
            console.log('      the corridor is entitled — a NOT_ENABLED corridor can accept a');
            console.log('      disburse and never settle. Compare against the Kora dashboard');
            console.log('      before assuming the webhook is lost.');
        } else if (events.some((e: { processedAt: Date | null }) => !e.processedAt)) {
            console.log('  (3) A webhook arrived and was NOT processed. The error above is');
            console.log('      ours, not Kora\'s — the worker is where to look, and Kora is');
            console.log('      still retrying.');
        } else {
            console.log('  A webhook arrived and processed, but the row is still open.');
            console.log('  The settle job ran and did not reach a terminal state — read the');
            console.log('  worker log around the processed time above.');
        }
    }

    console.log();
}

void main()
    .catch((e) => {
        console.error(e);
        process.exitCode = 1;
    })
    .finally(() => prisma.$disconnect());
