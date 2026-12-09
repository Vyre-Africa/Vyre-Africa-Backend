// src/cards/service/transitions.ts
//
// What an event does to a card's status, as a pure function.
//
// Pulled out of the service for one reason: it is the piece most likely to be
// wrong, and the only way to be sure is to test every pair. There are five
// statuses and thirteen event types, which is 65 cases and no database.

import type { CardEventType, NormalizedCardEvent } from '../core/events';
import type { CardStatus, CardTransactionDirection, CardTransactionStatus } from '../core/types';

/**
 * The new status, or null for "leave it alone".
 *
 * Null is the common answer and the right default. Most events — a charge, a
 * decline, a refund — say nothing about whether the card is usable, and a
 * transition function that returns a status for everything ends up writing
 * ACTIVE on every purchase, which quietly un-freezes frozen cards.
 */
export function nextStatus(
    current: CardStatus,
    event: Pick<NormalizedCardEvent, 'type' | 'status'>,
): CardStatus | null {
    /**
     * ── The guard that matters most ───────────────────────────────────
     *
     * TERMINATED and EXPIRED are final. Nothing moves a card out of them,
     * whatever arrives afterwards.
     *
     * This is not theoretical. Kora's documentation contains a transaction
     * example emitting a bare `card.active`, which the adapter maps to
     * `card.unfrozen` — the honest reading, since an activation is what it
     * looks like. Without this line, one such delivery for a terminated card
     * flips it back to ACTIVE, and the app offers a card that will decline at
     * a checkout. Late-arriving deliveries make that a question of ordering
     * rather than of whether it can happen.
     */
    if (current === 'TERMINATED' || current === 'EXPIRED') return null;

    switch (event.type) {
        case 'card.issued':
            if (event.status === 'SUCCESS') {
                // Only a promotion. A card already ACTIVE that receives a
                // duplicate issuance event should not be disturbed, and one
                // that is FROZEN must not be silently unfrozen by it.
                return current === 'PENDING' ? 'ACTIVE' : null;
            }
            /**
             * Issuance failed, for good.
             *
             * TERMINATED rather than a status of its own, and the alternative
             * was considered: delete the row, on the grounds that the card
             * never existed. Two reasons against.
             *
             * A failed issuance may still have cost money — the previous
             * provider charged a KYC fee on a create that produced nothing —
             * so the attempt is worth keeping a record of.
             *
             * And leaving it PENDING, which is the lazy option, is the actual
             * bug: a PENDING row counts against both the per-user limit and
             * the provider's account cap, and shows in the user's list as
             * "being set up" forever. TERMINATED already means exactly what
             * is true here — final, unusable, do not offer an unfreeze — and
             * frees the slot.
             */
            return 'TERMINATED';

        case 'card.frozen':
            return event.status === 'SUCCESS' ? 'FROZEN' : null;

        case 'card.unfrozen':
            if (event.status !== 'SUCCESS') return null;
            /**
             * PENDING is included deliberately.
             *
             * A card the provider says is active IS active, whatever we last
             * recorded — and on Kora an activation event may be the first
             * thing that tells us a pending card provisioned, since the
             * issuance webhook and this one are separate deliveries and
             * either can be lost.
             */
            return current === 'FROZEN' || current === 'PENDING' ? 'ACTIVE' : null;

        case 'card.terminated':
            return event.status === 'SUCCESS' ? 'TERMINATED' : null;

        case 'card.expired':
            return event.status === 'SUCCESS' ? 'EXPIRED' : null;

        /**
         * Money and attempts. None of these change usability.
         *
         * Listed rather than defaulted, so that adding an event type to
         * CardEventType fails to compile here instead of silently falling
         * through to "no status change" — which would be the wrong answer for
         * anything lifecycle-shaped.
         */
        case 'card.funded':
        case 'card.withdrawn':
        case 'card.charged':
        case 'card.charged_crossborder':
        case 'card.declined':
        case 'card.refunded':
        case 'card.auth_failed':
        case 'card.chargeback':
            return null;

        default: {
            // Exhaustiveness. If this line stops compiling, an event type was
            // added above and has no transition decided for it.
            const _never: never = event.type;
            return _never;
        }
    }
}

/* ═══════════════════════════════════════════════════════════════════════
   Ledger shape
   ═══════════════════════════════════════════════════════════════════════ */

/**
 * Events that earn a row in CardTransaction.
 *
 * Wider than `BALANCE_CHANGING`, on purpose. A decline moves no money and
 * still belongs in a history: it is the single most asked-about thing on a
 * card statement ("why didn't it work"), and on some providers a run of them
 * destroys the card — so a user who cannot see them cannot see that coming.
 */
const LEDGERED: CardEventType[] = [
    'card.funded',
    'card.withdrawn',
    'card.charged',
    'card.charged_crossborder',
    'card.refunded',
    'card.chargeback',
    'card.declined',
    'card.auth_failed',
    'card.expired',
    'card.terminated',
];

export const isLedgered = (type: CardEventType): boolean => LEDGERED.includes(type);

/**
 * Which way the money went, from the CARDHOLDER's point of view.
 *
 * Worth saying whose point of view, because a chargeback is ambiguous
 * otherwise: the merchant loses it, so from their side it is a debit. Here
 * the card gets the money back, so it is a credit — and the statement line
 * the user reads has to agree with the balance they can see.
 *
 * Declines and failed authorisations are DEBIT even though nothing moved.
 * They were attempts to take money, and a history that files them as credits
 * reads as nonsense.
 */
export function directionOf(type: CardEventType): CardTransactionDirection {
    switch (type) {
        case 'card.funded':
        case 'card.refunded':
        case 'card.chargeback':
            return 'CREDIT';
        default:
            return 'DEBIT';
    }
}

export function ledgerStatus(status: NormalizedCardEvent['status']): CardTransactionStatus {
    switch (status) {
        case 'SUCCESS':
            return 'SUCCESS';
        case 'DECLINED':
            return 'DECLINED';
        case 'REVERSED':
            return 'REVERSED';
        case 'FAILED':
        default:
            return 'FAILED';
    }
}

/** Both return the card's remaining balance to the issuing float. */
export const isTerminalEvent = (type: CardEventType): boolean =>
    type === 'card.terminated' || type === 'card.expired';