// src/cards/providers/payshiga/events.ts
//
// Payshiga's eleven webhook events into our nine.
//
// This is the last place the string "virtualcard.transaction.declined.
// terminated" is allowed to exist. The worker downstream switches on
// `card.terminated`, and replacing Payshiga leaves that switch untouched.

import logger from '../../../config/logger';
import type { CardEventStatus, CardEventType, NormalizedCardEvent } from '../../core/events';
import { money } from '../../core/types';

/**
 * ── The webhook carries no currency ───────────────────────────────────
 *
 * Every documented payload has `amount: 5000` and no currency beside it.
 * The transactions API returns one ("NGN"); the webhooks do not.
 *
 * So the currency is assumed here, and that assumption is wrong the moment
 * Payshiga issues a card denominated in anything else — which is not
 * hypothetical, since `virtualcard.transaction.crossborder` exists precisely
 * because these cards transact in other currencies.
 *
 * The right fix is to carry the currency on OUR card row and have the
 * handler stamp it when it resolves providerCardId, rather than trusting
 * this constant. Until that is wired, this is the fallback and it is a
 * fallback, not a fact.
 */
const ASSUMED_CURRENCY = 'NGN';

interface PayshigaEventBody {
    event?: string;
    data?: Record<string, any>;
}

/** Payshiga event name → ours, with the status the pair implies. */
const MAP: Record<string, { type: CardEventType; status: CardEventStatus }> = {
    'virtualcard.created.success': { type: 'card.issued', status: 'SUCCESS' },

    // The .failed variants collapse into the same type with a FAILED status.
    // A failed top-up and a successful one are the same fact about the same
    // attempt, and splitting them doubles every switch downstream for nothing.
    'virtualcard.topup.success': { type: 'card.funded', status: 'SUCCESS' },
    'virtualcard.topup.failed': { type: 'card.funded', status: 'FAILED' },
    'virtualcard.withdrawal.success': { type: 'card.withdrawn', status: 'SUCCESS' },
    'virtualcard.withdrawal.failed': { type: 'card.withdrawn', status: 'FAILED' },

    'virtualcard.transaction.debit': { type: 'card.charged', status: 'SUCCESS' },
    'virtualcard.transaction.declined': { type: 'card.declined', status: 'DECLINED' },
    'virtualcard.transaction.reversed': { type: 'card.refunded', status: 'REVERSED' },
    'virtualcard.transaction.authorization.failed': { type: 'card.auth_failed', status: 'FAILED' },
    'virtualcard.transaction.crossborder': { type: 'card.charged_crossborder', status: 'SUCCESS' },

    // Not a decline that happens to be final — a different event with a
    // different consequence. The card is gone, and the balance it held at
    // that moment is reported once, here, and never again.
    'virtualcard.transaction.declined.terminated': { type: 'card.terminated', status: 'FAILED' },
};

const num = (v: unknown): string | null =>
    typeof v === 'number' && Number.isFinite(v) ? String(v) : typeof v === 'string' && v ? v : null;

export function parsePayshigaWebhook(body: unknown): NormalizedCardEvent | null {
    const b = body as PayshigaEventBody;
    const name = b?.event;
    const data = b?.data;

    if (!name || !data?.cardId) return null;

    const mapped = MAP[name];
    if (!mapped) {
        // Not an error. An event we do not act on is still stored raw by the
        // handler, so one that turns out to matter later is recoverable —
        // the same discipline as the Didit webhook, which logs and keeps
        // everything it does not process.
        logger.warn('Payshiga webhook event not handled', { event: name, cardId: data.cardId });
        return null;
    }

    const amount = num(data.amount);
    const charged = num(data.chargedAmount);
    const beforeTermination = num(data.balanceBeforeTermination);

    return {
        type: mapped.type,
        status: mapped.status,
        providerCardId: String(data.cardId),

        // Payshiga's own message id ("msg_01j…"). Unique per delivery, which
        // is what makes it a usable idempotency key — and the reason not to
        // fall back to anything time-derived: a key built from Date.now()
        // makes every retry look new and defeats deduplication entirely,
        // which is a bug this codebase has already fixed once, in the Didit
        // handler. Where there is no message id, the reference and card id
        // together are at least deterministic.
        eventId: String(data.id ?? `${name}_${data.cardId}_${data.reference ?? 'noref'}`),

        ...(amount ? { amount: money(amount, ASSUMED_CURRENCY) } : {}),
        ...(charged ? { chargedAmount: money(charged, ASSUMED_CURRENCY) } : {}),
        ...(beforeTermination
            ? { balanceBeforeTermination: money(beforeTermination, ASSUMED_CURRENCY) }
            : {}),

        reference: data.reference ? String(data.reference) : undefined,
        description: data.narrative ?? undefined,
        reason: data.reason ?? null,

        // Payshiga sends no timestamp on these. Receipt time is therefore the
        // best available, and it is not the same thing as when the charge
        // happened — a delivery retried an hour later lands an hour late.
        // Worth remembering before using this to order a statement.
        occurredAt: new Date(),

        raw: body,
    };
}

/**
 * Payshiga publishes no webhook signing scheme.
 *
 * Returns `valid: false` with reason 'unsigned' rather than waving deliveries
 * through. The adapter declares `hasSignedWebhooks: false` alongside it, and
 * the handler decides what an unsigned provider is allowed to do — which is
 * a decision that belongs in the open, not buried in an adapter quietly
 * claiming a request was verified when nothing was.
 *
 * These events move money. `topup.success` credits a card; anyone who learns
 * the URL can post one. Until Payshiga confirms a signature scheme, treat
 * every delivery as a HINT: resolve the card, then re-read it from the API,
 * and never write a balance straight from a request body.
 */
export function verifyPayshigaWebhook(): { valid: boolean; reason?: string } {
    return { valid: false, reason: 'unsigned' };
}