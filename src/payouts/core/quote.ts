// src/payouts/core/quote.ts
//
// What a quote is, and the arithmetic that builds one. No I/O, no provider.
//
// ── Why this is separate from the service ────────────────────────────
//
// Everything here is a pure function of numbers, so it can be tested
// exhaustively without a database or a Kora call. The service does the
// fetching and the storing; this decides what the customer sees. Keeping the
// split means the part that handles money can be checked against a grid of
// inputs rather than against a mock.
//
// ── The shape is the existing one ────────────────────────────────────
//
// The line/total/exact/refundNote structure comes from the Nuvion-era
// feePreview.service and is kept deliberately: FeeBreakdown.vue already
// renders it, and the over-charge-then-refund promise is better than most
// products bother with. Only the contents change.

import { dAdd, dCmp, dDiv, dSub, isDecimal } from './decimal';
import { PayoutError } from './errors';
import type { DestinationKind } from './port';

export type FeeConfidence = 'measured' | 'estimated';

export interface QuoteFeeLine {
    key: 'amount' | 'network' | 'vyre';
    label: string;
    /** Decimal string, USD. Never a float: this is what gets frozen. */
    amountUsd: string;
    confidence: FeeConfidence;
    note?: string;
}

/**
 * What goes to the app. Everything the customer is shown, and nothing else.
 *
 * ── What is deliberately absent ──────────────────────────────────────
 *
 * `providerRate` and `marginBps`. Those are Vyre's cost and spread; they are
 * stored on the quote row for accounting and never sent. The app shows
 * `rate.value`, which already has the margin in it.
 *
 * Also absent: anything numeric that could come back from the client. The
 * confirm call sends `quoteId` and the destination, nothing else. A rate
 * that round-trips through a device is a rate someone can replay.
 */
export interface PayoutQuoteView {
    quoteId: string;

    /** What the customer sends. Always USD — this is a USD-denominated product. */
    source: { currency: string; amount: string };

    /** What the recipient receives, derived from the send amount and the rate. */
    destination: { currency: string; kind: DestinationKind; amount: string };

    /**
     * The rate shown to the customer, margin included.
     *
     * `basis` spells out which way round it reads, because the provider's own
     * rate is quoted as local-per-USD in BOTH directions and a bare number
     * with no basis is how a 17,000x error gets shipped.
     */
    rate: { value: string; basis: string };

    lines: QuoteFeeLine[];

    /** Fees only, excluding the amount being sent. */
    totalFeeUsd: string;
    /** Everything that leaves the balance. THIS is the number that is frozen. */
    totalDebitUsd: string;

    /** True when every line is measured, so the debit is also the final cost. */
    exact: boolean;
    /** Present when not exact: the plain-language promise about the difference. */
    refundNote?: string;

    expiresAt: string;

    /**
     * Whether a real payout has ever completed on this corridor.
     *
     * One of the four is true. Worth surfacing: a customer sending the first
     * ever Cedi payout is in a different position from the thousandth Naira
     * one, and saying so is more honest than discovering it together.
     */
    proven: boolean;
}

/* ═══════════════════════════════════════════════════════════════════════
   Building the lines
   ═══════════════════════════════════════════════════════════════════════ */

export interface FeeInput {
    /** What the customer sends, USD. */
    sendAmountUsd: string;
    /** Vyre's charge, USD. From pricing.config. */
    vyreFeeUsd: string;
    /** The rail's charge, USD. From railFee.service. */
    networkFeeUsd: string;
    /** False when the rail fee is a family prior rather than a measurement. */
    networkMeasured: boolean;
    networkNote?: string;
    /** Set when the minimum fee is doing the work, so the UI can explain it. */
    minimumFeeNote?: string;
}

export interface FeeTotals {
    lines: QuoteFeeLine[];
    totalFeeUsd: string;
    totalDebitUsd: string;
    exact: boolean;
    refundNote?: string;
}

const REFUND_NOTE =
    'The network fee on this route has not been measured yet, so it is charged as a ceiling. '
    + 'Anything the network does not use is returned to your balance once the transfer settles.';

/**
 * The three lines, the two totals, and whether the debit is final.
 *
 * ── Fees are additive, not deducted ──────────────────────────────────
 *
 * The recipient receives the full send amount's worth. Fees are debited ON
 * TOP, so:
 *
 *     totalDebit = sendAmount + networkFee + vyreFee
 *
 * which matters because it is the number frozen on the customer's balance.
 * Deducting fees from the send amount instead would mean the recipient
 * quietly gets less than the figure the customer typed.
 */
export function buildFeeLines(input: FeeInput): FeeTotals {
    for (const [name, value] of [
        ['sendAmountUsd', input.sendAmountUsd],
        ['vyreFeeUsd', input.vyreFeeUsd],
        ['networkFeeUsd', input.networkFeeUsd],
    ] as const) {
        if (!isDecimal(value)) {
            throw new PayoutError('INVALID_REQUEST', `${name} must be a decimal string, got "${value}"`);
        }
        if (dCmp(value, '0') < 0) {
            throw new PayoutError('INVALID_REQUEST', `${name} must not be negative, got "${value}"`);
        }
    }

    if (dCmp(input.sendAmountUsd, '0') <= 0) {
        throw new PayoutError('INVALID_REQUEST', `The amount to send must be positive, got "${input.sendAmountUsd}"`);
    }

    const lines: QuoteFeeLine[] = [
        {
            key: 'amount',
            label: 'Amount to recipient',
            amountUsd: dDiv(input.sendAmountUsd, '1', 2, 'down'),
            confidence: 'measured',
        },
        {
            key: 'network',
            label: 'Network fee',
            amountUsd: dDiv(input.networkFeeUsd, '1', 2, 'up'),
            confidence: input.networkMeasured ? 'measured' : 'estimated',
            ...(input.networkNote ? { note: input.networkNote } : {}),
        },
        {
            key: 'vyre',
            label: 'Vyre fee',
            // Always exact: it is our formula, not a guess about someone
            // else's pricing.
            amountUsd: dDiv(input.vyreFeeUsd, '1', 2, 'up'),
            confidence: 'measured',
            ...(input.minimumFeeNote ? { note: input.minimumFeeNote } : {}),
        },
    ];

    const totalFeeUsd = dAdd(lines[1]!.amountUsd, lines[2]!.amountUsd);
    const totalDebitUsd = dAdd(lines[0]!.amountUsd, totalFeeUsd);

    return {
        lines,
        totalFeeUsd: dDiv(totalFeeUsd, '1', 2, 'up'),
        totalDebitUsd: dDiv(totalDebitUsd, '1', 2, 'up'),
        exact: input.networkMeasured,
        ...(input.networkMeasured ? {} : { refundNote: REFUND_NOTE }),
    };
}

/* ═══════════════════════════════════════════════════════════════════════
   Reading a quote back
   ═══════════════════════════════════════════════════════════════════════ */

export type QuoteRejection = 'NOT_FOUND' | 'NOT_YOURS' | 'EXPIRED' | 'ALREADY_USED' | 'WRONG_CORRIDOR';

/**
 * Why a stored quote cannot be spent, or null when it can.
 *
 * ── This is a check, NOT the enforcement ─────────────────────────────
 *
 * Calling this and then consuming the quote is a race: two requests both
 * read ACTIVE and both proceed. The enforcement has to be a single
 * conditional update, which lives in the service:
 *
 *     updateMany({ where: { id, status: 'ACTIVE', expiresAt: { gt: now } }, ... })
 *
 * and a count of 1. This function exists to produce a USEFUL MESSAGE —
 * "expired" and "already used" send the customer to different places, and an
 * update that matched nothing cannot tell them apart.
 */
export function rejectionFor(
    quote: {
        userId: string;
        status: string;
        expiresAt: Date;
        destinationCurrency: string;
        destinationKind: string;
    } | null,
    asked: { userId: string; destinationCurrency: string; destinationKind: DestinationKind },
    now: Date = new Date(),
): QuoteRejection | null {
    if (!quote) return 'NOT_FOUND';

    /**
     * Checked before expiry and before anything else is revealed.
     *
     * A quote id is a cuid and not guessable, but "expired" and "not yours"
     * are different pieces of information and only one of them is anyone
     * else's business.
     */
    if (quote.userId !== asked.userId) return 'NOT_YOURS';

    if (quote.status !== 'ACTIVE') return 'ALREADY_USED';
    if (quote.expiresAt.getTime() <= now.getTime()) return 'EXPIRED';

    /**
     * The quote binds a corridor, so the destination supplied at confirm has
     * to match it. Without this, a quote priced for a Naira bank transfer
     * could be spent on a Kenyan wallet at the Naira rate.
     */
    if (
        quote.destinationCurrency !== asked.destinationCurrency.toUpperCase()
        || quote.destinationKind !== asked.destinationKind
    ) {
        return 'WRONG_CORRIDOR';
    }

    return null;
}

/** What to tell the customer, and what the operator needs. */
export function rejectionError(reason: QuoteRejection): PayoutError {
    switch (reason) {
        case 'NOT_FOUND':
            return new PayoutError('INVALID_REQUEST', 'That quote could not be found. Please start again.');
        case 'NOT_YOURS':
            return new PayoutError('INVALID_REQUEST', 'That quote could not be found. Please start again.', {
                detail: 'Quote belongs to a different user — treated as not-found deliberately.',
            });
        case 'EXPIRED':
            return new PayoutError(
                'INVALID_REQUEST',
                'This rate has expired. Please check the new rate and confirm again.',
            );
        case 'ALREADY_USED':
            return new PayoutError(
                'INVALID_REQUEST',
                'This transfer has already been submitted. Check your activity before trying again.',
            );
        case 'WRONG_CORRIDOR':
            return new PayoutError(
                'INVALID_REQUEST',
                'This quote was for a different destination. Please start again.',
            );
        default: {
            const exhaustive: never = reason;
            return new PayoutError('INVALID_REQUEST', `Unknown quote rejection: ${String(exhaustive)}`);
        }
    }
}

/** Seconds left, floored at zero. For the countdown on the confirm screen. */
export function secondsRemaining(expiresAt: Date, now: Date = new Date()): number {
    return Math.max(0, Math.floor((expiresAt.getTime() - now.getTime()) / 1000));
}

/** What the customer is charged over and above the amount, as a percentage. */
export function totalCostBps(totals: FeeTotals): number {
    const amount = totals.lines[0]!.amountUsd;
    if (dCmp(amount, '0') <= 0) return 0;
    const fees = dSub(totals.totalDebitUsd, amount);
    return Number(dDiv(dAdd(fees, '0'), amount, 6, 'up')) * 10_000;
}
