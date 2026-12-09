// src/cards/webhook/process.ts
//
// Applies ONE stored webhook row. The only place that logic lives.
//
// ── Why a stored row and not a payload ───────────────────────────────
//
// Three callers need this — the live handler after it has answered, the
// queue worker, and the replay sweep — and all three start from a
// CardWebhookEvent row rather than from bytes. Taking a row id means:
//
//   the payload has exactly one home, so a queue job is a few dozen bytes
//   rather than a duplicate of the body sitting in Redis
//
//   a job that fires twice is harmless, because the row's own status is
//   checked before anything is applied
//
//   nothing can be processed that was not first stored and verified, which
//   is what keeps "we never act on an unverified delivery" true by
//   construction rather than by each caller remembering
//
// The handler used to carry this inline and the replay sweep carried a second
// copy. Two implementations of "apply an event" is one more than the number
// that can be correct for long.

import clog from '../core/log';
import prisma from '../../config/prisma.client';
import { getProvider, registeredProviders } from '../core/registry';
import type { ProviderName } from '../core/types';
import { cardService } from '../service/card.service';

/**
 * Pulls the post-event balance out of a raw payload, where the provider
 * sends one.
 *
 * A per-provider detail, so it lives in a per-provider lookup rather than on
 * the normalised event: not every provider has it, and an optional field on
 * the canonical type invites being trusted when it happens to be present.
 * Kora's `data.card_balance` is their own answer at that moment, which is
 * what lets an event CORRECT a balance instead of adjusting it.
 */
export const BALANCE_READERS: Partial<Record<ProviderName, (body: unknown) => string | null>> = {
    kora: (body) => {
        const v = (body as { data?: { card_balance?: unknown } } | undefined)?.data?.card_balance;
        if (typeof v === 'number' && Number.isFinite(v)) return String(v);
        if (typeof v === 'string' && v.trim() !== '') return v;
        return null;
    },
};

export type ProcessOutcome = 'applied' | 'ignored' | 'no_card' | 'failed' | 'skipped';

interface StoredRow {
    id: string;
    provider: ProviderName;
    eventId: string;
    eventType: string | null;
    payload: unknown;
    status: string;
    attempts: number;
}

/**
 * Apply a stored delivery.
 *
 * `trusted` says whether the signature verified. False means the body is a
 * HINT about which card to look at and never a source of amounts — the card
 * is re-read from the provider's API instead. Carried as a parameter rather
 * than read from the row because an unsigned provider's row looks identical
 * to a signed one's, and the distinction must not be inferable from data the
 * sender controls.
 */
export async function processStoredWebhook(
    rowId: string,
    opts: { trusted?: boolean } = {},
): Promise<ProcessOutcome> {
    const row = (await prisma.cardWebhookEvent.findUnique({
        where: { id: rowId },
    })) as StoredRow | null;

    if (!row) {
        clog.warn('Card webhook row vanished before processing', { rowId });
        return 'skipped';
    }

    /**
     * Already done, or never allowed.
     *
     * PROCESSED means a duplicate job — the queue can deliver twice, and so
     * can a replay running alongside the live handoff. REJECTED means the
     * signature did not verify, and applying one on a retry would be
     * applying an unverified event on a schedule.
     */
    if (row.status === 'PROCESSED' || row.status === 'REJECTED') {
        return 'skipped';
    }

    const attempts = row.attempts + 1;
    const trusted = opts.trusted !== false;

    try {
        if (!registeredProviders().includes(row.provider)) {
            // A row from a provider since unregistered — Payshiga, for one.
            // Not replayable, and not an error.
            clog.warn('Card webhook for an unregistered provider', {
                provider: row.provider,
                eventId: row.eventId,
            });
            await close(row.id, 'IGNORED', attempts, 'provider_not_registered');
            return 'ignored';
        }

        const provider = getProvider(row.provider);
        const event = provider.parseWebhook(row.payload);

        if (!event) {
            // Not an error. Providers send plenty we do not act on, and the
            // adapter has already logged which one this was. Settled rather
            // than retried: nothing about a stored payload changes.
            await close(row.id, 'IGNORED', attempts, 'not_handled');
            return 'ignored';
        }

        if (!trusted) {
            // Unsigned provider: re-read the card instead of believing the
            // body. Nothing from the payload touches a balance.
            const synced = await cardService.syncByProviderRef(row.provider, event.providerCardId);
            await close(row.id, synced ? 'PROCESSED' : 'IGNORED', attempts, synced ? null : 'no_card');
            return synced ? 'applied' : 'no_card';
        }

        const balanceAfter = BALANCE_READERS[row.provider]?.(row.payload) ?? null;
        const outcome = await cardService.applyEvent(row.provider, event, balanceAfter);

        if (outcome === 'no_card') {
            /**
             * Expected, not broken. An event can arrive for a card issued
             * outside this system, for a reference whose pending row was
             * removed after a definite rejection, or before our own create
             * response has been written — the replay sweep retries it, and
             * the card may exist by then.
             */
            clog.warn('Card webhook matched no card', {
                provider: row.provider,
                providerCardId: event.providerCardId,
                event: event.type,
                attempts,
            });
            await close(row.id, 'IGNORED', attempts, 'no_card');
            return 'no_card';
        }

        await close(row.id, 'PROCESSED', attempts, null);
        return 'applied';
    } catch (e: unknown) {
        const message = (e as Error)?.message ?? 'unknown';

        clog.error('Card webhook application failed — row kept for replay', {
            provider: row.provider,
            eventId: row.eventId,
            eventType: row.eventType,
            attempts,
            error: message,
        });

        await close(row.id, 'FAILED', attempts, message).catch(() => undefined);
        return 'failed';
    }
}

async function close(
    id: string,
    status: 'PROCESSED' | 'IGNORED' | 'FAILED',
    attempts: number,
    error: string | null,
): Promise<void> {
    await prisma.cardWebhookEvent.update({
        where: { id },
        data: { status, attempts, lastAttemptAt: new Date(), processedAt: new Date(), error },
    });
}