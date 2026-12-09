// src/cards/core/events.ts
//
// One event vocabulary, whatever the provider called it.
//
// Adapters translate at their own edge. Nothing downstream of
// `parseWebhook` should ever see the string
// "virtualcard.transaction.declined.terminated" — the worker switches on
// `card.terminated`, and swapping providers leaves that switch untouched.

import type { Money } from './types';

/**
 * ── Chosen by what the system must DO, not by what providers emit ─────
 *
 * Payshiga has eleven card events; this has nine. The difference is the
 * `.failed` variants, which collapse into their successful counterpart with
 * a status rather than becoming events of their own — a failed top-up and a
 * successful one are the same fact about the same attempt, and splitting
 * them doubles every switch for no gain.
 *
 * `card.charged` and `card.declined` stay separate, though, because they
 * lead somewhere genuinely different: one moves money, the other warns, and
 * on Payshiga enough declines in a row destroy the card.
 */
export type CardEventType =
    /** Provider confirmed the card is live. May follow a synchronous issue. */
    | 'card.issued'
    /** Funds added. `status` says whether it worked. */
    | 'card.funded'
    /** Funds pulled off. */
    | 'card.withdrawn'
    /** A merchant charged the card successfully. */
    | 'card.charged'
    /** A charge was refused. Carries `reason`, and counts toward termination. */
    | 'card.declined'
    /** A merchant reversed a charge. Money comes back. */
    | 'card.refunded'
    /** 3DS or similar failed before the charge. No money moved. */
    | 'card.auth_failed'
    /** A charge in another currency, with a conversion fee on top. */
    | 'card.charged_crossborder'
    /**
     * Someone froze the card — including on the provider's own dashboard.
     *
     * These two exist because a provider can change a card's state without
     * us asking. Kora reports operator actions taken in its merchant console
     * through the same webhook stream as API-driven ones, so without these
     * events a card suspended by a human on their side stays ACTIVE in our
     * rows and the user is told they can spend from a card that will decline.
     */
    | 'card.frozen'
    | 'card.unfrozen'

    /**
     * The validity period ran out. Final, and not the same as terminated.
     *
     * The remaining balance returns to the issuing float, so this is a money
     * movement as well as a status change.
     */
    | 'card.expired'

    /**
     * A disputed transaction was charged back.
     *
     * Rare, slow — up to 120 days after the transaction — and it moves money
     * in the opposite direction to everything else. Separate from a refund
     * because a refund is the merchant agreeing and a chargeback is the
     * merchant being overruled, and the two need different handling and
     * different words to the customer.
     */
    | 'card.chargeback'

    /**
     * The card is dead. Irreversible.
     *
     * Payshiga reaches this on its own after repeated declines, which is
     * worth stating because it is not a state anybody asked for — the user
     * finds out by the card no longer working, unless we tell them.
     */
    | 'card.terminated';

export type CardEventStatus = 'SUCCESS' | 'FAILED' | 'DECLINED' | 'REVERSED';

export interface NormalizedCardEvent {
    type: CardEventType;
    status: CardEventStatus;

    /** The provider's card id. Resolve to our row before acting. */
    providerCardId: string;

    /**
     * Stable, unique per delivery. The idempotency key.
     *
     * Payshiga's `data.id` ("msg_01j…") is its message id, which is the right
     * thing to key on. Where a provider has none, the adapter must build one
     * deterministically — never from Date.now(), which makes every retry
     * look new and defeats deduplication entirely. That exact bug was found
     * and fixed in the Didit webhook handler.
     */
    eventId: string;

    amount?: Money;
    /** Set on cross-border: what the user actually paid, fee included. */
    chargedAmount?: Money;
    /** The provider's reference for the underlying transaction. */
    reference?: string;
    description?: string;
    /** Decline or termination reason, where given. Can reach the user. */
    reason?: string | null;

    /**
     * Balance at the moment a card was destroyed.
     *
     * Payshiga sends `balanceBeforeTermination` on an auto-termination, and
     * it matters: that money existed on a card that no longer does, so
     * somebody has to account for it. Without this field the amount is
     * knowable only from a raw payload nobody reads.
     */
    balanceBeforeTermination?: Money;

    occurredAt: Date;

    /**
     * The untouched provider payload.
     *
     * Stored, never branched on. It is what makes an unhandled event
     * recoverable after the fact — the Didit handler stores every delivery
     * for exactly this reason, including the ones it does not act on.
     */
    raw: unknown;
}

/** Events that change a card's balance, and so must be ledgered exactly once. */
export const BALANCE_CHANGING: CardEventType[] = [
    'card.funded',
    'card.withdrawn',
    'card.charged',
    'card.refunded',
    'card.charged_crossborder',
    'card.chargeback',
    // Both return the remaining balance to the issuing float. The card's own
    // balance goes to zero and the money reappears upstream, which is a
    // movement that has to be ledgered rather than a row quietly changing
    // state.
    'card.expired',
    'card.terminated',
];

/** Events after which the card can never be used again. */
export const TERMINAL: CardEventType[] = ['card.terminated', 'card.expired'];

export const isBalanceChanging = (e: NormalizedCardEvent): boolean =>
    e.status === 'SUCCESS' && BALANCE_CHANGING.includes(e.type);