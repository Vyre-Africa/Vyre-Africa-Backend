/**
 * The KYC monthly cap, enforced where money actually leaves.
 *
 * ── what was wrong ───────────────────────────────────────────────────
 *
 * The cap had two halves and they were on different flows.
 *
 *   checkKycLimit()  — the ENFORCEMENT — appeared only in
 *                      order.controller.ts and anon.service.ts.
 *   trackKycUsage()  — the RECORDING  — appeared only in
 *                      event.service.ts, at four handlers.
 *
 * So orders were checked, offramps and funding were recorded, and NEITHER
 * covered a flow end to end. Every one of these had neither:
 *
 *   POST /wallet/blockchain_tranfer      crypto out
 *   POST /wallet/bank_tranfer            fiat out
 *   POST /wallet/vyre_tranfer            internal
 *   POST /payouts/*                      the whole module
 *   POST /cards/:id/fund                 card funding
 *
 * A user on the lowest tier could withdraw through any of them at any size,
 * and the amount never counted toward the cap that IS checked elsewhere.
 *
 * ── why a middleware and not a call in each controller ───────────────
 *
 * Transaction rows are created in 28 places across 8 files, so there is no
 * choke point downstream to hook. Scattering checkKycLimit into five
 * controllers is exactly how the sixth gets forgotten — which is how this
 * gap was made in the first place. One middleware, mounted on a route, is
 * visible in the route table where someone adding a route will see it.
 *
 * ── claim first, release on failure ──────────────────────────────────
 *
 * Usage is recorded BEFORE the handler runs, not after it succeeds.
 *
 * Recording after is what trackKycUsage does, fire-and-forget, and it
 * cannot make a cap hold: two concurrent withdrawals both read the same
 * remaining balance, both pass, and the user spends twice what is left.
 * Claiming first serialises them on the database.
 *
 * The cost is that a request which then fails has taken allowance it never
 * used, so `res.on('finish')` gives it back on any 4xx or 5xx. If the
 * process dies mid-request the claim stands — over-counting, which bounds
 * loss, rather than under-counting, which does not.
 */

import { Request, Response, NextFunction, RequestHandler } from 'express';
import prisma from '../config/prisma.client';
import config from '../config/env.config';
import logger from '../config/logger';
import {
    checkKycLimit, recordUsage, releaseUsage, toUsd, type KycTier,
} from '../services/kycLimits.service';

/**
 * Local currency units per USD, for converting a cap.
 *
 * ⚠️ This is for LIMITS, never for pricing. A rate 10% stale moves a
 *    $5,000 monthly cap by $500, which is tolerable; the same rate in a
 *    quote would be a mispriced trade, which is not. Nothing here may be
 *    reused for money.
 *
 * It exists because event.service.ts reaches for `order.price ?? 1` and a
 * fallback of 1 is not a rate — it values ₦50,000 at fifty thousand
 * dollars, blowing through any cap on the first transfer. A wrong rate
 * that fails CLOSED is survivable; the shape to avoid is a number that
 * looks plausible and is out by three orders of magnitude.
 *
 * Override per currency with KYC_RATE_<ISO>, e.g. KYC_RATE_NGN=1620.
 */
const FALLBACK_RATES: Record<string, number> = {
    NGN: 1550,
    GHS: 15,
    KES: 129,
    ZAR: 18,
};

function ratePerUsd(iso: string): number | null {
    const fromEnv = Number(process.env[`KYC_RATE_${iso.toUpperCase()}`]);
    if (Number.isFinite(fromEnv) && fromEnv > 0) return fromEnv;
    return FALLBACK_RATES[iso.toUpperCase()] ?? null;
}

export interface KycLimitOptions {
    /** Body field holding the amount. Default 'amount'. */
    amountField?: string;
    /** Body field holding the Currency row id. Default 'currencyId'. */
    currencyIdField?: string;
    /**
     * A fixed ISO, for routes whose body carries no currency at all —
     * card funding, for instance, which is denominated in USD.
     */
    assumeIso?: string;
    /** Appears in logs and in the refusal, so a 403 can be traced to a route. */
    context: string;
    /**
     * For routes whose body carries no amount at all.
     *
     * POST /payouts/confirm takes a quoteId and nothing else — the amount
     * lives on the PayoutQuote, as totalDebitUsd, already in dollars and
     * already including fees. Reading the body would find nothing to cap.
     *
     * Return null when the referenced thing does not exist; the request is
     * then refused rather than waved through, because an amount that cannot
     * be determined cannot be capped.
     */
    resolveUsd?: (req: Request & { user?: any }) => Promise<number | null>;
}

export function requireKycLimit(opts: KycLimitOptions): RequestHandler {
    const amountField = opts.amountField ?? 'amount';
    const currencyIdField = opts.currencyIdField ?? 'currencyId';

    return async function kycLimit(
        req: Request & { user?: any },
        res: Response,
        next: NextFunction,
    ) {
        try {
            const user = req.user;
            if (!user?.id) {
                // Every route this guards is behind authMiddleware. Reaching
                // here means the mounting order is wrong, and continuing
                // would apply no cap at all.
                logger.error('[kycLimit] no req.user — check middleware order', {
                    context: opts.context, path: req.path,
                });
                return res.status(401).json({ success: false, msg: 'Not authenticated' });
            }

            /**
             * The treasury is exempt.
             *
             * Admin_Id moves pooled funds — sweeps, liquidity, payouts on
             * behalf of users. That is not one person's monthly volume, and
             * counting it would exhaust a tier cap in a day and then block
             * the operations every user depends on.
             */
            if (user.id === config.Admin_Id) return next();

            /**
             * A route-supplied amount takes precedence over the body.
             *
             * Nothing after this needs a currency: a resolver returns
             * dollars, so there is no ISO to look up and no rate to get
             * wrong.
             */
            if (opts.resolveUsd) {
                const resolved = await opts.resolveUsd(req);
                if (resolved === null || !Number.isFinite(resolved) || resolved < 0) {
                    logger.error('[kycLimit] could not resolve an amount', {
                        context: opts.context, userId: user.id, resolved,
                    });
                    return res.status(400).json({
                        success: false,
                        msg: 'Could not determine the amount for this request.',
                    });
                }
                return await gate(resolved);
            }

            const rawAmount = Number(req.body?.[amountField]);
            if (!Number.isFinite(rawAmount) || rawAmount <= 0) {
                // Validators already check this; if one is missing, refusing
                // is better than recording NaN, which poisons the counter for
                // the rest of the month.
                return res.status(400).json({
                    success: false,
                    msg: 'A valid amount is required.',
                });
            }

            // ── what currency is this, really ────────────────────────
            // Assigned in BOTH branches, so it is a `string` below rather
            // than `string | undefined` carried through a conditional.
            let iso: string;
            if (opts.assumeIso) {
                iso = opts.assumeIso;
            } else {
                const currencyId = req.body?.[currencyIdField];
                if (!currencyId || typeof currencyId !== 'string') {
                    return res.status(400).json({
                        success: false,
                        msg: 'A currency is required.',
                    });
                }
                const currency = await prisma.currency.findUnique({
                    where: { id: currencyId },
                    select: { ISO: true },
                });
                if (!currency) {
                    return res.status(400).json({ success: false, msg: 'Unknown currency.' });
                }
                iso = currency.ISO;
            }

            /**
             * toUsd(), not a conversion of our own.
             *
             * It owns the list of things already denominated in dollars —
             * USD, USDC, USDT, PYUSD — and returns the amount untouched for
             * those, so no rate is involved and none can be wrong. Every
             * crypto currency this app offers is in that list, which is why
             * the rate table above is only ever reached by fiat.
             *
             * Writing the comparison here instead would have been a second
             * copy of that list, and the two would disagree the first time
             * one of them gained a currency.
             *
             * For anything else it returns amount / rate, and NaN when the
             * rate is missing — deliberately and visibly, per its own note.
             * That NaN is what the guard below is for.
             */
            const rate = ratePerUsd(iso);
            const amountUsd = toUsd({
                amount: rawAmount,
                currencyIso: iso,
                ratePerUsd: rate ?? Number.NaN,
            });

            if (!Number.isFinite(amountUsd) || amountUsd < 0) {
                /**
                 * Fail CLOSED on a currency we cannot price.
                 *
                 * The alternative is assuming a rate, and assuming 1 is what
                 * values ₦50,000 at fifty thousand dollars. A refusal names
                 * the missing configuration; a guess hides it until someone
                 * wonders why a tier cap emptied in an afternoon.
                 */
                logger.error('[kycLimit] cannot price this transfer', {
                    iso, rawAmount, rate, context: opts.context, userId: user.id,
                });
                return res.status(503).json({
                    success: false,
                    msg: `Transfers in ${iso} are temporarily unavailable. ` +
                         'Please try again shortly.',
                });
            }

            return await gate(amountUsd);

            // ── the cap, claim and release ───────────────────────────
            //
            // A closure rather than a second copy below the resolver branch:
            // the release hook and the refusal shape must be identical on
            // both paths, and two copies of that is how they stop being.
            async function gate(amountUsd: number) {
            const verdict = await checkKycLimit({
                userId: user.id,
                kycTier: user.kycTier as KycTier,
                tradeAmountUsd: amountUsd,
            });

            if (!verdict.allowed) {
                return res.status(403).json({
                    success: false,
                    msg: verdict.reason ?? 'Transaction limit exceeded',
                    code: 'KYC_LIMIT_EXCEEDED',
                    data: {
                        code: 'KYC_LIMIT_EXCEEDED',
                        kycTier: user.kycTier ?? 0,
                        remainingUsd: verdict.remainingUsd ?? null,
                        limitUsd: verdict.limitUsd ?? null,
                        usedUsd: verdict.usedUsd ?? null,
                        upgradeRequired: Number(user.kycTier ?? 0) < 3,
                    },
                });
            }

            /**
             * Claim it now, awaited.
             *
             * If this throws the request stops. That is the point: an
             * unrecorded transfer is an uncapped one, and the existing
             * trackKycUsage swallows exactly this failure into a
             * console.error, which is how usage silently under-counts.
             */
            await recordUsage({ userId: user.id, amountUsd });

            /**
             * Give it back if the handler fails.
             *
             * `finish` fires once the response is flushed. A 2xx keeps the
             * claim; anything from 400 up returns it. A process that dies
             * before flushing keeps the claim too — over-counting, which
             * bounds exposure, rather than under-counting, which does not.
             *
             * Not awaited and not allowed to throw: by this point the
             * response has already gone to the client.
             */
            res.on('finish', () => {
                if (res.statusCode >= 400) {
                    void releaseUsage({ userId: user.id, amountUsd }).catch((err) =>
                        logger.error('[kycLimit] failed to release a reservation', {
                            userId: user.id, amountUsd, context: opts.context,
                            status: res.statusCode, error: (err as Error)?.message,
                        }),
                    );
                }
            });

            if (verdict.flagForReview) {
                logger.warn('[kycLimit] transfer flagged for review', {
                    userId: user.id, amountUsd, context: opts.context,
                });
            }

            return next();
            }
        } catch (err) {
            /**
             * Fail CLOSED.
             *
             * A cap that waves things through when its own machinery breaks
             * is not a cap. Refusing a transfer is recoverable in a way that
             * an uncapped withdrawal is not.
             */
            logger.error('[kycLimit] refusing: the check itself failed', {
                context: opts.context, error: (err as Error)?.message,
            });
            return res.status(503).json({
                success: false,
                msg: 'Could not verify your transaction limit. Please try again shortly.',
            });
        }
    };
}
