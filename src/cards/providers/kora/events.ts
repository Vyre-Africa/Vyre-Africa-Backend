// src/cards/providers/kora/events.ts
//
// Kora's webhook vocabulary into ours, and the signature check.
//
// This is the last place the string "issuing.card_suspension.success" is
// allowed to exist. Everything downstream switches on `card.frozen`.

import { createHmac, timingSafeEqual } from 'crypto';
import config from '../../../config/env.config';
import clog from '../../core/log';
import type { CardEventStatus, CardEventType, NormalizedCardEvent } from '../../core/events';
import { money } from '../../core/types';

interface KoraEventBody {
    event?: string;
    data?: Record<string, any>;
}

/**
 * ── Why the keys are normalised before lookup ─────────────────────────
 *
 * Kora's own documentation disagrees with itself about event names. The
 * table lists `issuing.card.expired`; the expiry example emits
 * `card.expired`. A transaction example emits `card.active`, which appears
 * in no list at all.
 *
 * So the prefix is stripped before matching and both forms resolve to the
 * same entry. Trusting either spelling alone would drop real events on the
 * floor, and a dropped funding event is a card whose balance is wrong until
 * somebody reconciles it by hand.
 */
const MAP: Record<string, { type: CardEventType; status: CardEventStatus }> = {
    'card_creation.success': { type: 'card.issued', status: 'SUCCESS' },
    'card_creation.failed': { type: 'card.issued', status: 'FAILED' },

    'card_funding.success': { type: 'card.funded', status: 'SUCCESS' },
    'card_funding.failed': { type: 'card.funded', status: 'FAILED' },

    'card_withdrawal.success': { type: 'card.withdrawn', status: 'SUCCESS' },
    'card_withdrawal.failed': { type: 'card.withdrawn', status: 'FAILED' },

    // A settled authorisation is money actually leaving the card. The
    // authorisation itself is a hold; this is the charge.
    'card_authorization.settled': { type: 'card.charged', status: 'SUCCESS' },

    'transaction_refund.success': { type: 'card.refunded', status: 'REVERSED' },
    'transaction_reversal.success': { type: 'card.refunded', status: 'REVERSED' },

    // Separate from a refund on purpose: a refund is the merchant agreeing,
    // a chargeback is the merchant being overruled. Different money, and a
    // different sentence to the customer.
    'chargeback.success': { type: 'card.chargeback', status: 'SUCCESS' },

    // State changes Kora can make WITHOUT us asking — an operator acting in
    // their merchant console emits these through the same stream. Without
    // them our row quietly diverges from the real card.
    'card_suspension.success': { type: 'card.frozen', status: 'SUCCESS' },
    'card_suspension.failed': { type: 'card.frozen', status: 'FAILED' },
    'card_activation.success': { type: 'card.unfrozen', status: 'SUCCESS' },
    'card_activation.failed': { type: 'card.unfrozen', status: 'FAILED' },

    'card_termination.success': { type: 'card.terminated', status: 'SUCCESS' },
    'card_termination.failed': { type: 'card.terminated', status: 'FAILED' },

    'card.expired': { type: 'card.expired', status: 'SUCCESS' },
    // The bare form from the expiry example, once the `issuing.` prefix is
    // stripped, collapses to `expired`.
    expired: { type: 'card.expired', status: 'SUCCESS' },

    // From a transaction example and in no documented list. Read as "this
    // card is active", which is what an activation means.
    active: { type: 'card.unfrozen', status: 'SUCCESS' },
};

const num = (v: unknown): string | null =>
    typeof v === 'number' && Number.isFinite(v) ? String(v) : typeof v === 'string' && v ? v : null;

export function parseKoraWebhook(body: unknown): NormalizedCardEvent | null {
    const b = body as KoraEventBody;
    const rawName = b?.event;
    const data = b?.data;

    if (!rawName || !data?.card_reference) return null;

    // `issuing.card_funding.success` and `card_funding.success` are the same
    // event. Strip the leading namespace and match on what is left.
    const key = String(rawName).replace(/^issuing\./, '');
    const mapped = MAP[key] ?? MAP[key.replace(/^card\./, '')];

    if (!mapped) {
        // Not an error. The handler stores every raw payload regardless, so
        // an event that turns out to matter later is recoverable rather than
        // lost — the same discipline as the Didit webhook handler.
        clog.warn('Kora webhook event not handled', {
            event: rawName,
            cardReference: data.card_reference,
        });
        return null;
    }

    const currency = String(data.currency ?? 'USD').toUpperCase();
    const amount = num(data.amount);
    const fee = num(data.fee);
    const balance = num(data.card_balance);

    return {
        type: mapped.type,
        status: mapped.status,
        providerCardId: String(data.card_reference),

        // "webhook unique reference" — unique per delivery, which is what
        // makes it usable as an idempotency key. Falling back to the
        // transaction reference plus the event name keeps a retry
        // deterministic; anything time-derived would make every retry look
        // new and defeat deduplication, which is a bug this codebase has
        // already fixed once in the Didit handler.
        eventId: String(data.reference ?? `${key}_${data.transaction_reference ?? data.card_reference}`),

        ...(amount ? { amount: money(amount, currency) } : {}),
        reference: data.transaction_reference ? String(data.transaction_reference) : undefined,

        // The merchant, where there was one. More useful to a customer
        // reading a statement than any reference.
        description: data.card_acceptor_name ?? undefined,
        reason: data.reason ?? null,

        // Kora dates are ISO strings. Unlike the previous provider, which
        // sent none at all and left receipt time as the only approximation.
        occurredAt: data.date ? new Date(String(data.date)) : new Date(),

        raw: body,
    };
}

/**
 * The card's balance AFTER the event, when Kora supplies it.
 *
 * Worth pulling out separately because it changes how reconciliation works.
 * Running a balance forward by summing events means one missed or duplicated
 * delivery leaves it wrong forever; `card_balance` is the provider's own
 * answer at that moment, so each event can CORRECT the balance rather than
 * adjust it.
 *
 * Not part of NormalizedCardEvent because not every provider has it — the
 * previous one did not — and a field that is usually absent invites being
 * trusted when it is present by accident.
 */
export function koraBalanceAfter(body: unknown): string | null {
    const b = body as KoraEventBody;
    return num(b?.data?.card_balance);
}

/* ═══════════════════════════════════════════════════════════════════════
   Signature
   ═══════════════════════════════════════════════════════════════════════ */

/**
 * ⚠ UNCONFIRMED — the scheme below is Kora's documented convention for their
 * other webhooks, not something the card documentation states.
 *
 * It fails CLOSED. An unverifiable delivery is rejected rather than waved
 * through, so if the scheme is wrong the symptom is every webhook being
 * refused — loud, immediate, and safe. The opposite default would accept
 * forged deliveries on endpoints that credit a card.
 *
 * Confirm against the first real delivery before trusting it, and note the
 * two parts that are easy to get wrong:
 *
 *   the HMAC is over `data` ONLY, not the whole body, so the raw bytes have
 *   to be parsed before hashing — which is unusual, and means a byte-exact
 *   re-serialisation of `data` must match what Kora hashed
 *
 *   the comparison must be timing-safe, and must not throw on a
 *   length mismatch, which `timingSafeEqual` does
 */
const SIGNATURE_HEADER = 'x-korapay-signature';

export function verifyKoraWebhook(
    raw: Uint8Array,
    headers: Record<string, string | string[] | undefined>,
): { valid: boolean; reason?: string } {
    const header = headers[SIGNATURE_HEADER] ?? headers[SIGNATURE_HEADER.toLowerCase()];
    const signature = Array.isArray(header) ? header[0] : header;

    if (!signature) return { valid: false, reason: 'missing_signature_header' };

    const secret = config.kora.KORA_WEBHOOK_SECRET ?? config.kora.KORA_SECRET_KEY;
    if (!secret) return { valid: false, reason: 'no_secret_configured' };

    let payload: any;
    try {
        payload = JSON.parse(Buffer.from(raw).toString('utf8'));
    } catch {
        return { valid: false, reason: 'unparseable_body' };
    }

    if (payload?.data === undefined) return { valid: false, reason: 'no_data_field' };

    const expected = createHmac('sha256', secret)
        .update(JSON.stringify(payload.data))
        .digest('hex');

    const a = Buffer.from(expected, 'utf8');
    const b = Buffer.from(String(signature), 'utf8');

    if (a.length !== b.length || !timingSafeEqual(a, b)) {
        return { valid: false, reason: 'signature_mismatch' };
    }

    return { valid: true };
}