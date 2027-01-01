import 'dotenv/config';

/* eslint-disable no-console */
// src/payouts/scripts/kora-evidence.ts
//
// The transaction evidence Kora asks for before production access.
//
//   npx ts-node src/payouts/scripts/kora-evidence.ts
//   npx ts-node src/payouts/scripts/kora-evidence.ts --all      # include failures
//   npx ts-node src/payouts/scripts/kora-evidence.ts --csv      # paste-ready
//
// ── WHAT THIS IS FOR ────────────────────────────────────────────────
//
// Kora's technical review asks for "transaction IDs for all the flows you're
// integrating". That is one reference per corridor per rail, and the answer
// lives across three tables that have to agree:
//
//   · TransferRequest  — our record, and the `reference` we sent
//   · PayoutQuote      — the only place the DESTINATION currency is stored
//                        (TransferRequest.currencyId is USD, the source)
//   · KoraWebhookEvent — whether their callback came back and matched
//
// The third one is the point. A reference that reached Kora proves the POST
// worked. A reference that also has a PROCESSED webhook row proves the loop
// closed, which is the thing a technical review is actually checking. Sending
// them a reference whose webhook never matched invites exactly the question
// you do not want asked.
//
// It also prints the corridors that are ENABLED in routing but have no
// settled payout — the gap between what our config offers and what we can
// show evidence for. Those are the sends still to run, and they are the
// reason to read this before replying rather than after.
//
// ── WHAT IT NEVER PRINTS ────────────────────────────────────────────
//
// No account number, no mobile number, no recipient name. Kora holds the
// recipient side already; the review wants references. A terminal scrollback
// of account numbers outlives the question it answered — the same rule
// payout-state.ts follows, and for the same reason.
//
// Writes nothing. Moves nothing. Reads three tables.

import prisma from '../../config/prisma.client';
import { PAYOUT_CONFIG } from '../config/payouts.config';

/* ═══════════════════════════════════════════════════════════════════════
   The three projected shapes, stated rather than inferred
   ═══════════════════════════════════════════════════════════════════════

   Each `select` below is explicit, so the row shape is knowable without the
   generated Prisma client — which is the point. In a sandbox where
   `prisma generate` cannot reach binaries.prisma.sh, inference from the
   client yields `{}` and every callback parameter lands as an implicit any.
   Annotating against these interfaces means the file typechecks identically
   with the client generated and without it, and a drift between a `select`
   and its use shows up as an error rather than as `undefined` at 2am.

   Decimal is widened to a printable here on purpose: these rows are only
   ever formatted, never compared or summed, so the script has no business
   holding a Decimal type it would need the client to name. */

interface Printable {
    toString(): string;
}

interface TransferRow {
    id: string;
    reference: string | null;
    status: string;
    amount: Printable;
    type: string;
    fxQuoteReference: string | null;
    createdAt: Date;
    completedAt: Date | null;
    failedAt: Date | null;
    errorMessage: string | null;
}

interface QuoteRow {
    transferRequestId: string | null;
    destinationCurrency: string;
    destinationKind: string;
    recipientAmount: Printable;
    sendAmountUsd: Printable;
    customerRate: Printable;
}

interface HookRow {
    reference: string | null;
    status: string;
    eventType: string | null;
    receivedAt: Date;
}

const args = process.argv.slice(2);
const INCLUDE_ALL = args.includes('--all');
const AS_CSV = args.includes('--csv');

/** `NGN/bank`, the key both the config and the quote can be reduced to. */
function corridorKey(currency: string, kind: string): string {
    return `${currency}/${kind}`;
}

function iso(d?: Date | null): string {
    return d ? d.toISOString().replace('T', ' ').slice(0, 19) : '—';
}

/**
 * Corridors this build would route to Kora, read from the config rather than
 * listed here, so the gap report cannot drift from what the app offers.
 *
 * `route` names the provider per rail, so a currency enabled with
 * `{ bank: 'kora' }` contributes exactly one corridor, not two.
 */
function enabledKoraCorridors(): string[] {
    const out: string[] = [];
    for (const [currency, cfg] of Object.entries(PAYOUT_CONFIG)) {
        if (!cfg?.enabled) continue;
        const route = (cfg.route ?? {}) as Record<string, string | undefined>;
        for (const [kind, provider] of Object.entries(route)) {
            if (provider === 'kora') out.push(corridorKey(currency, kind));
        }
    }
    return out.sort();
}

async function main() {
    /* ── 1. Every Kora payout we have a record of ─────────────────── */

    const transfers: TransferRow[] = await prisma.transferRequest.findMany({
        where: { payoutProvider: 'KORA' },
        orderBy: { createdAt: 'asc' },
        select: {
            id: true,
            reference: true,
            status: true,
            amount: true,
            type: true,
            fxQuoteReference: true,
            createdAt: true,
            completedAt: true,
            failedAt: true,
            errorMessage: true,
        },
    });

    if (transfers.length === 0) {
        console.log('\nNo Kora payouts on record at all.\n');
        console.log('Either this is the wrong database, or no payout has been');
        console.log('confirmed on this environment yet.\n');
        return;
    }

    /* ── 2. The destination, which only the quote knows ──────────── */

    const quotes: QuoteRow[] = await prisma.payoutQuote.findMany({
        where: { transferRequestId: { in: transfers.map((t: TransferRow) => t.id) } },
        select: {
            transferRequestId: true,
            destinationCurrency: true,
            destinationKind: true,
            recipientAmount: true,
            sendAmountUsd: true,
            customerRate: true,
        },
    });
    const quoteBy = new Map<string, QuoteRow>(
        quotes.map((q: QuoteRow) => [q.transferRequestId!, q] as const),
    );

    /* ── 3. Did their callback come back, and did it match ───────── */

    const refs = transfers
        .map((t: TransferRow) => t.reference)
        .filter((r): r is string => !!r);
    const hooks: HookRow[] = refs.length
        ? await prisma.koraWebhookEvent.findMany({
              where: { reference: { in: refs } },
              orderBy: { receivedAt: 'asc' },
              select: { reference: true, status: true, eventType: true, receivedAt: true },
          })
        : [];
    const hookBy = new Map<string, HookRow>();
    for (const h of hooks) if (h.reference) hookBy.set(h.reference, h);

    /* ── 4. Group by corridor ─────────────────────────────────────── */

    type Row = {
        corridor: string;
        reference: string;
        status: string;
        sendUsd: string;
        recipient: string;
        webhook: string;
        created: string;
        settled: string;
        error: string;
    };

    const rows: Row[] = [];
    for (const t of transfers) {
        if (!INCLUDE_ALL && t.status !== 'COMPLETED') continue;
        const q = quoteBy.get(t.id);
        const corridor = q
            ? corridorKey(q.destinationCurrency, q.destinationKind)
            : `?/${t.type}`;
        const h = t.reference ? hookBy.get(t.reference) : undefined;
        rows.push({
            corridor,
            reference: t.reference ?? '(never sent)',
            status: t.status,
            sendUsd: q ? q.sendAmountUsd.toString() : t.amount.toString(),
            recipient: q ? `${q.recipientAmount.toString()} ${q.destinationCurrency}` : '—',
            webhook: h ? `${h.status}${h.eventType ? ` (${h.eventType})` : ''}` : 'none',
            created: iso(t.createdAt),
            settled: iso(t.completedAt ?? t.failedAt),
            error: t.errorMessage ?? '',
        });
    }

    if (AS_CSV) {
        console.log('corridor,reference,status,send_usd,recipient_amount,webhook,created_utc,settled_utc');
        for (const r of rows) {
            console.log(
                [r.corridor, r.reference, r.status, r.sendUsd, r.recipient, r.webhook, r.created, r.settled]
                    .map((v) => (String(v).includes(',') ? `"${v}"` : v))
                    .join(','),
            );
        }
        return;
    }

    const byCorridor = new Map<string, Row[]>();
    for (const r of rows) {
        const list = byCorridor.get(r.corridor) ?? [];
        list.push(r);
        byCorridor.set(r.corridor, list);
    }

    console.log(`\n═══ Kora payouts ${INCLUDE_ALL ? '(all states)' : '(settled only)'} ═══\n`);

    for (const [corridor, list] of [...byCorridor.entries()].sort()) {
        console.log(`── ${corridor} ${'─'.repeat(Math.max(0, 56 - corridor.length))}`);
        for (const r of list) {
            console.log(`   reference  ${r.reference}`);
            console.log(`   status     ${r.status}   webhook: ${r.webhook}`);
            console.log(`   amount     ${r.sendUsd} USD → ${r.recipient}`);
            console.log(`   created    ${r.created} UTC     settled: ${r.settled} UTC`);
            if (r.error) console.log(`   error      ${r.error}`);
            console.log('');
        }
    }

    /* ── 5. The gap: enabled, but nothing to show for it ──────────── */

    const proven = new Set(
        rows.filter((r) => r.status === 'COMPLETED' && r.webhook !== 'none').map((r) => r.corridor),
    );
    const sentOnly = new Set(rows.filter((r) => r.status === 'COMPLETED').map((r) => r.corridor));
    const enabled = enabledKoraCorridors();

    console.log('═══ Coverage against the corridors this build routes to Kora ═══\n');
    for (const c of enabled) {
        const mark = proven.has(c) ? '✓' : sentOnly.has(c) ? '~' : '✗';
        const note = proven.has(c)
            ? 'settled, webhook matched'
            : sentOnly.has(c)
              ? 'settled, but NO matching webhook — do not submit this one yet'
              : 'no settled payout — nothing to submit';
        console.log(`   ${mark}  ${c.padEnd(14)} ${note}`);
    }

    const missing = enabled.filter((c) => !proven.has(c));
    if (missing.length) {
        console.log(`\n   ${missing.length} of ${enabled.length} corridors have no submittable transaction.`);
        console.log('   Each needs one successful send before the review can be answered.');
    } else {
        console.log('\n   Every routed corridor has a settled payout with a matched webhook.');
    }

    /* ── 6. Cards, which are a separate Kora product ──────────────── */

    const cards = await prisma.card.count({ where: { provider: 'KORA' as never } });
    if (cards > 0) {
        const cardTx = await prisma.cardTransaction.count();
        console.log(`\n═══ Cards ═══\n`);
        console.log(`   ${cards} Kora card(s), ${cardTx} card transaction(s) recorded.`);
        console.log('   Card issuing is a separate Kora entitlement from payouts —');
        console.log('   confirm with them whether this review covers it too.');
    }

    console.log('');
}

main()
    .catch((e) => {
        console.error(e);
        process.exitCode = 1;
    })
    .finally(() => prisma.$disconnect());
