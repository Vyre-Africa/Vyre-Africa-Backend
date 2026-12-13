// src/payouts/service/payoutQuote.service.ts
//
// Making a quote, and spending it exactly once.
//
// ── Two functions, and the second one is where the danger is ─────────
//
// createQuote does arithmetic and one read-only provider call. Nothing it
// does can be wrong twice.
//
// consumeQuote decides whether a customer's money moves. It is the only
// thing standing between a replayed request and a second payout, and the
// protection is one conditional UPDATE rather than a read followed by a
// write. That distinction is the whole file.

import prisma from '../../config/prisma.client';
import { railFeeFor } from '../../services/railFee.service';
import {
    MIN_SEND_AMOUNT_USD,
    QUOTE_TTL_SECONDS,
    RAIL_NOTES,
    RATE_MARGIN_BPS,
    VYRE_PAYOUT_FEE,
    isMinimumFee,
    railForCorridor,
    vyreFeeUsd,
} from '../config/pricing.config';
import { KORA_MAX_CONVERSION_USD } from '../config/treasury.config';
import { dCmp, dDiv, isDecimal } from '../core/decimal';
import { PayoutError } from '../core/errors';
import clog from '../core/log';
import type { DestinationKind } from '../core/port';
import { buildFeeLines, rejectionError, rejectionFor, type PayoutQuoteView } from '../core/quote';
import { isProven, maxPerPayout, providerFor } from '../core/routing';
import { CURRENCIES, isCurrencyCode } from '../core/currencies';

/* ═══════════════════════════════════════════════════════════════════════
   Creating one
   ═══════════════════════════════════════════════════════════════════════ */

export interface CreateQuoteInput {
    userId: string;
    /** USD, as a decimal string. What the customer typed. */
    sendAmountUsd: string;
    destinationCurrency: string;
    destinationKind: DestinationKind;
}

export async function createQuote(input: CreateQuoteInput): Promise<PayoutQuoteView> {
    const { userId, sendAmountUsd } = input;
    const destinationCurrency = input.destinationCurrency.toUpperCase();
    const { destinationKind } = input;

    /* ── 1. Is the amount a number at all ────────────────────────────── */

    if (!isDecimal(sendAmountUsd) || dCmp(sendAmountUsd, '0') <= 0) {
        throw new PayoutError('INVALID_REQUEST', `The amount to send must be a positive value.`, {
            detail: `sendAmountUsd was "${sendAmountUsd}"`,
        });
    }

    if (dCmp(sendAmountUsd, MIN_SEND_AMOUNT_USD) < 0) {
        /**
         * Checked here rather than at the provider.
         *
         * Kora accepts from USD 1.00 (measured 13 Dec), but our own floor is
         * higher and for a different reason: at $1 the fee is $2, which is
         * 200% of the transfer. Refusing locally also saves a round trip on
         * an amount we were never going to accept.
         */
        throw new PayoutError('INVALID_REQUEST', `The smallest transfer is $${MIN_SEND_AMOUNT_USD}.`, {
            detail: `Below MIN_SEND_AMOUNT_USD. Our fee floor is $${VYRE_PAYOUT_FEE.minUsd}.`,
        });
    }

    if (dCmp(sendAmountUsd, KORA_MAX_CONVERSION_USD) > 0) {
        /**
         * ⚠ REFUSED BEFORE THE HOLD, which is the entire point.
         *
         * Kora converts at most USD 10,000 in one call — measured 13 Dec,
         * 10000 returns a rate and 10001 returns 400 AA027 "You can only
         * convert an amount between USD 1 and USD 10000".
         *
         * Nothing checked this until now. A larger payout passed the quote,
         * the customer's funds were frozen on confirm, and the conversion
         * then failed inside the worker — money locked up for a provider
         * limit we had written down and never enforced. Checking it at quote
         * time costs nothing and means the customer is told before anything
         * is held.
         *
         * This is a PROVIDER limit, not a product one, so it is not in
         * pricing.config and it is not the corridor ceiling checked at step
         * 4. That ceiling is in the destination currency and can only be
         * applied after the rate is known; this one is in USD and must be
         * applied before the rate is requested, because requesting it is
         * what fails.
         */
        throw new PayoutError(
            'INVALID_REQUEST',
            `The largest transfer is $${KORA_MAX_CONVERSION_USD}. Please send a smaller amount.`,
            { detail: `sendAmountUsd ${sendAmountUsd} > KORA_MAX_CONVERSION_USD ${KORA_MAX_CONVERSION_USD}` },
        );
    }

    /* ── 2. Is this corridor live ────────────────────────────────────── */

    /**
     * Throws with a message that distinguishes "not a currency we pay out",
     * "temporarily unavailable", "coming soon" and two kinds of
     * misconfiguration. Nothing below runs for a corridor that is off.
     */
    const provider = providerFor(destinationCurrency, destinationKind);

    /* ── 3. The rate, which is the only network call here ────────────── */

    /**
     * NON-MUTATING. The rate endpoint moves no money, so a quote can be
     * fetched speculatively and a quote nobody confirms costs nothing but a
     * round trip.
     *
     * The reference is ours and Kora echoes it, but it is NOT stored on the
     * quote: Kora's rate dies in 30 seconds while the quote lives 120, so
     * this reference is already dead by the time anyone confirms. Execution
     * fetches a fresh rate and records THAT reference against the transfer.
     */
    /**
     * Checked, not asserted.
     *
     * This was `provider.quoteConversion!(...)` — and the Kora adapter did
     * not implement the method, so the `!` type-checked cleanly over
     * something that was not there and every quote would have thrown
     * `quoteConversion is not a function` on the first call. The adapter now
     * implements it and declares `canConvert: true`; this guard is what makes
     * the next provider's omission a clear error instead of a TypeError.
     */
    if (!provider.capabilities.canConvert || !provider.quoteConversion) {
        throw new PayoutError(
            'PROVIDER_PATH',
            'This route cannot be priced yet.',
            {
                detail:
                    `${provider.name} does not expose conversion through this adapter `
                    + `(canConvert=${provider.capabilities.canConvert}, `
                    + `quoteConversion=${typeof provider.quoteConversion}). `
                    + 'A USD-denominated payout needs a rate.',
            },
        );
    }

    /**
     * ── The reference must stay SHORT ────────────────────────────────
     *
     * This was `vyre-quote-${userId}-${Date.now()}`. With a 32-character
     * Clerk user id that is 57 characters, and Kora answers 400 "invalid
     * request data" — no field named, no code, nothing to go on. MEASURED
     * 13 Dec: 31 and 50 characters are accepted, 57 is refused. Every quote
     * from the app failed this way while the same call from a script
     * succeeded, because the script used a shorter id.
     *
     * The user id is not needed here. Kora documents this field as "a string
     * to reference this user... a customer ID, a session ID, or similar", so
     * it is for OUR reconciliation — and a quote moves no money, so there is
     * nothing to reconcile against. Putting a customer identifier in a
     * provider-visible field bought nothing and cost the length budget.
     *
     * The timestamp plus six random characters is unique enough for a
     * non-mutating call and is 30 characters, inside the proven-safe bound
     * by a wide margin.
     */
    const quoteReference = `vyre-q-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

    const rateQuote = await provider.quoteConversion(
        { amount: sendAmountUsd, currency: 'USD' },
        destinationCurrency,
        { reference: quoteReference },
    );

    const recipientAmount = rateQuote.to.amount;

    /* ── 4. Is the result inside the corridor's ceiling ──────────────── */

    const ceiling = maxPerPayout(destinationCurrency);
    if (ceiling && dCmp(recipientAmount, ceiling) > 0) {
        /**
         * The ceiling is in the DESTINATION currency, because that is the
         * unit the provider's limits are expressed in — Kenya's operators
         * cap between 100,000 and 200,000 KES, and Kora picks the operator
         * from the phone number, so the safe limit is the lowest of them.
         *
         * Which means it can only be checked after the rate is known. A USD
         * ceiling would drift against every one of those limits as the rate
         * moved.
         */
        const info = isCurrencyCode(destinationCurrency) ? CURRENCIES[destinationCurrency] : null;
        throw new PayoutError(
            'INVALID_REQUEST',
            `That comes to ${info?.symbol ?? ''}${recipientAmount}, which is above the limit for this route.`,
            { detail: `recipientAmount ${recipientAmount} > maxPerPayout ${ceiling} ${destinationCurrency}` },
        );
    }

    /* ── 5. The fees ─────────────────────────────────────────────────── */

    const rail = railForCorridor(destinationCurrency, destinationKind);
    if (!rail) {
        /**
         * A live corridor with no rail name is a gap in pricing.config, not
         * a customer error. It cannot be priced, so it must not be quoted —
         * guessing a fee here would be the $7-on-every-Naira-payout bug
         * again, in a new place.
         */
        throw new PayoutError('PROVIDER_PATH', 'This route cannot be priced yet.', {
            detail:
                `No RAIL_FOR_CORRIDOR entry for ${destinationCurrency}:${destinationKind}. `
                + 'Add one, and add the rail to FAMILY_OF in railFee.service, or it falls to the $7 default.',
        });
    }

    const railFee = railFeeFor(rail, Number(sendAmountUsd));
    const networkMeasured = railFee.mode.startsWith('MEASURED');
    const vyreFee = vyreFeeUsd(sendAmountUsd);

    const totals = buildFeeLines({
        sendAmountUsd,
        vyreFeeUsd: vyreFee,
        // railFee.service works in numbers; the boundary is here and the
        // string is what everything downstream uses.
        networkFeeUsd: dDiv(String(railFee.usd), '1', 6, 'up'),
        networkMeasured,
        networkNote: RAIL_NOTES[rail],
        ...(isMinimumFee(sendAmountUsd)
            ? { minimumFeeNote: `Minimum fee of $${VYRE_PAYOUT_FEE.minUsd} applies on smaller transfers.` }
            : {}),
    });

    /* ── 6. Store it, then return what the app may see ───────────────── */

    const expiresAt = new Date(Date.now() + QUOTE_TTL_SECONDS * 1000);

    const row = await prisma.payoutQuote.create({
        data: {
            userId,
            sendAmountUsd,
            destinationCurrency,
            destinationKind,
            recipientAmount,
            providerRate: rateQuote.rate,
            customerRate: rateQuote.rate,
            marginBps: RATE_MARGIN_BPS,
            vyreFeeUsd: totals.lines[2]!.amountUsd,
            networkFeeUsd: totals.lines[1]!.amountUsd,
            networkRail: rail,
            networkMeasured,
            totalDebitUsd: totals.totalDebitUsd,
            provider: provider.name,
            expiresAt,
        },
        select: { id: true },
    });

    clog.info('Payout quote created', {
        quoteId: row.id,
        userId,
        corridor: `${destinationCurrency}:${destinationKind}`,
        sendAmountUsd,
        recipientAmount,
        rail,
        networkMeasured,
        totalDebitUsd: totals.totalDebitUsd,
        ttl: QUOTE_TTL_SECONDS,
    });

    return {
        quoteId: row.id,
        source: { currency: 'USD', amount: dDiv(sendAmountUsd, '1', 2, 'down') },
        destination: { currency: destinationCurrency, kind: destinationKind, amount: recipientAmount },
        rate: {
            value: rateQuote.rate,
            // Spelled out because Kora quotes local-per-USD in BOTH
            // directions, and a bare number with no basis is how a
            // four-orders-of-magnitude error ships.
            basis: `${destinationCurrency} per USD`,
        },
        lines: totals.lines,
        totalFeeUsd: totals.totalFeeUsd,
        totalDebitUsd: totals.totalDebitUsd,
        exact: totals.exact,
        ...(totals.refundNote ? { refundNote: totals.refundNote } : {}),
        expiresAt: expiresAt.toISOString(),
        proven: isProven(destinationCurrency, destinationKind),
    };
}

/* ═══════════════════════════════════════════════════════════════════════
   Spending one
   ═══════════════════════════════════════════════════════════════════════ */

export interface ConsumeQuoteInput {
    quoteId: string;
    userId: string;
    destinationCurrency: string;
    destinationKind: DestinationKind;
    /** The transfer this quote is being spent on. */
    transferRequestId: string;
}

export interface ConsumedQuote {
    id: string;
    sendAmountUsd: string;
    destinationCurrency: string;
    destinationKind: string;
    /** What the customer was promised. Disburse THIS, not a recomputed figure. */
    recipientAmount: string;
    customerRate: string;
    providerRate: string;
    vyreFeeUsd: string;
    networkFeeUsd: string;
    networkRail: string;
    totalDebitUsd: string;
    provider: string;
}

/**
 * Marks a quote spent and returns it, or throws.
 *
 * ── The race, and why a read-then-write loses it ─────────────────────
 *
 * Two requests arrive with the same quoteId. Both SELECT, both see ACTIVE,
 * both proceed, and the customer pays once for two payouts. The window is
 * milliseconds and a double-tap is enough to find it.
 *
 * So the only check that counts is a single conditional UPDATE whose WHERE
 * clause carries every condition, and then `count === 1`. The loser sees
 * zero rows and stops. There is no moment between deciding and marking.
 *
 * ── Why it reads first anyway ────────────────────────────────────────
 *
 * Purely for the message. An update that matched nothing cannot say whether
 * the quote expired, was already spent, or belongs to someone else — and
 * those send the customer to three different places. The read is advisory;
 * the update is the gate. If they disagree, the update wins.
 */
export async function consumeQuote(input: ConsumeQuoteInput): Promise<ConsumedQuote> {
    const { quoteId, userId, transferRequestId } = input;
    const destinationCurrency = input.destinationCurrency.toUpperCase();

    const existing = await prisma.payoutQuote.findUnique({
        where: { id: quoteId },
        select: {
            userId: true,
            status: true,
            expiresAt: true,
            destinationCurrency: true,
            destinationKind: true,
        },
    });

    const reason = rejectionFor(existing, {
        userId,
        destinationCurrency,
        destinationKind: input.destinationKind,
    });
    if (reason) {
        clog.warn('Payout quote refused', { quoteId, userId, reason });
        throw rejectionError(reason);
    }

    /**
     * Every condition is in the WHERE, including the ones just checked.
     *
     * Re-stating them is not redundancy — it is the difference between a
     * check and a guarantee. The read happened in the past; this happens now.
     */
    const { count } = await prisma.payoutQuote.updateMany({
        where: {
            id: quoteId,
            userId,
            status: 'ACTIVE',
            expiresAt: { gt: new Date() },
            destinationCurrency,
            destinationKind: input.destinationKind,
        },
        data: {
            status: 'CONSUMED',
            consumedAt: new Date(),
            transferRequestId,
        },
    });

    if (count !== 1) {
        /**
         * The read said it was fine and the update disagreed, so something
         * changed in between — which is exactly the race this shape exists
         * to lose safely.
         *
         * Reported as already-submitted because that is overwhelmingly what
         * it is: a second request for the same quote. Logged at error level
         * because it means a client sent the same confirm twice, and that is
         * worth knowing about even though it was handled.
         */
        clog.error('Payout quote lost the consume race', { quoteId, userId, transferRequestId, count });
        throw rejectionError('ALREADY_USED');
    }

    const row = await prisma.payoutQuote.findUniqueOrThrow({
        where: { id: quoteId },
        select: {
            id: true,
            sendAmountUsd: true,
            destinationCurrency: true,
            destinationKind: true,
            recipientAmount: true,
            customerRate: true,
            providerRate: true,
            vyreFeeUsd: true,
            networkFeeUsd: true,
            networkRail: true,
            totalDebitUsd: true,
            provider: true,
        },
    });

    clog.info('Payout quote consumed', {
        quoteId,
        userId,
        transferRequestId,
        corridor: `${row.destinationCurrency}:${row.destinationKind}`,
        totalDebitUsd: String(row.totalDebitUsd),
    });

    return {
        id: row.id,
        sendAmountUsd: String(row.sendAmountUsd),
        destinationCurrency: row.destinationCurrency,
        destinationKind: row.destinationKind,
        recipientAmount: String(row.recipientAmount),
        customerRate: String(row.customerRate),
        providerRate: String(row.providerRate),
        vyreFeeUsd: String(row.vyreFeeUsd),
        networkFeeUsd: String(row.networkFeeUsd),
        networkRail: row.networkRail,
        totalDebitUsd: String(row.totalDebitUsd),
        provider: row.provider,
    };
}

/* ═══════════════════════════════════════════════════════════════════════
   Housekeeping
   ═══════════════════════════════════════════════════════════════════════ */

/**
 * Marks lapsed quotes EXPIRED. For a worker, hourly is plenty.
 *
 * Nothing depends on this for correctness — `expiresAt` is checked on every
 * read and in the consume WHERE clause, so an unswept quote cannot be spent.
 * It exists so the status column means something when someone looks: the
 * count of quotes that expire unused is the only signal that says whether
 * 120 seconds is too short.
 */
export async function expireLapsedQuotes(): Promise<number> {
    const { count } = await prisma.payoutQuote.updateMany({
        where: { status: 'ACTIVE', expiresAt: { lte: new Date() } },
        data: { status: 'EXPIRED' },
    });

    if (count > 0) clog.info('Payout quotes expired', { count });
    return count;
}
