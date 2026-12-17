// src/payouts/service/payout.service.ts
//
// Spending a quote: freeze, convert, disburse, settle.
//
// ── Shape, and why it mirrors the Nuvion one ─────────────────────────
//
// Two phases, exactly as blockNuvionPayout / processNuvionPayoutJob:
//
//   confirmPayout()        fast, synchronous, holds the customer's funds and
//                          returns. No provider call that moves money.
//   processPayoutJob()     the worker. Converts if the pot is short, then
//                          disburses.
//   reconcilePayout()      polls Kora until the payout is terminal, then
//                          commits or releases the hold.
//
// The split is not ceremony. A send that times out may have been accepted,
// so the thing that decides the outcome must be able to run again later —
// and an HTTP request cannot.
//
// ── WHO DECIDES THE OUTCOME ──────────────────────────────────────────
//
// The webhook, and only the webhook — same shape as the Nuvion flow, where
// outflows.completed committed the hold and outflows.failed released it.
//
// That was briefly in doubt. Kora's signing scheme was undocumented, so the
// handler had to fail closed and the outcome had to come from polling their
// status endpoint. Their webhook documentation settles it: header
// `x-korapay-signature`, HMAC SHA256 over the `data` object. So the poll loop
// is gone and `settleSuccess` / `settleFailed` below are called from
// payoutWebhook.service.
//
// What is NOT gone is sweepStalePayouts(). A webhook that never arrives
// leaves a customer's funds frozen with nothing watching, and Kora stops
// retrying after 72 hours. The sweeper reads no status and writes no
// outcome; it tells a person. That distinction is the whole point of it.

import prisma from '../../config/prisma.client';
import config from '../../config/env.config';
import { ulid } from 'ulid';
import virtualAccountService from '../../services/virtualAccount.service';
import notificationService from '../../services/notification.service';
import { generalQueue } from '../../workers/general.worker';
import {
    CONVERSION_BUFFER_FRACTION,
    CONVERSION_CUSTOMER_NAME,
    KORA_MIN_CONVERSION_USD,
    POT_HEADROOM_FRACTION,
    STALE_PAYOUT_MS,
} from '../config/treasury.config';
import { CURRENCIES, isCurrencyCode } from '../core/currencies';
import { dAdd, dCmp, dDiv, dMul, dRound } from '../core/decimal';
import { PayoutError } from '../core/errors';
import clog from '../core/log';
import type { DestinationKind, PayoutProvider } from '../core/port';
import { providerFor } from '../core/routing';
import type { PayoutDestination, PayoutResult } from '../core/types';
import { consumeQuote, type ConsumedQuote } from './payoutQuote.service';

export const PAYOUT_JOB = 'Kora_Payout_Process';

/* ═══════════════════════════════════════════════════════════════════════
   Phase 1 — confirm
   ═══════════════════════════════════════════════════════════════════════ */

export interface ConfirmPayoutInput {
    userId: string;
    /** The quote the customer accepted. Carries every number. */
    quoteId: string;
    beneficiaryId: string;
    beneficiaryPaymentDetailId: string;
    /**
     * Which stablecoin the customer is paying FROM — a Currency row id.
     *
     * Required rather than inferred. A user may hold both USDC and USDT, and
     * picking one for them is picking which balance to drain.
     */
    sourceCurrencyId: string;
    narration?: string;
}

export async function confirmPayout(
    input: ConfirmPayoutInput,
): Promise<{ transferRequestId: string; totalDebitUsd: string; recipientAmount: string }> {
    const { userId, quoteId, beneficiaryId, beneficiaryPaymentDetailId, sourceCurrencyId } = input;

    /* ── 1. The destination, and whether it is this user's to send to ── */

    const beneficiary = await prisma.beneficiary.findUnique({ where: { id: beneficiaryId } });
    if (!beneficiary || beneficiary.userId !== userId) {
        throw new PayoutError('INVALID_REQUEST', 'That recipient could not be found.', {
            detail: `beneficiary ${beneficiaryId} missing or not owned by ${userId}`,
        });
    }

    const paymentDetail = await prisma.beneficiaryPaymentDetail.findUnique({
        where: { id: beneficiaryPaymentDetailId },
    });
    if (!paymentDetail || paymentDetail.beneficiaryId !== beneficiaryId) {
        throw new PayoutError('INVALID_REQUEST', 'That payment method could not be found.', {
            detail: `paymentDetail ${beneficiaryPaymentDetailId} missing or not on beneficiary ${beneficiaryId}`,
        });
    }

    const destinationKind = kindOf(paymentDetail.paymentMethod);
    const destination = destinationFor(paymentDetail, destinationKind);

    /* ── 2. Spend the quote ──────────────────────────────────────────── */

    const sharedReference = `vyre-payout-${ulid()}`;

    /**
     * The TransferRequest is created BEFORE the quote is consumed, because
     * consumeQuote writes this row's id onto the quote and that write is the
     * single-use gate.
     *
     * `currencyId` is the SOURCE currency, matching blockCryptoPayout — which
     * sets it to the USD routing currency and keeps the destination only on
     * the payment detail. Worth stating because it looks like it could be the
     * destination: if it were, every new corridor would need a Currency row
     * seeded before a single payout could be created.
     */
    const usdCurrency = await prisma.currency.findFirst({ where: { ISO: 'USD' } });
    if (!usdCurrency) {
        throw new PayoutError('INVALID_REQUEST', 'Payouts are unavailable right now.', {
            detail: 'No Currency row with ISO "USD" — the routing currency every payout is denominated in.',
        });
    }

    const transferRequest = await prisma.transferRequest.create({
        data: {
            idempotencyKey: sharedReference,
            type: destinationKind === 'mobileMoney' ? 'MOBILE_MONEY' : 'BANK',
            ...(destinationKind === 'mobileMoney'
                ? { mobileMoney: { mobileNumber: paymentDetail.accountNumber } }
                : { bank: beneficiary.bank ?? undefined }),
            currencyId: usdCurrency.id,
            amount: '0', // replaced below from the quote, which is the only authority
            userId,
            status: 'PENDING',
            payoutProvider: 'KORA',
            beneficiaryId,
            beneficiaryPaymentDetailId,
        } as never,
    });

    let quote: ConsumedQuote;
    try {
        quote = await consumeQuote({
            quoteId,
            userId,
            destinationCurrency: paymentDetail.currency,
            destinationKind,
            transferRequestId: transferRequest.id,
        });
    } catch (error) {
        // Nothing has moved and nothing is frozen. Clear the row rather than
        // leaving a PENDING transfer that no worker will ever pick up.
        await prisma.transferRequest.update({
            where: { id: transferRequest.id },
            data: { status: 'FAILED', failedAt: new Date(), errorMessage: (error as Error).message },
        });
        throw error;
    }

    /* ── 3. Freeze ───────────────────────────────────────────────────── */

    /**
     * Ordering, and what it costs.
     *
     * The quote is consumed BEFORE the funds are frozen. So a customer whose
     * balance turns out to be short loses the quote and has to ask for a new
     * one — mildly annoying, and the alternative is worse: freezing first
     * means a failed consume leaves a hold on real money that something then
     * has to remember to release. A burned quote is an inconvenience; a
     * stranded hold is the customer's balance locked up.
     */
    let held: { transaction: { id: string }; block: { id: string } };
    try {
        held = await virtualAccountService.initiateGlobalPayoutBlock({
            userId,
            currencyId: sourceCurrencyId,
            amount: quote.totalDebitUsd,
            reference: sharedReference,
            metadata: {
                payoutProvider: 'KORA',
                payoutQuoteId: quote.id,
                beneficiaryId,
                beneficiaryPaymentDetailId,
                narration: input.narration,
                sendAmountUsd: quote.sendAmountUsd,
                vyreFeeUsd: quote.vyreFeeUsd,
                networkFeeUsd: quote.networkFeeUsd,
                networkRail: quote.networkRail,
                recipientAmount: quote.recipientAmount,
                destinationCurrency: quote.destinationCurrency,
                destinationKind,
                cryptoCurrencyId: sourceCurrencyId,
            },
        });
    } catch (error) {
        await prisma.transferRequest.update({
            where: { id: transferRequest.id },
            data: { status: 'FAILED', failedAt: new Date(), errorMessage: (error as Error).message },
        });
        clog.warn('Payout could not be funded', {
            transferRequestId: transferRequest.id,
            quoteId: quote.id,
            totalDebitUsd: quote.totalDebitUsd,
            error: (error as Error).message,
        });
        /**
         * INSUFFICIENT_BALANCE, not INSUFFICIENT_FLOAT.
         *
         * This is the CUSTOMER's wallet, not Vyre's Kora pot. The two were
         * sharing a code until the controller made the consequence visible:
         * the float code maps to 503, so a customer holding $10 who tried to
         * send $30 was told the service was unavailable instead of being
         * told to top up.
         */
        throw new PayoutError('INSUFFICIENT_BALANCE', 'There are not enough funds in that balance.', {
            detail: `initiateGlobalPayoutBlock refused ${quote.totalDebitUsd} USD: ${(error as Error).message}`,
        });
    }

    await prisma.transferRequest.update({
        where: { id: transferRequest.id },
        data: {
            amount: quote.sendAmountUsd,
            vyreFeeUsd: quote.vyreFeeUsd,
            estimatedFeeUsd: quote.networkFeeUsd,
            fxRate: quote.customerRate,
        } as never,
    });

    /**
     * ── The only window with nothing to recover it ───────────────────
     *
     * The customer's funds are ALREADY FROZEN by this point
     * (initiateGlobalPayoutBlock above). This call is a Redis write, and if
     * it throws with no handling the money stays held forever:
     *
     *   · nothing releases it — the only release paths are the catch on the
     *     hold itself, already passed, and settleFailed, which needs a job
     *   · no job exists, so no worker ever runs processPayoutJob, Kora is
     *     never called, and no webhook is ever coming
     *   · nothing retries. Every other failure in this system has something
     *     behind it: a disburse failure releases the hold, a webhook has
     *     Kora's 72-hour retry. A payout that was never queued has no
     *     external event to rescue it
     *   · sweepStalePayouts flags it after six hours and, by design, decides
     *     nothing — so a person has to notice and unfreeze it by hand
     *
     * The customer taps send, sees a 500, and their balance is short by the
     * full totalDebitUsd with no transaction to show for it.
     *
     * Realistically reachable rather than theoretical: this Redis has had
     * "READONLY Writes are temporarily rejected due to server upgrade" and
     * runs of "write EPIPE". In such a window the hold succeeds (Postgres)
     * and this fails (Redis).
     *
     * So: release the hold, fail the transfer, and tell the customer to try
     * again. The quote is burned, which is an inconvenience; a stranded hold
     * is their money.
     */
    try {
        await generalQueue.add(PAYOUT_JOB, {
            transferRequestId: transferRequest.id,
            transactionId: held.transaction.id,
            blockId: held.block.id,
            sharedReference,
            destination,
            customerName: recipientName(beneficiary, paymentDetail),
            narration: input.narration ?? 'Vyre payout',
        });
    } catch (error) {
        const reason = `Could not queue the payout: ${(error as Error).message}`;

        await prisma.transferRequest.update({
            where: { id: transferRequest.id },
            data: { status: 'FAILED', failedAt: new Date(), errorMessage: reason },
        });

        try {
            await virtualAccountService.failGlobalPayoutBlock({
                transactionId: held.transaction.id,
                blockId: held.block.id,
                reason,
            });
            clog.warn('Payout could not be queued, and the hold was released', {
                transferRequestId: transferRequest.id,
                quoteId: quote.id,
                totalDebitUsd: quote.totalDebitUsd,
                error: (error as Error).message,
            });
        } catch (releaseError) {
            // The one case a person must see. Same marker settleFailed uses,
            // so both land in the same search.
            clog.error('[PAYOUT LEDGER — MANUAL ACTION NEEDED] Could not queue AND could not release', {
                transferRequestId: transferRequest.id,
                transactionId: held.transaction.id,
                blockId: held.block.id,
                totalDebitUsd: quote.totalDebitUsd,
                queueError: (error as Error).message,
                releaseError: (releaseError as Error).message,
            });
        }

        /**
         * PROVIDER_UNAVAILABLE, not INVALID_REQUEST: nothing the customer
         * sent was wrong, and retrying is the correct advice. The controller
         * maps the PROVIDER_* family to 503 and never to 401, so the app
         * shows an error instead of ejecting them to sign-in.
         */
        throw new PayoutError(
            'PROVIDER_UNAVAILABLE',
            'We could not start that transfer. Nothing has been taken from your balance — please try again.',
            { detail: reason },
        );
    }

    await notificationService.queue({
        userId,
        title: 'Transfer initiated',
        type: 'GENERAL',
        content:
            `Sending ${symbolFor(quote.destinationCurrency)}${quote.recipientAmount} `
            + `${quote.destinationCurrency}. Total charged: $${quote.totalDebitUsd}.`,
    });

    clog.info('Payout confirmed', {
        transferRequestId: transferRequest.id,
        quoteId: quote.id,
        corridor: `${quote.destinationCurrency}:${destinationKind}`,
        recipientAmount: quote.recipientAmount,
        totalDebitUsd: quote.totalDebitUsd,
    });

    return {
        transferRequestId: transferRequest.id,
        totalDebitUsd: quote.totalDebitUsd,
        recipientAmount: quote.recipientAmount,
    };
}

/* ═══════════════════════════════════════════════════════════════════════
   Phase 2 — the worker
   ═══════════════════════════════════════════════════════════════════════ */

export interface PayoutJobData {
    transferRequestId: string;
    transactionId: string;
    blockId: string;
    sharedReference: string;
    destination: PayoutDestination;
    customerName: string;
    narration: string;
}

export async function processPayoutJob(job: PayoutJobData): Promise<void> {
    const { transferRequestId, transactionId, blockId, sharedReference } = job;

    const tr = await prisma.transferRequest.findUnique({ where: { id: transferRequestId } });
    if (!tr) {
        clog.error('Payout job for a transfer that does not exist', { transferRequestId });
        return;
    }
    if (tr.status !== 'PENDING') {
        clog.info('Payout job skipped — already past PENDING', { transferRequestId, status: tr.status });
        return;
    }

    const quote = await prisma.payoutQuote.findUnique({ where: { transferRequestId } });
    if (!quote) {
        await failPayout(job, 'The quote behind this payout could not be found');
        return;
    }

    const destinationCurrency = quote.destinationCurrency;
    const recipientAmount = String(quote.recipientAmount);
    const provider = providerFor(destinationCurrency, quote.destinationKind as DestinationKind);

    try {
        /* ── 1. Can the pot cover it ──────────────────────────────────── */

        await ensurePot({
            provider,
            currency: destinationCurrency,
            needed: recipientAmount,
            rate: String(quote.customerRate),
            transferRequestId,
        });

        /* ── 2. Send ──────────────────────────────────────────────────── */

        /**
         * The QUOTED recipient amount, never a recomputed one.
         *
         * The customer accepted a number. Recomputing it here from a rate
         * that has since moved would send a different amount than the one
         * they agreed to — and the difference, in either direction, belongs
         * to Vyre's pot and not to the recipient.
         */
        const result = await provider.send({
            reference: sharedReference,
            money: { amount: recipientAmount, currency: destinationCurrency },
            destination: job.destination,
            customer: { name: job.customerName, email: payoutCustomerEmail() },
            narration: job.narration,
        });

        await prisma.transferRequest.update({
            where: { id: transferRequestId },
            data: {
                status: 'PROCESSING',
                reference: result.reference,
                ...(result.fee ? { actualFeeAmount: result.fee, actualFeeCurrency: destinationCurrency } : {}),
            } as never,
        });

        clog.info('Payout accepted by provider', {
            transferRequestId,
            reference: result.reference,
            status: result.status,
            quotedFee: result.fee,
            feeIsProvisional: result.feeIsProvisional,
        });

        /**
         * Nothing further is scheduled. The payout is PROCESSING and Kora's
         * `transfer.success` or `transfer.failed` finishes it.
         *
         * `result.status` is deliberately not acted on even when it already
         * says SUCCESS: a resolved send means ACCEPTED, and committing a hold
         * on an acceptance is committing before the money has moved.
         */
    } catch (error) {
        const err = error as PayoutError;

        /**
         * A reference Kora has already seen means the payout EXISTS.
         *
         * Measured: a repeated disburse answers 409 "already carried out".
         * Failing here would release the hold and refund the customer while
         * Kora pays the recipient — the exact mistake the Nuvion path had to
         * be corrected for. Hand it to the reconciler, which is the only
         * thing entitled to decide.
         */
        if (err?.code === 'DUPLICATE_REFERENCE') {
            const moved = await prisma.transferRequest.updateMany({
                where: { id: transferRequestId, status: 'PENDING' },
                data: { status: 'PROCESSING' },
            });
            clog.warn('Kora already holds this reference — the payout exists', {
                transferRequestId,
                sharedReference,
                marked: moved.count === 1,
            });
            return;
        }

        /**
         * Everything else failed BEFORE Kora accepted anything, so the hold
         * is safe to release.
         *
         * The one case that is not safe is a timeout, which throws
         * PROVIDER_UNAVAILABLE and may have been accepted. Those are sent to
         * the reconciler too: it polls, and a genuine never-arrived shows up
         * as a null status that the grace period turns into a failure.
         */
        if (err?.code === 'PROVIDER_UNAVAILABLE') {
            await prisma.transferRequest.updateMany({
                where: { id: transferRequestId, status: 'PENDING' },
                data: { status: 'PROCESSING', errorMessage: `Unconfirmed send: ${err.message}` },
            });
            clog.error('Payout send did not answer — outcome unknown, left to the webhook', {
                transferRequestId,
                sharedReference,
                error: err.message,
            });
            return;
        }

        await failPayout(job, (error as Error).message);
    }
}

/* ═══════════════════════════════════════════════════════════════════════
   Conversion
   ═══════════════════════════════════════════════════════════════════════ */

async function ensurePot(args: {
    provider: PayoutProvider;
    currency: string;
    needed: string;
    rate: string;
    transferRequestId: string;
}): Promise<void> {
    const { provider, currency, needed, rate, transferRequestId } = args;

    const pot = await provider.float(currency);

    // Headroom, because Kora's own fee comes out of this same pot and is not
    // known in advance — quoted 50.00, settled 53.75 on the first live payout.
    const target = dMul(needed, dAdd('1', POT_HEADROOM_FRACTION));

    if (pot !== null && dCmp(pot, target) >= 0) {
        clog.info('Pot covers the payout, no conversion', { transferRequestId, currency, pot, needed });
        return;
    }

    const shortfall = pot === null ? target : dMul(dAdd(target, dMul(pot, '-1')), '1');

    if (!provider.capabilities.canConvert || !provider.quoteConversion || !provider.executeConversion) {
        throw new PayoutError('INSUFFICIENT_FLOAT', 'This payout cannot be funded right now.', {
            detail:
                `${provider.name} holds ${pot ?? 'no'} ${currency} against ${target} needed, `
                + 'and exposes no conversion through this adapter.',
        });
    }

    /**
     * How much USD buys the shortfall.
     *
     * The rate basis is LOCAL PER USD in both directions — measured, and the
     * single most dangerous fact in this integration. USD:KES came back
     * 129.16 and KES:USD 131.639185; those are two sides of one spread, not
     * two different numbers. So USD→local MULTIPLIES and local→USD DIVIDES,
     * and a single multiply in the wrong direction would have read 1000 KES
     * as $131,639.
     *
     * Rounded UP: converting a hair too much leaves it in the pot, while a
     * hair too little fails the disburse after the customer saw a success.
     */
    const usdNeeded = dDiv(shortfall, rate, 2, 'up');

    /**
     * The buffer, rounded back to 2 dp — UP, for the reason above.
     *
     * dMul is exact and adds the scales of its operands, so multiplying a
     * 2 dp amount by a 2 dp buffer gives 4 dp: 5.15 × 1.02 = 5.2530, which
     * trims to 5.253. Kora refuses it — 422, "amount: Amount must be in 2
     * decimal places" — and that killed a KES payout on 17 Dec AFTER the
     * hold was taken. The hold released cleanly, but the customer saw a
     * failure caused entirely by arithmetic.
     *
     * usdNeeded is already rounded and the floor is a constant, so this is
     * the only place the third decimal could come from.
     */
    const buffered = dRound(dMul(usdNeeded, dAdd('1', CONVERSION_BUFFER_FRACTION)), 2, 'up');
    const toConvert = dCmp(buffered, KORA_MIN_CONVERSION_USD) < 0 ? KORA_MIN_CONVERSION_USD : buffered;

    clog.info('Pot is short, converting', {
        transferRequestId,
        currency,
        pot,
        needed,
        target,
        shortfall,
        usdNeeded,
        toConvert,
        hitMinimum: dCmp(buffered, KORA_MIN_CONVERSION_USD) < 0,
    });

    /**
     * A FRESH rate, not the customer's.
     *
     * The customer's rate is 30 seconds old at best and the quote lives for
     * 120, so it cannot be executed. Which means Vyre, not the customer,
     * carries any move between the two — and with RATE_MARGIN_BPS at 0 there
     * is nothing set aside to absorb it. That is a deliberate pricing choice
     * (option B: an honest rate, an explicit fee), and it is the one number
     * in this system that can quietly lose money. The two log lines here
     * carry both rates so the drift is measurable rather than assumed.
     */
    const rateReference = `vyre-conv-${transferRequestId}-${Date.now()}`;

    const fresh = await provider.quoteConversion(
        { amount: toConvert, currency: 'USD' },
        currency,
        { reference: rateReference },
    );

    /**
     * Written down BEFORE the execute, and this ordering is load-bearing.
     *
     * Kora's execute call accepts no idempotency key of ours — `reference`
     * comes back "not allowed" — so a conversion whose response is lost
     * cannot be safely retried. What Kora DOES do is echo the reference from
     * the rate call. Recording it first means a lost response is one lookup
     * away from an answer; recording it after means the money moved and
     * nothing here knows where.
     */
    await prisma.transferRequest.update({
        where: { id: transferRequestId },
        data: { fxQuoteReference: fresh.rateReference, fxRate: fresh.rate } as never,
    });

    const converted = await provider.executeConversion(
        fresh,
        { name: CONVERSION_CUSTOMER_NAME },
        `Vyre treasury top-up for ${transferRequestId}`,
    );

    clog.info('Conversion executed', {
        transferRequestId,
        reference: converted.reference ?? fresh.rateReference,
        status: converted.status,
        customerRate: rate,
        executedRate: converted.rate ?? fresh.rate,
        from: toConvert,
        converted: converted.convertedAmount,
    });

    if (converted.status === 'FAILED') {
        throw new PayoutError('INSUFFICIENT_FLOAT', 'This payout cannot be funded right now.', {
            detail: `Conversion ${fresh.rateReference} failed: ${converted.message ?? 'no reason given'}`,
        });
    }
}

/* ═══════════════════════════════════════════════════════════════════════
   Phase 3 — the straggler sweep
   ═══════════════════════════════════════════════════════════════════════ */

/**
 * Find payouts stuck PROCESSING and tell a person. Decides nothing.
 *
 * ── Why it writes no outcome ─────────────────────────────────────────
 *
 * A payout with no webhook is a genuine unknown, and both ways of resolving
 * it are wrong: completing credits a recipient who may not have been paid,
 * failing refunds a customer whose recipient may have been. So the hold
 * stays and the row stays PROCESSING, which is the honest state.
 *
 * `provider.status(reference)` exists and was measured resolving on our own
 * reference — that is the tool for whoever investigates. It is not called
 * here, because calling it in a loop is the polling this design replaced.
 */
export async function sweepStalePayouts(): Promise<number> {
    const cutoff = new Date(Date.now() - STALE_PAYOUT_MS);

    const stuck = await prisma.transferRequest.findMany({
        where: { status: 'PROCESSING', payoutProvider: 'KORA', createdAt: { lt: cutoff } },
        select: { id: true, idempotencyKey: true, reference: true, createdAt: true, userId: true },
    });

    for (const tr of stuck) {
        clog.error('[PAYOUT NEEDS A PERSON] No webhook, funds still held', {
            transferRequestId: tr.id,
            ourReference: tr.idempotencyKey,
            providerReference: tr.reference,
            stuckForMs: Date.now() - tr.createdAt.getTime(),
            userId: tr.userId,
            next: 'Check the transfer in Kora by either reference before touching the hold.',
        });
    }

    if (stuck.length) clog.warn('Stale payouts found', { count: stuck.length });
    return stuck.length;
}

/* ═══════════════════════════════════════════════════════════════════════
   Terminal states
   ═══════════════════════════════════════════════════════════════════════ */

/**
 * The ledger handles for a payout, found the way the Nuvion webhook found
 * them: the VirtualTransaction carries our shared reference.
 *
 * Needed because a webhook knows a reference and nothing else — it has no
 * transactionId or blockId to pass, unlike the job that created them.
 */
export async function ledgerIdsFor(
    transferRequestId: string,
    sharedReference: string,
): Promise<{ transactionId: string; blockId: string } | null> {
    const txn = await prisma.virtualTransaction.findFirst({ where: { reference: sharedReference } });
    if (!txn || !txn.blockId) {
        clog.error('[PAYOUT LEDGER — MANUAL ACTION NEEDED] No VirtualTransaction or block for this payout', {
            transferRequestId,
            sharedReference,
            found: !!txn,
        });
        return null;
    }
    return { transactionId: txn.id, blockId: txn.blockId };
}

export async function settleSuccess(
    ids: { transferRequestId: string; transactionId: string; blockId: string },
    state: PayoutResult,
    quote: { destinationCurrency: string; networkRail: string; customerRate: unknown; sendAmountUsd: unknown },
): Promise<void> {
    const { transferRequestId, transactionId, blockId } = ids;

    /**
     * Claim the transition FIRST, then move the money.
     *
     * Only the call that actually flips the status does the irreversible
     * work, so a redelivered webhook or an overlapping poll cannot commit the
     * same hold twice. The same guard the Nuvion failPayout path needed.
     */
    const claimed = await prisma.transferRequest.updateMany({
        where: { id: transferRequestId, status: 'PROCESSING' },
        data: { status: 'COMPLETED', completedAt: new Date() },
    });
    if (claimed.count !== 1) {
        clog.info('Another worker already settled this payout', { transferRequestId });
        return;
    }

    try {
        await virtualAccountService.completeGlobalPayoutBlock({
            transactionId,
            blockId,
            externalRef: state.providerId ?? state.reference,
        });
    } catch (error) {
        /**
         * The recipient has been paid and the customer's row says COMPLETED,
         * but the hold did not commit — so their balance still shows the
         * money as frozen rather than spent.
         *
         * Not re-thrown and not rolled back: the payout is real and marking
         * it anything else would be a lie. This is a ledger repair for a
         * person, and it is loud because a silent one is a balance that never
         * comes right.
         */
        clog.error('[PAYOUT LEDGER — MANUAL ACTION NEEDED] Paid, but the hold did not commit', {
            transferRequestId,
            transactionId,
            blockId,
            error: (error as Error).message,
        });
    }

    /* ── The settled fee, in both currencies ─────────────────────────── */

    await recordSettledFee(transferRequestId, state, quote);

    const tr = await prisma.transferRequest.findUnique({ where: { id: transferRequestId } });
    if (tr) {
        await notificationService.queue({
            userId: tr.userId,
            title: 'Transfer complete',
            type: 'GENERAL',
            content: `Your transfer to ${quote.destinationCurrency} has been paid out.`,
        });
    }

    clog.info('Payout settled', { transferRequestId, reference: state.reference, fee: state.fee });
}

export async function settleFailed(
    ids: { transferRequestId: string; transactionId: string; blockId: string },
    reason: string,
): Promise<void> {
    const { transferRequestId, transactionId, blockId } = ids;

    const claimed = await prisma.transferRequest.updateMany({
        where: { id: transferRequestId, status: { in: ['PENDING', 'PROCESSING'] } },
        data: { status: 'FAILED', failedAt: new Date(), errorMessage: reason },
    });
    if (claimed.count !== 1) {
        clog.info('Another worker already settled this payout', { transferRequestId });
        return;
    }

    try {
        await virtualAccountService.failGlobalPayoutBlock({ transactionId, blockId, reason });
    } catch (error) {
        clog.error('[PAYOUT LEDGER — MANUAL ACTION NEEDED] Failed, but the hold did not release', {
            transferRequestId,
            transactionId,
            blockId,
            error: (error as Error).message,
        });
    }

    const tr = await prisma.transferRequest.findUnique({ where: { id: transferRequestId } });
    if (tr) {
        await notificationService.queue({
            userId: tr.userId,
            title: 'Transfer unsuccessful',
            type: 'GENERAL',
            content: 'Your transfer could not be completed and the funds have been returned to your balance.',
        });
    }

    clog.warn('Payout failed and the hold was released', { transferRequestId, reason });
}

/**
 * Record what the provider actually charged — natively, and in USD.
 *
 * ── Why the native figure is the one that matters ────────────────────
 *
 * Kora's fee is denominated in the destination currency and it CHANGES
 * between responses: the first live payout quoted 50.00 on disburse and
 * settled at 53.75, which is 50 × 1.075 — their 7.5% VAT, visible only at
 * settlement. Recording the quoted figure would understate every fee by
 * exactly that, forever, and railFee.service would learn the wrong number.
 */
async function recordSettledFee(
    transferRequestId: string,
    state: PayoutResult,
    quote: { destinationCurrency: string; networkRail: string; customerRate: unknown; sendAmountUsd: unknown },
): Promise<void> {
    if (!state.fee) return;

    const rate = String(quote.customerRate);

    /**
     * Native → USD DIVIDES, because the rate basis is local-per-USD in both
     * directions. ₦53.75 at 1482.3981 is $0.0363 — not $79,678.
     *
     * 6 decimal places, which is what the widened Decimal(18, 6) columns
     * exist for: at the old Decimal(12, 2) this landed as 0.04, a 10% error
     * on the figure the rail estimate is computed from, and 0.00 on anything
     * cheaper.
     */
    const feeUsd = dDiv(state.fee, rate, 6, 'up');

    await prisma.transferRequest.update({
        where: { id: transferRequestId },
        data: {
            actualFeeAmount: state.fee,
            actualFeeCurrency: quote.destinationCurrency,
            actualFeeUsd: feeUsd,
        } as never,
    });

    /**
     * The TransferRequest update above IS the fee record now.
     *
     * This used to also call recordRailFee() to append an observation that
     * railFee.service recomputed its estimate from. That loop is gone —
     * pricing is priors-only, because a per-process cache made the same
     * corridor quote differently on Cloud Run and on the VM.
     *
     * So actualFeeUsd is the only place a real charge is written down, which
     * makes this line load-bearing: it is the evidence for correcting
     * RAIL_SEED_USD by hand. Nothing reads it automatically. After a batch of
     * real payouts, read the column and update the table.
     */
    clog.info('Settled fee recorded', {
        transferRequestId,
        rail: quote.networkRail,
        native: `${state.fee} ${quote.destinationCurrency}`,
        usd: feeUsd,
    });
}

async function failPayout(job: PayoutJobData, reason: string): Promise<void> {
    await settleFailed(
        {
            transferRequestId: job.transferRequestId,
            transactionId: job.transactionId,
            blockId: job.blockId,
        },
        reason,
    );
}

/* ═══════════════════════════════════════════════════════════════════════
   Destination mapping
   ═══════════════════════════════════════════════════════════════════════ */

function kindOf(paymentMethod: string): DestinationKind {
    if (paymentMethod === 'momo-transfer') return 'mobileMoney';
    if (paymentMethod === 'bank-transfer') return 'bank';
    throw new PayoutError('INVALID_DESTINATION', 'That payment method cannot be paid out to.', {
        detail: `paymentMethod "${paymentMethod}" has no Kora destination kind. Kora serves bank and mobile money only.`,
    });
}

function destinationFor(
    pd: {
        accountNumber: string;
        bankCode: string | null;
        currency: string;
        /** The operator slug on a momo rail. Required by Kora's disburse. */
        scheme?: string | null;
    },
    kind: DestinationKind,
): PayoutDestination {
    if (kind === 'mobileMoney') {
        /**
         * MEASURED 17 Dec, on the first real KES disburse:
         *
         *   destination.mobile_money.mobile_number should only be
         *   12 characters, no less, no more
         *
         * So: country code plus the national number, digits only, and the
         * leading `+` is one character too many. `+254712196245` is 13 and
         * was refused; `254712196245` is 12. Ghana is the same shape —
         * 233 plus nine digits.
         *
         * This is the OPPOSITE of Nuvion, which accepted E.164 with the
         * plus and refused every form without it. Two providers, two
         * requirements, one stored value: the payment detail holds E.164
         * because that is the unambiguous form to keep, and each provider
         * is handed what it asks for at the point of the call. The Kora
         * client already does exactly this for /misc/mobile-money/resolve.
         *
         * ONLY the plus is removed. Nothing else is reshaped — no digits
         * added, dropped or reordered — because a wrong transformation
         * sends money to a different person's wallet, while a refusal is
         * only a refusal.
         */
        /**
         * The operator is REQUIRED and lives in `scheme`.
         *
         * Refused here rather than at Kora, because Kora's refusal is a 400
         * naming no field at all — it reads like a malformed envelope and
         * is actually a missing key. Several disburses were spent learning
         * that; the message below says it in one line.
         */
        if (!pd.scheme) {
            throw new PayoutError('INVALID_DESTINATION', 'That wallet has no network set.', {
                detail:
                    `scheme is null on the payment detail for ${pd.currency}. Kora's disburse `
                    + 'requires mobile_money.operator — the slug, e.g. safaricom-ke.',
            });
        }
        return {
            kind: 'mobileMoney',
            mobileNumber: pd.accountNumber.replace(/^\+/, ''),
            operator: pd.scheme,
        };
    }
    if (!pd.bankCode) {
        throw new PayoutError('INVALID_DESTINATION', 'That account has no bank set.', {
            detail: `bankCode is null on the payment detail for ${pd.currency}`,
        });
    }
    // Measured: NGN and ZAR bank destinations take { bank, account } and
    // nothing else — no names, no address. ZAR is the NGN shape, not the
    // ten-field USD one its validator also accepts.
    return { kind: 'bank', bank: pd.bankCode, account: pd.accountNumber };
}

function recipientName(
    beneficiary: { bank: unknown },
    pd: { accountName: string | null },
): string {
    const fromBank = (beneficiary.bank as { accountName?: string } | null)?.accountName;
    const name = pd.accountName ?? fromBank;
    if (!name) {
        throw new PayoutError('INVALID_DESTINATION', 'That recipient has no name on file.', {
            detail: 'Kora requires customer.name on disburse, and neither the payment detail nor the beneficiary carries one.',
        });
    }
    return name;
}

/**
 * The email on the disburse payload.
 *
 * Vyre-controlled on purpose: a fabricated `john.smith@gmail.com` can be a
 * real stranger's inbox and would send them another person's payment
 * notifications. The same reasoning as the Nuvion counterparty email, and
 * the same env var, so there is one answer to "where does provider mail go".
 */
function payoutCustomerEmail(): string {
    // Via config, not process.env — every other setting in this module reads
    // config.*, and a direct process.env read is invisible to anyone auditing
    // what this service needs to run.
    const template = config.payout.VYRE_PLACEHOLDER_EMAIL?.trim();

    /**
     * Now a safety net rather than the expected path.
     *
     * env.config defaults this to payouts+{id}@vyre.africa via `|| default`,
     * so an unset OR empty value both yield the default. The only way to
     * reach this branch is a whitespace-only value ("   "), which is truthy
     * for `||` and empty after trim.
     *
     * Kept anyway: that is a real way to misconfigure a service, an empty
     * customer.email would be rejected by Kora regardless, and failing with a
     * sentence that names the variable beats a provider 422 on a field nobody
     * will connect back to configuration.
     */
    if (!template) {
        throw new PayoutError('INVALID_REQUEST', 'Payouts are not fully configured.', {
            detail: 'VYRE_PLACEHOLDER_EMAIL is set to an empty value, and Kora requires customer.email on disburse.',
        });
    }
    return template.replace('{id}', 'payout');
}

function symbolFor(currency: string): string {
    return isCurrencyCode(currency) ? CURRENCIES[currency].symbol : '';
}
