// src/cards/webhook/replay.ts
//
// Re-applies card webhooks that did not land the first time.
//
// ── Why this has to exist ────────────────────────────────────────────
//
// The handler answers 200 even when applying an event fails. That is a
// deliberate choice and it creates an obligation: the event id is already
// claimed, so a provider retry would be deduplicated and could not reprocess
// it. Asking the provider to retry would therefore LOSE the event rather than
// save it — and handing retry control to the provider turns one unparseable
// payload into a storm against an endpoint that writes to the database.
//
// So replay is ours. This is the other half of that decision, and without it
// the handler's design is simply a slow leak.
//
// ── The two kinds of row it picks up ─────────────────────────────────
//
//   FAILED    verified, parsed, and applying it threw. A database blip, a
//             constraint, a bug since fixed. Almost always worth retrying.
//
//   IGNORED with error 'no_card'
//             the event arrived for a card we had no row for. Expected and
//             recoverable: an event can overtake our own create response, or
//             arrive for a reference whose pending row was removed. The card
//             may well exist by now, which is exactly what makes replaying
//             this worthwhile rather than housekeeping.
//
// REJECTED rows are never replayed. Their signature did not verify, so the
// payload is untrusted — replaying one would be applying an unverified event
// on a schedule.

import clog from '../core/log';
import prisma from '../../config/prisma.client';
import type { ProviderName } from '../core/types';
import { processStoredWebhook } from './process';

export interface ReplayOptions {
    /** How many rows to work through in one pass. */
    limit?: number;

    /**
     * Give up on a row after this many attempts.
     *
     * A permanently failing event would otherwise be retried on every run
     * forever, filling the logs and hiding the rows that are genuinely
     * transient. Past the ceiling it stays FAILED with its attempt count
     * visible, which is a queryable "needs a human" state.
     */
    maxAttempts?: number;

    /**
     * Ignore rows older than this many hours.
     *
     * Not housekeeping — correctness. Applying a week-old funding event to a
     * card whose balance has since been corrected by a dozen later events
     * would be a regression, not a repair. The post-event balance that most
     * events carry makes this mostly safe, but "mostly" is not a reason to
     * replay arbitrarily far back without somebody deciding to.
     */
    maxAgeHours?: number;

    /**
     * How long a row may sit at RECEIVED before this sweep takes it over.
     *
     * The live handler hands off to a queue after responding, so a RECEIVED
     * row is normally in flight and must not be raced. Ten minutes is far
     * longer than a healthy handoff and far shorter than anyone would
     * tolerate a wrong balance.
     */
    stalledAfterMinutes?: number;
}

export interface ReplayOutcome {
    examined: number;
    applied: number;
    stillNoCard: number;
    failed: number;
    exhausted: number;
}

/**
 * One pass. Safe to run on a schedule and safe to run twice.
 *
 * Idempotency comes from the same two mechanisms the live path uses: the
 * compound unique on CardTransaction, and a provider-supplied post-event
 * balance that CORRECTS rather than adjusts. The one case that would double
 * count — an arithmetic adjustment applied twice — is why `applyEvent` only
 * adjusts when no balance was supplied, and why the attempt ceiling exists.
 */
export async function replayStuckWebhooks(opts: ReplayOptions = {}): Promise<ReplayOutcome> {
    const limit = opts.limit ?? 50;
    const maxAttempts = opts.maxAttempts ?? 5;
    const maxAgeHours = opts.maxAgeHours ?? 72;

    const since = new Date(Date.now() - maxAgeHours * 3600_000);

    /**
     * ── RECEIVED is in this list, and it is the important one ────────
     *
     * The handler answers 200 and then hands the row to a queue. If that
     * handoff never happens — Redis down, the worker not deployed, the
     * process killed between the response and the enqueue — the row sits at
     * RECEIVED forever with nothing watching it.
     *
     * That is the risk early-response buys, and this is what pays for it.
     * Only rows older than `stalledAfterMinutes` are picked up, so a delivery
     * currently in flight through the queue is not raced.
     */
    const stalled = new Date(Date.now() - (opts.stalledAfterMinutes ?? 10) * 60_000);

    const rows = (await prisma.cardWebhookEvent.findMany({
        where: {
            receivedAt: { gte: since },
            attempts: { lt: maxAttempts },
            OR: [
                { status: 'FAILED' },
                { status: 'IGNORED', error: 'no_card' },
                { status: 'RECEIVED', receivedAt: { lt: stalled } },
            ],
        },
        // Oldest first. Events must be applied in the order they happened —
        // a freeze followed by an unfreeze replayed backwards leaves a card
        // frozen that should be active.
        orderBy: { receivedAt: 'asc' },
        take: limit,
    })) as Array<{
        id: string;
        provider: ProviderName;
        eventId: string;
        eventType: string | null;
        payload: unknown;
        status: string;
        attempts: number;
    }>;

    const outcome: ReplayOutcome = {
        examined: rows.length,
        applied: 0,
        stillNoCard: 0,
        failed: 0,
        exhausted: 0,
    };

    if (!rows.length) return outcome;

    clog.info('Replaying stuck card webhooks', { count: rows.length, maxAttempts, maxAgeHours });

    for (const row of rows) {
        /**
         * One processor, three callers.
         *
         * This used to carry its own copy of parse-apply-mark, which meant
         * two implementations of "apply an event" — the live path's and this
         * one's — drifting apart at whatever rate bugs were fixed in only one
         * of them. `processStoredWebhook` is now the single implementation,
         * shared with the handler's handoff and the queue worker, and it
         * checks the row's status itself so a replay racing a queue job
         * cannot double-apply.
         */
        const result = await processStoredWebhook(row.id);

        switch (result) {
            case 'applied':
                outcome.applied++;
                clog.info('Replayed a card webhook successfully', {
                    provider: row.provider,
                    eventId: row.eventId,
                    attempts: row.attempts + 1,
                });
                break;

            case 'no_card':
                outcome.stillNoCard++;
                if (row.attempts + 1 >= maxAttempts) outcome.exhausted++;
                break;

            case 'failed':
                outcome.failed++;
                if (row.attempts + 1 >= maxAttempts) {
                    outcome.exhausted++;
                    clog.error('Card webhook has exhausted its replay attempts — needs a human', {
                        provider: row.provider,
                        eventId: row.eventId,
                        eventType: row.eventType,
                        attempts: row.attempts + 1,
                    });
                }
                break;

            // 'ignored' and 'skipped' are settled outcomes. A row the
            // processor skipped was already PROCESSED or REJECTED, which
            // means a queue job beat us to it — exactly what should happen.
            default:
                break;
        }
    }

    clog.info('Card webhook replay finished', outcome as unknown as Record<string, unknown>);
    return outcome;
}



/**
 * Rows that need a person, for an alert or a dashboard.
 *
 * Worth a separate function because the interesting number is not "how many
 * failed" but "how many have stopped being retried" — the first is noise
 * during a database blip, the second is a card whose balance or status is
 * wrong and will stay wrong.
 */
export async function exhaustedWebhooks(maxAttempts = 5): Promise<
    Array<{ provider: string; eventId: string; eventType: string | null; error: string | null }>
> {
    const rows = (await prisma.cardWebhookEvent.findMany({
        where: { status: 'FAILED', attempts: { gte: maxAttempts } },
        orderBy: { receivedAt: 'desc' },
        take: 100,
        select: { provider: true, eventId: true, eventType: true, error: true },
    })) as Array<{
        provider: string;
        eventId: string;
        eventType: string | null;
        error: string | null;
    }>;

    return rows;
}

/* ═══════════════════════════════════════════════════════════════════════
   Scheduling
   ═══════════════════════════════════════════════════════════════════════

   Every few minutes is plenty — this is a safety net, not a path anything
   waits on. With BullMQ, which this codebase already runs:

       cardWebhookQueue.add(
           'replay',
           {},
           { repeat: { every: 5 * 60_000 }, removeOnComplete: true },
       );

   and in the worker:

       import { replayStuckWebhooks } from './cards/webhook/replay';
       await replayStuckWebhooks({ limit: 50 });

   By hand:

       npx ts-node src/cards/scripts/replay-webhooks.ts

   ── What to alert on ─────────────────────────────────────────────────

   `exhaustedWebhooks()` being non-empty, not `failed` being non-zero. A
   failure during a database restart is noise; a row that has stopped being
   retried is a card whose balance or status is wrong and will stay wrong
   until somebody looks.
   ══════════════════════════════════════════════════════════════════════ */