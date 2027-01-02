// controllers/payout.controller.ts  (or src/payouts/http/payout.controller.ts)
//
// The Kora payout endpoints. Replaces /payouts/nuvion/*.
//
// Written to match nuvionPayout.controller.ts: a class with async methods, a
// default-exported instance, `req: Request & Record<string, any>` with
// `const { user } = req`, `{ success, msg }` bodies, `logger` from
// config/logger, and `return res.status(...)` throughout.
//
// ── Three conventions taken from your existing controllers ───────────
//
// 1. `msg`, NOT `message`. Every controller in this codebase uses `msg` and
//    the app reads it. A `message` field would render as undefined.
//
// 2. A resource belonging to another user is 404, never 403.
//    beneficiary.controller.ts says why: "Saying 'forbidden' would confirm
//    the id exists."
//
// 3. 422 for a payout refused on its merits, which is what initiatePayout
//    and initiateCryptoPayout both answer. Kept, and narrowed — see STATUS.
//
// ── One place this deliberately differs ──────────────────────────────
//
// The webhook answers 200 on every path, including failures. nuvionWebhook
// answers 400 on a missing event type and 500 on a throw. That is safe with
// Nuvion and wrong with Kora: Kora retries any non-200 periodically for 72
// hours, so a 500 on a delivery that will fail identically each time buys
// three days of the same failure.

import { Request, Response } from 'express';
import prisma from '../../config/prisma.client';
import logger from '../../config/logger';
import { PayoutError, isRetryable, type PayoutErrorCode } from '../core/errors';
import { listCorridors, liveCurrencies, providerFor } from '../core/routing';
import { confirmPayout } from '../service/payout.service';
import { createQuote } from '../service/payoutQuote.service';
import { handleKoraPayoutWebhook } from '../service/payoutWebhook.service';
import { handleYellowCardPayoutWebhook } from '../service/payoutWebhook.service';
import { KORA_SIGNATURE_HEADER } from '../providers/kora/webhook';
import type {
    ConfirmRequestBody,
    QuoteRequestBody,
    ResolveMobileMoneyRequestBody,
} from '../contract/payout.contract';


/* ═══════════════════════════════════════════════════════════════════════
   Error codes to HTTP
   ═══════════════════════════════════════════════════════════════════════ */

/**
 * Written out per code rather than defaulted, because the default is wrong
 * in both directions: a 500 on a user error invites a retry that cannot
 * work, and a 422 on our own outage tells the app the request was bad when
 * it was fine.
 *
 * 422 is your existing convention for a payout refused on its merits, so
 * that is where the caller-fixable failures land.
 */
const STATUS: Record<PayoutErrorCode, number> = {
    INVALID_REQUEST: 400,
    INVALID_DESTINATION: 422,
    NOT_FOUND_AT_PROVIDER: 404,

    /**
     * The customer's balance is short. THEIRS to fix, so 422 — the same
     * status blockNuvionPayout's failure already returns.
     */
    INSUFFICIENT_BALANCE: 422,

    /**
     * 409, not 422. The reference was already used, which means a previous
     * attempt may well have WORKED. "Conflict" says re-check; an
     * unprocessable-entity says fix it and send again, which is the one
     * thing that must not happen.
     */
    DUPLICATE_REFERENCE: 409,

    /**
     * Vyre's float is short — not the customer's balance, and nothing they
     * can act on. 503, matching getPayoutQuote's answer when there is no
     * active USD treasury.
     */
    INSUFFICIENT_FLOAT: 503,

    // Ours, every one. A customer cannot fix a missing API key.
    PROVIDER_CREDENTIALS: 503,
    PROVIDER_UNAUTHORIZED: 503,
    PROVIDER_NOT_ENTITLED: 503,
    PROVIDER_PATH: 503,
    PROVIDER_RATE_LIMIT: 503,
    PROVIDER_UNAVAILABLE: 503,
};

/**
 * `detail` is for the log, `msg` is for the customer.
 *
 * The detail strings in the payout services name internal state — which key
 * failed, which config entry is missing, what the provider returned. None of
 * that goes over the wire.
 */
function fail(res: Response, error: any, where: string) {
    if (error instanceof PayoutError) {
        /**
         * The STATUS[] table WINS for the PROVIDER_* family.
         *
         * Every PROVIDER_* code is mapped to 503 above on purpose, and that
         * mapping must not be overridable: a provider's own status is
         * meaningless as our answer, and one specific value is harmful. The
         * Kora client used to pass Kora's status as meta.httpStatus, so a
         * Kora 401 was answered as HTTP 401 — and the mobile client turns any
         * 401 into AUTH_ERROR and tells the user their session expired. It
         * had not; our egress IP was not on Kora's allowlist. The customer
         * was signed out for our infrastructure problem.
         */
        const status = error.code.startsWith('PROVIDER_')
            ? (STATUS[error.code] ?? 503)
            : (error.meta?.httpStatus ?? STATUS[error.code] ?? 500);

        /**
         * ⚠ EVERYTHING WORTH READING GOES IN THE MESSAGE STRING.
         *
         * config/logger's printf renders `message` and `stack` only, so a
         * second argument is silently dropped. This used to pass code,
         * status and detail as metadata, which meant a refused payout logged
         * the bare words "POST /payouts/quote refused" — the error code and
         * the detail, the two things that say WHY, both discarded.
         *
         * That cost hours on the Kora webhook, where the same mistake in the
         * catch block below made a failure unreadable. Interpolating is ugly
         * and it works.
         *
         * `detail` still never goes over the wire — it names internal state
         * (which key is missing, what the provider returned). Log only.
         */
        logger.warn(
            `${where} refused code=${error.code} status=${status}`
            + ` retryable=${isRetryable(error.code)}`
            + ` msg=${error.message}`
            + (error.meta?.detail ? ` detail=${error.meta.detail}` : ''),
        );

        return res.status(status).json({
            success: false,
            msg: error.message,
            code: error.code,
            retryable: isRetryable(error.code),
        });
    }

    // Same rule — the reason belongs in the message, not in an argument the
    // formatter throws away.
    const detail = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
    logger.error(
        `${where} threw: ${detail}`
        + (error?.code ? ` code=${error.code}` : '')
        + (error instanceof Error && error.stack ? `\n${error.stack}` : ''),
    );
    return res.status(500).json({ success: false, msg: 'Internal Server Error' });
}

class PayoutController {

    /* ═══════════════════════════════════════════════════════════════════
       POST /payouts/quote
       ═══════════════════════════════════════════════════════════════════ */

    /**
     * A rate and a total, binding for 120 seconds.
     *
     * Replaces POST /payouts/nuvion/quote. The response shape is different
     * and the app has to change with it — the old one returned `fxQuoteId`,
     * `amountTo`, `rate`, `expiresAt`, `validForSeconds` from a nested quote
     * object whose shape was never confirmed. This returns `quoteId`,
     * `destination.amount`, `rate.value`, `rate.basis`, the fee lines, and
     * `expiresAt` as an ISO string.
     *
     * `rate.basis` is new and it matters: Kora quotes local-per-USD in BOTH
     * directions, so a bare rate with no basis is how a four-orders-of-
     * magnitude error ships.
     */
    async getQuote(req: Request & Record<string, any>, res: Response) {
        const { user } = req;
        try {
            /**
             * Already validated AND normalised by validateBody(QuoteRequest)
             * on the route: the amount is a plain decimal string, the
             * currency is upper-cased, and the kind is one of two words.
             *
             * The hand-rolled checks that used to live here are gone — not
             * because they were wrong, but because the app needs the same
             * rules and a rule written twice is a rule that disagrees with
             * itself. They are now in payout.contract.ts, which both repos
             * share, with 45 vectors pinning the edges.
             */
            const { sendAmountUsd, destinationCurrency, destinationKind } = req.body as QuoteRequestBody;

            const quote = await createQuote({
                userId: user.id,
                sendAmountUsd,
                destinationCurrency,
                destinationKind,
            });

            return res.status(200).json({ success: true, quote });
        } catch (error: any) {
            return fail(res, error, 'POST /payouts/quote');
        }
    }

    /* ═══════════════════════════════════════════════════════════════════
       POST /payouts/confirm
       ═══════════════════════════════════════════════════════════════════ */

    /**
     * Spend the quote and send the money.
     *
     * PIN enforced via requireTransactionPin at the route level, same as
     * /payouts/nuvion and /payouts/nuvion/crypto. This is the only route
     * here that moves money.
     *
     * Carries NO amounts. Everything the customer agreed to is read back
     * from the stored quote, so neither a tampered body nor an app that has
     * drifted out of sync can change what is sent. That is a change from
     * initiateCryptoPayout, which took `amount` from the body.
     */
    async confirm(req: Request & Record<string, any>, res: Response) {
        const { user } = req;
        try {
            // Validated by validateBody(ConfirmRequest). strictObject there
            // is what refuses an `amount` or an `fxQuoteId` in this body —
            // the quote is the only source of truth for what was agreed, so
            // a second opinion in the payload is an error and not noise.
            const { quoteId, beneficiaryId, paymentDetailId, cryptoCurrencyId, narration } =
                req.body as ConfirmRequestBody;

            const result = await confirmPayout({
                userId: user.id,
                quoteId,
                beneficiaryId,
                // Named paymentDetailId on the wire to match
                // initiateCryptoPayout, and the fuller name internally.
                beneficiaryPaymentDetailId: paymentDetailId,
                // `cryptoCurrencyId` on the wire for the same reason. It is
                // the source wallet — a Currency row id — and it is required
                // rather than inferred: a user may hold both USDC and USDT,
                // and choosing for them is choosing which balance to drain.
                sourceCurrencyId: cryptoCurrencyId,
                // Already trimmed, stripped of control characters and
                // length-checked by the contract.
                narration,
            });

            /**
             * 202, not 200. The hold is placed and the work is queued; the
             * money has not moved and the webhook decides whether it does.
             *
             * initiateCryptoPayout answers 200 with status PENDING, which
             * reads as "done" to anyone writing against it.
             */
            return res.status(202).json({
                success: true,
                msg: 'Payout is being processed',
                transferRequestId: result.transferRequestId,
                status: 'PROCESSING',
                // Same three figures initiateCryptoPayout returns, so the
                // app is not left recomputing a total it was already shown.
                recipientAmount: result.recipientAmount,
                totalDebit: result.totalDebitUsd,
            });
        } catch (error: any) {
            return fail(res, error, 'POST /payouts/confirm');
        }
    }

    /* ═══════════════════════════════════════════════════════════════════
       GET /payouts/:id
       ═══════════════════════════════════════════════════════════════════ */

    /** Where one payout stands. Mirrors getPayoutStatus. */
    async getStatus(req: Request & Record<string, any>, res: Response) {
        const { user } = req;
        const { id } = req.params;
        try {
            const transferRequest = await prisma.transferRequest.findUnique({
                where: { id },
                include: { currency: true },
            });

            // 404 and not 403 for someone else's transfer — the convention
            // deleteBeneficiary states explicitly.
            if (!transferRequest || transferRequest.userId !== user.id) {
                return res.status(404).json({ success: false, msg: 'Transfer not found' });
            }

            // The destination lives on the quote, not the transfer: the
            // transfer's own currencyId is the SOURCE (USD), the same way
            // blockCryptoPayout sets it.
            const quote = await prisma.payoutQuote.findUnique({
                where: { transferRequestId: id },
                select: {
                    destinationCurrency: true,
                    destinationKind: true,
                    recipientAmount: true,
                    customerRate: true,
                },
            });

            return res.status(200).json({
                success: true,
                status: transferRequest.status,
                amount: transferRequest.amount,
                currency: transferRequest.currency?.ISO ?? transferRequest.currencyId,
                reference: transferRequest.reference,
                errorMessage: transferRequest.errorMessage,
                createdAt: transferRequest.createdAt,
                completedAt: transferRequest.completedAt,
                failedAt: transferRequest.failedAt,
                ...(quote
                    ? {
                        destinationCurrency: quote.destinationCurrency,
                        destinationKind: quote.destinationKind,
                        recipientAmount: quote.recipientAmount,
                        rate: quote.customerRate,
                    }
                    : {}),
            });
        } catch (error: any) {
            logger.error('Failed to get payout status:', error);
            return res.status(500).json({ success: false, msg: 'Internal Server Error' });
        }
    }

    /* ═══════════════════════════════════════════════════════════════════
       GET /payouts
       ═══════════════════════════════════════════════════════════════════ */

    /**
     * This user's Kora payouts. Mirrors listPayouts.
     *
     * Filtered on `payoutProvider: 'KORA'` rather than on type, because type
     * now includes MOBILE_MONEY and because listPayouts' own comment
     * explains what filtering on type alone caught: ordinary on-chain
     * withdrawals, which are CRYPTO too.
     */
    async list(req: Request & Record<string, any>, res: Response) {
        const { user } = req;
        try {
            const transfers = await prisma.transferRequest.findMany({
                where: { userId: user.id, payoutProvider: 'KORA' } as any,
                orderBy: { createdAt: 'desc' },
                take: 50,
                include: { currency: true },
            });

            return res.status(200).json({
                success: true,
                transfers: transfers.map((t: any) => ({
                    ...t,
                    currency: t.currency?.ISO ?? t.currencyId,
                })),
            });
        } catch (error: any) {
            logger.error('Failed to list payouts:', error);
            return res.status(500).json({ success: false, msg: 'Internal Server Error' });
        }
    }

    /* ═══════════════════════════════════════════════════════════════════
       GET /payouts/supported-currencies
       ═══════════════════════════════════════════════════════════════════ */

    /**
     * POST /payouts/resolve-mobile-money
     *
     * Who owns this wallet, according to the operator.
     *
     * ── WHY THIS IS NOT OPTIONAL POLISH ──────────────────────────────
     *
     * A momo payout cannot be recalled and the number has no checksum —
     * nothing about the digits proves whose they are. Until this existed
     * the app told users, in as many words, that no name check was
     * possible on mobile money, and asked them to confirm a number
     * instead. This replaces a warning with an answer.
     *
     * Reads only. No amount, no hold, no record written. Safe to call
     * whenever the number or the operator changes, which is exactly how the
     * client uses it.
     */
    async resolveMobileMoney(req: Request & Record<string, any>, res: Response) {
        const { operatorCode, phoneNumber, currency } =
            req.body as ResolveMobileMoneyRequestBody;

        try {
            // Throws INVALID_DESTINATION for a currency with no mobile money
            // corridor, which fail() turns into the right status and message.
            const provider = providerFor(currency, 'mobileMoney');

            if (!provider.resolveMobileMoney) {
                throw new PayoutError(
                    'INVALID_DESTINATION',
                    'Mobile money cannot be checked for this currency.',
                    { detail: `${provider.name} has no resolveMobileMoney for ${currency}` },
                );
            }

            const resolved = await provider.resolveMobileMoney({
                operatorCode,
                phoneNumber,
                currency,
            });

            return res.status(200).json({
                success: true,
                // `accountName` deliberately matches the bank name enquiry's
                // field, so the client has one shape to render whichever
                // rail it is on.
                accountName: resolved.accountName,
                operator: resolved.operator,
                operatorCode: resolved.operatorCode,
                phoneNumber: resolved.phoneNumber,
            });
        } catch (error: any) {
            /**
             * The number is NOT logged, here or in the failure path.
             *
             * A resolve failure's useful content is the operator and the
             * currency; the number adds nothing to a diagnosis and a log of
             * phone numbers paired with the names they resolve to is a
             * different kind of artefact than a log.
             */
            return fail(res, error, `resolveMobileMoney ${currency} operator=${operatorCode}`);
        }
    }

    /**
     * What can actually be paid out.
     *
     * ⚠️ `currencies: string[]` IS THE SHAPE THE APP READS, and it has to
     * stay a flat array of codes. payoutCurrencies.controller.ts records why:
     *
     *     useGlobalPayout.ts:56 → if (res.data?.currencies?.length)
     *                               supportedCurrencies.value = res.data.currencies
     *
     * An array of objects is still truthy and still has `.length`, so the
     * picker would render [object Object] rather than falling back. Anything
     * richer goes in a sibling field — `corridors` below — never in
     * `currencies`.
     *
     * Derived from the routing table, not a hand-written list. A currency is
     * payable exactly when it has a route, so a second list would be a second
     * statement of the same fact and would drift the first time one was
     * added — the same reasoning supportedPayoutCurrencies() gives.
     *
     * This is a narrower answer than the Nuvion endpoint gave, and
     * deliberately so: that one listed currencies with an active TREASURY,
     * which is the source side, so the destination picker was being fed the
     * wrong set.
     */
    async getSupportedCurrencies(_req: Request & Record<string, any>, res: Response) {
        try {
            const corridors = listCorridors({ scope: 'live' });

            return res.status(200).json({
                success: true,
                currencies: liveCurrencies(),
                // Additive. Per-corridor detail so the picker can show how
                // the money arrives, and whether the corridor has ever
                // actually carried a payout.
                corridors: corridors.map((c: any) => ({
                    currency: c.currency,
                    kind: c.kind,
                    provider: c.provider,
                    maxPerPayout: c.maxPerPayout ?? null,
                    // `false` means no payout has completed on this corridor
                    // yet — the fee is a family prior, not a measurement.
                    proven: c.proven,
                })),
            });
        } catch (error: any) {
            // The app swallows errors here and falls back to its hardcoded
            // list, so a failure is invisible on screen. Which is correct for
            // a money screen and exactly why it has to be loud in the log.
            logger.error('Failed to get supported currencies:', error);
            return res.status(500).json({ success: false, msg: 'Could not load supported currencies' });
        }
    }

    /* ═══════════════════════════════════════════════════════════════════
       POST /payouts/webhook/kora
       ═══════════════════════════════════════════════════════════════════ */

    /**
     * Kora's payout webhooks. UNAUTHENTICATED, and that is required.
     *
     * ── Four things here that are not negotiable ─────────────────────
     *
     * 1. NO AUTH MIDDLEWARE. Kora's documentation: "Make sure that the
     *    webhook URL is unauthenticated and publicly available." The
     *    signature is the authentication, and it is checked before anything
     *    is read.
     *
     * 2. NO RATE LIMITER. A 429 is a non-200, and Kora retries non-200s for
     *    72 hours — a limiter here multiplies load instead of shedding it.
     *
     * 3. ALWAYS 200. Even on failure. This is the one place that departs
     *    from nuvionWebhook, which answers 400 and 500; see the file header.
     *
     * 4. express.json() IS CORRECT, which is unusual for a webhook. Most
     *    signature schemes need the raw bytes. Kora's is an HMAC over
     *    `JSON.stringify(body.data)`, so the body must be PARSED before it
     *    can be verified at all — an express.raw() mount would have to parse
     *    it anyway.
     *
     * Unlike nuvionWebhook, the idempotency record is not written here: it
     * is written inside handleKoraPayoutWebhook, after the signature is
     * checked, because an unverified body must not be allowed to claim an
     * event id and block the real delivery.
     */
    /**
     * Yellow Card callbacks.
     *
     * Always answers 200. A webhook endpoint that returns an error to an
     * unauthenticated caller tells that caller something — whether a
     * reference exists, whether a body shape was understood — and a
     * provider that retries on non-200 would hammer us for a payload we
     * were never going to act on.
     *
     * The outcome is in the body for our own logs, not for the caller's
     * benefit.
     */
    async yellowcardWebhook(req: Request & Record<string, any>, res: Response) {
        try {
            const outcome = await handleYellowCardPayoutWebhook(req.body);
            logger.info(`Yellow Card payout webhook outcome=${outcome}`);
            return res.status(200).json({ received: true, outcome });
        } catch (error: any) {
            /**
             * handleYellowCardPayoutWebhook is written not to throw. If
             * it does, the delivery is lost — so it is logged loudly and
             * still acknowledged, because a retry would hit the same bug.
             */
            logger.error('[YELLOW CARD WEBHOOK] handler threw', { error: error?.message });
            return res.status(200).json({ received: true, outcome: 'FAILED' });
        }
    }

    async koraWebhook(req: Request & Record<string, any>, res: Response) {
        const signature = req.header(KORA_SIGNATURE_HEADER) ?? undefined;

        try {
            const outcome = await handleKoraPayoutWebhook(req.body, signature);
            logger.info(`Kora payout webhook outcome=${outcome}`);
            return res.status(200).json({ received: true, outcome });
        } catch (error: any) {
            /**
             * handleKoraPayoutWebhook is written not to throw. If it ever
             * does, the answer is still 200 — see point 3.
             *
             * ⚠ THE REASON MUST BE IN THE MESSAGE STRING.
             *
             * This was `logger.error('…threw, which it should not:', error)`,
             * and config/logger's printf renders `message` and `stack` only —
             * a second argument is dropped on the floor. So the one branch
             * that means "something unforeseen happened" logged a sentence
             * with no reason attached, and the three stage-specific lines
             * inside the handler never appear because none of them is
             * reached. A live delivery returned FAILED with both logs/error.log
             * and the pm2 output completely silent, and it cost several rounds
             * of guessing from the outside.
             *
             * src/payouts/core/log.ts exists for exactly this reason: clog
             * flattens metadata into the message. Interpolating by hand here
             * keeps this controller on config/logger like its neighbours
             * while still saying what happened.
             */
            const detail = error instanceof Error
                ? `${error.name}: ${error.message}`
                : String(error);
            logger.error(
                `[KORA WEBHOOK — HANDLER THREW] ${detail}`
                + (error?.code ? ` code=${error.code}` : '')
                + (error instanceof Error && error.stack ? `\n${error.stack}` : ''),
            );
            return res.status(200).json({ received: true, outcome: 'FAILED' });
        }
    }
}

export default new PayoutController();
