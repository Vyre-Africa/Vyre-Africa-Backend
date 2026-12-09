// src/cards/api/cards.controller.ts
//
// The HTTP surface. The only place a CardErrorCode becomes a status code.
//
// Everything below this file speaks Result<T>; everything above it speaks
// JSON. That translation happens once, in `fail()`, so no handler decides for
// itself what a BUSINESS_WALLET_SHORT should look like to a client — which is
// how two endpoints end up disagreeing about the same condition.
//
// Response shape follows the rest of the codebase: { success, msg, ...data }.
// With one addition — a machine-readable `code` on every failure, because the
// mobile app has to route on the reason and parsing `msg` is not a contract.

import { Request, Response } from 'express';
import clog from '../core/log';
import prisma from '../../config/prisma.client';
import type { CardErrorCode } from '../core/errors';
import type { Result } from '../core/errors';
import { activeProvider } from '../core/registry';
import config from '../../config/env.config';
import { cardholderRequirements } from '../service/cardholderIdentity';
import { cardService } from '../service/card.service';

/* ═══════════════════════════════════════════════════════════════════════
   Error translation
   ═══════════════════════════════════════════════════════════════════════ */

/**
 * One table, and the two entries worth arguing about are called out.
 *
 * ── UNAUTHENTICATED is 503, not 401 ───────────────────────────────────
 *
 * This code means KORA rejected OUR key. The user is perfectly well
 * authenticated. Returning 401 would be read by the mobile app's auth
 * interceptor as an expired session — so a mistyped provider key would log
 * every user out of the app, which is a far worse outage than cards being
 * briefly unavailable and a very confusing one to diagnose.
 *
 * ── CARDHOLDER_REQUIRED is 403, and the `code` is what matters ────────
 *
 * 428 Precondition Required is arguably the better status, but obscure
 * enough that proxies and client libraries treat it unpredictably. The app
 * routes on `code` regardless, so the status only has to be in the right
 * family.
 */
const STATUS: Record<CardErrorCode, number> = {
    INVALID_REQUEST: 400,
    INSUFFICIENT_FUNDS: 400,

    /**
     * ── 409, and deliberately NOT 403 ────────────────────────────────
     *
     * The mobile client turns any 401 OR 403 into `AUTH_ERROR`, which is
     * this repo's signed-out signal. These two cover the ordinary case of a
     * user who has not finished identity — most users, before they submit a
     * BVN — so a 403 here signs them out for tapping "Order my card".
     *
     * 409 is also the more honest code: nothing is forbidden, the account is
     * simply not in a state where a card can be issued yet. The client
     * branches on `code` and never on the status, so sharing 409 with the
     * limit and termination cases costs nothing.
     */
    KYC_REJECTED: 409,
    CARDHOLDER_REQUIRED: 409,

    CARD_NOT_FOUND: 404,

    CARD_LIMIT_REACHED: 409,
    CARD_TERMINATED: 409,
    ALREADY_EXISTS: 409,

    RATE_LIMITED: 429,

    // Ours to fix, not theirs to retry. All answer "briefly unavailable".
    UNAUTHENTICATED: 503,
    /**
     * 503, not 403.
     *
     * The user is not forbidden from anything — our ACCOUNT is not enabled
     * for card issuing. A 403 would say "you may not do this", which is both
     * untrue and unactionable for them; 503 says the feature is not
     * available, which is exactly the situation.
     */
    PROVIDER_NOT_ENTITLED: 503,
    BUSINESS_WALLET_SHORT: 503,
    PROVIDER_CAPACITY_REACHED: 503,
    PROVIDER_UNAVAILABLE: 503,

    UNKNOWN: 500,
};

/**
 * Turn a failed Result into a response.
 *
 * `providerMessage` never crosses this boundary. It exists for logs and can
 * contain provider ids, internal reasons and — on a card API — worse. The
 * user gets `message`, which adapters are required to keep safe.
 */
function fail(res: Response, error: { code: CardErrorCode; message: string; providerMessage?: string; retryable: boolean }, context: string) {
    const status = STATUS[error.code] ?? 500;

    // 5xx means something on our side needs attention; 4xx is ordinary.
    const log = status >= 500 ? clog.error : clog.warn;
    log(`cards[${context}] ${error.code}`, {
        status,
        providerMessage: error.providerMessage,
    });

    /**
     * ── Both `msg` and `message`, on purpose ─────────────────────────
     *
     * This codebase disagrees with itself about which key carries a failure
     * sentence: the controllers write `msg`, while the mobile client's
     * `vyreError()` reads `message` then `error` and falls back to axios's
     * "Request failed with status code 409" when it finds neither.
     *
     * Sending both costs one key and means every reader gets the sentence,
     * rather than this surface quietly being the one whose errors show as
     * a status code. Worth settling repo-wide; until then, duplicating here
     * is the version that cannot be wrong.
     */
    return res.status(status).json({
        success: false,
        msg: error.message,
        message: error.message,
        code: error.code,
        retryable: error.retryable,
    });
}

/** Keeps every handler's catch identical and its body out of the response. */
function crash(res: Response, context: string, e: unknown) {
    clog.error(`cards[${context}] threw`, { error: (e as Error)?.message });
    return res.status(500).json({
        success: false,
        msg: 'Internal Server Error',
        message: 'Internal Server Error',
        code: 'UNKNOWN',
    });
}

/* ═══════════════════════════════════════════════════════════════════════
   Input validation
   ═══════════════════════════════════════════════════════════════════════ */

/**
 * An amount, as a decimal STRING.
 *
 * Accepted as a string and kept as one all the way to the adapter, which is
 * the rule the domain sets: `Money.amount` is a string precisely so a float
 * never rounds a balance. A client sending a JSON number is tolerated — they
 * will — but it is converted here, once, at the edge.
 *
 * Rejects anything that is not a plain positive decimal. Not with a regex for
 * tidiness: `1e3`, `0x10`, `Infinity` and `1,000` all survive Number() in
 * ways that would reach a provider as something nobody typed.
 */
function parseAmount(raw: unknown): { ok: true; value: string } | { ok: false; msg: string } {
    const text = typeof raw === 'number' ? String(raw) : typeof raw === 'string' ? raw.trim() : '';

    if (!/^\d+(\.\d{1,8})?$/.test(text)) {
        return { ok: false, msg: 'Enter an amount as a plain number, for example 10 or 10.50.' };
    }
    if (Number(text) <= 0) {
        return { ok: false, msg: 'Enter an amount greater than zero.' };
    }

    return { ok: true, value: text };
}

function parseLabel(raw: unknown): { ok: true; value: string } | { ok: false; msg: string } {
    const text = typeof raw === 'string' ? raw.trim() : '';
    if (text.length < 1) return { ok: false, msg: 'Give the card a name.' };
    if (text.length > 40) return { ok: false, msg: 'That name is too long. Keep it under 40 characters.' };
    return { ok: true, value: text };
}

/* ═══════════════════════════════════════════════════════════════════════
   Controller
   ═══════════════════════════════════════════════════════════════════════ */

class CardsController {
    /**
     * POST /cards/cardholder
     *
     * Creates the provider-side identity from what Vyre already holds — the
     * user row plus a live fetch of their Didit decision. Takes no body: every
     * field comes from verified data, and accepting them from a request would
     * let a client submit a name that is not the one on the ID.
     *
     * 202, not 201. On some providers the cardholder is reviewed rather than
     * created outright, so an approval is not guaranteed by a successful call.
     */
    async createCardholder(req: Request & Record<string, any>, res: Response) {
        const { user } = req;
        try {
            const result = await cardService.createCardholderForUser(user.id);
            if (!result.ok) return fail(res, result.error, 'createCardholder');

            return res.status(202).json({
                success: true,
                msg: 'Your card profile is being set up',
                cardholderStatus: result.value.status,
            });
        } catch (e) {
            return crash(res, 'createCardholder', e);
        }
    }

    /**
     * GET /cards
     *
     * Our rows only. No provider call, so a list screen with four cards is
     * one query rather than four upstream requests on every open. Each row
     * carries `balanceSyncedAt` so the client can say how fresh it is instead
     * of implying certainty.
     */
    async list(req: Request & Record<string, any>, res: Response) {
        const { user } = req;
        try {
            const cards = await cardService.listCards(user.id);
            return res.status(200).json({ success: true, msg: 'Cards retrieved', cards });
        } catch (e) {
            return crash(res, 'list', e);
        }
    }

    /** GET /cards/:id */
    async get(req: Request & Record<string, any>, res: Response) {
        const { user } = req;
        try {
            const result = await cardService.getCard(user.id, String(req.params.id));
            if (!result.ok) return fail(res, result.error, 'get');
            return res.status(200).json({ success: true, msg: 'Card retrieved', card: result.value });
        } catch (e) {
            return crash(res, 'get', e);
        }
    }

    /**
     * POST /cards
     * { label, amount, currency?, brand?, type? }
     *
     * Returns 202, not 201.
     *
     * Both providers evaluated issue asynchronously: the card row is created
     * PENDING and the provider's own event promotes it. A 201 would tell the
     * client a card exists and is usable, and the first thing it would do is
     * try to show a card number that is not there yet.
     */
    async issue(req: Request & Record<string, any>, res: Response) {
        const { user } = req;
        try {
            const label = parseLabel(req.body?.label);
            if (!label.ok) {
                return res.status(400).json({ success: false, msg: label.msg, message: label.msg, code: 'INVALID_REQUEST' });
            }

            const amount = parseAmount(req.body?.amount);
            if (!amount.ok) {
                return res.status(400).json({ success: false, msg: amount.msg, message: amount.msg, code: 'INVALID_REQUEST' });
            }

            const brand = req.body?.brand;
            const type = req.body?.type;

            const result = await cardService.issueCard(user.id, {
                label: label.value,
                amount: amount.value,
                currency: typeof req.body?.currency === 'string' ? req.body.currency : undefined,
                brand: brand === 'VISA' || brand === 'MASTERCARD' || brand === 'VERVE' ? brand : undefined,
                type: type === 'VIRTUAL' || type === 'PHYSICAL' ? type : undefined,
            });

            if (!result.ok) return fail(res, result.error, 'issue');

            return res.status(202).json({
                success: true,
                msg: 'Your card is being set up',
                card: result.value,
            });
        } catch (e) {
            return crash(res, 'issue', e);
        }
    }

    /**
     * POST /cards/:id/reveal
     *
     * ── Why POST, and why this handler is shaped the way it is ────────
     *
     * POST rather than GET because a GET is the thing that gets logged by
     * proxies, retried by clients, kept in browser history and prefetched.
     * Nothing about this response may be stored anywhere.
     *
     * Read the rules on `CardSecrets` before touching this. The ordering is
     * deliberate: the audit line happens BEFORE the call, nothing is logged
     * after it, and the payload is handed straight to `res.json` without
     * being read, copied, counted or destructured. A `clog.info` placed
     * after the service call would put a PAN in scope of a frame that a
     * crash reporter captures.
     */
    async reveal(req: Request & Record<string, any>, res: Response) {
        const { user } = req;
        try {
            const result = await cardService.revealCard(user.id, String(req.params.id));
            if (!result.ok) return fail(res, result.error, 'reveal');

            /**
             * Belt and braces against anything between us and the phone
             * keeping a copy. `no-store` is the one that matters; the others
             * are for proxies that honour older directives.
             */
            res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, private');
            res.setHeader('Pragma', 'no-cache');
            res.setHeader('Expires', '0');
            res.setHeader('Surrogate-Control', 'no-store');

            return res.status(200).json({ success: true, msg: 'Card details', details: result.value });
        } catch (e) {
            // `result` is not in scope here, so the secrets cannot be in a
            // captured frame. That is the reason the try block is this small.
            return crash(res, 'reveal', e);
        }
    }

    /** POST /cards/:id/freeze */
    async freeze(req: Request & Record<string, any>, res: Response) {
        const { user } = req;
        try {
            const result = await cardService.freezeCard(user.id, String(req.params.id));
            if (!result.ok) return fail(res, result.error, 'freeze');
            return res.status(200).json({ success: true, msg: 'Card frozen', card: result.value });
        } catch (e) {
            return crash(res, 'freeze', e);
        }
    }

    /** POST /cards/:id/unfreeze */
    async unfreeze(req: Request & Record<string, any>, res: Response) {
        const { user } = req;
        try {
            const result = await cardService.unfreezeCard(user.id, String(req.params.id));
            if (!result.ok) return fail(res, result.error, 'unfreeze');
            return res.status(200).json({ success: true, msg: 'Card unfrozen', card: result.value });
        } catch (e) {
            return crash(res, 'unfreeze', e);
        }
    }

    /**
     * POST /cards/:id/terminate
     *
     * Irreversible, and it moves money — both providers return the remaining
     * balance to the issuing float. The client should confirm before calling;
     * there is no undo and no status that leads back out of TERMINATED.
     */
    async terminate(req: Request & Record<string, any>, res: Response) {
        const { user } = req;
        try {
            const reason = typeof req.body?.reason === 'string'
                ? req.body.reason.slice(0, 300).trim()
                : undefined;

            const result = await cardService.terminateCard(user.id, String(req.params.id), reason);
            if (!result.ok) return fail(res, result.error, 'terminate');
            return res.status(200).json({ success: true, msg: 'Card closed', card: result.value });
        } catch (e) {
            return crash(res, 'terminate', e);
        }
    }

    /**
     * POST /cards/:id/fund
     * { amount, idempotencyKey? }
     *
     * 202 again, and the balance is NOT returned. The funding event carries
     * the provider's own post-event figure; echoing a balance here would mean
     * the client shows a number that the webhook then contradicts a second
     * later.
     *
     * `idempotencyKey` is the client's to supply and REUSE on retry. Without
     * one, a top-up that times out and is retried funds the card twice — and
     * unlike a failed issuance there is nothing afterwards that makes the
     * second one obviously wrong.
     */
    async fund(req: Request & Record<string, any>, res: Response) {
        const { user } = req;
        try {
            const amount = parseAmount(req.body?.amount);
            if (!amount.ok) {
                return res.status(400).json({ success: false, msg: amount.msg, message: amount.msg, code: 'INVALID_REQUEST' });
            }

            const key = typeof req.body?.idempotencyKey === 'string' ? req.body.idempotencyKey : undefined;
            if (!key) {
                clog.warn('cards[fund] no idempotencyKey — a retry will fund twice', {
                    userId: user.id,
                });
            }

            const result = await cardService.topUp(user.id, String(req.params.id), amount.value, key);
            if (!result.ok) return fail(res, result.error, 'fund');

            return res.status(202).json({ success: true, msg: 'Top-up accepted' });
        } catch (e) {
            return crash(res, 'fund', e);
        }
    }

    /** POST /cards/:id/withdraw — { amount, idempotencyKey? } */
    async withdraw(req: Request & Record<string, any>, res: Response) {
        const { user } = req;
        try {
            const amount = parseAmount(req.body?.amount);
            if (!amount.ok) {
                return res.status(400).json({ success: false, msg: amount.msg, message: amount.msg, code: 'INVALID_REQUEST' });
            }

            const key = typeof req.body?.idempotencyKey === 'string' ? req.body.idempotencyKey : undefined;

            const result = await cardService.withdraw(user.id, String(req.params.id), amount.value, key);
            if (!result.ok) return fail(res, result.error, 'withdraw');

            return res.status(202).json({ success: true, msg: 'Withdrawal accepted' });
        } catch (e) {
            return crash(res, 'withdraw', e);
        }
    }

    /**
     * GET /cards/:id/transactions?limit=50&before=<iso>
     *
     * From our own table, built from the webhook stream — the only source
     * that works across providers. Cursor is `before` on `occurredAt` rather
     * than an offset, because a new event arriving between pages shifts every
     * offset and the client sees a row twice or not at all.
     */
    async transactions(req: Request & Record<string, any>, res: Response) {
        const { user } = req;
        try {
            const limitRaw = Number(req.query.limit);
            const limit = Number.isFinite(limitRaw) && limitRaw > 0 ? Math.min(limitRaw, 100) : 50;

            const beforeRaw = typeof req.query.before === 'string' ? new Date(req.query.before) : undefined;
            const before = beforeRaw && !Number.isNaN(beforeRaw.getTime()) ? beforeRaw : undefined;

            const result = await cardService.listTransactions(user.id, String(req.params.id), {
                limit,
                before,
            });
            if (!result.ok) return fail(res, result.error, 'transactions');

            const rows = result.value;

            return res.status(200).json({
                success: true,
                msg: 'Transactions retrieved',
                transactions: rows,
                // The cursor for the next page, or null at the end. Computed
                // here so the client never has to know the ordering.
                nextBefore: rows.length === limit ? rows[rows.length - 1].occurredAt : null,
            });
        } catch (e) {
            return crash(res, 'transactions', e);
        }
    }

    /**
     * GET /cards/config
     *
     * What this build can actually do, from the active provider's declared
     * capabilities — so the client hides a Freeze button rather than showing
     * one that returns "not available on your card".
     *
     * Capabilities are declared, not discovered, which is what makes this
     * honest: a provider that cannot label a card says so in its adapter
     * instead of being found out at a 404.
     */
    async config(req: Request & Record<string, any>, res: Response) {
        const { user } = req;
        try {
            const provider = activeProvider();
            const caps = provider.capabilities;

            const held = await prisma.card.count({
                where: { userId: user.id, status: { in: ['PENDING', 'ACTIVE', 'FROZEN'] } },
            });

            const cardholder = await prisma.cardProviderCustomer.findUnique({
                where: { userId_provider: { userId: user.id, provider: provider.name } },
                select: { status: true },
            });

            /**
             * ── What the user still has to do ────────────────────────
             *
             * Computed only when there is no cardholder yet, because that is
             * the only time it can change anything — and it costs a live
             * Didit fetch, which is not something a config endpoint should do
             * on every app open.
             *
             * This is what lets the app route correctly instead of showing an
             * issue button that fails. The common case is a real one: Kora
             * requires a BVN, most users have not submitted one, and
             * `/user/bvn/submit` already exists to collect it.
             *
             * `providerNeedsBvnForNg` is passed in rather than inferred from
             * the provider's name — a declared requirement, like the rest of
             * the capabilities, so adding a provider does not mean editing a
             * condition in a controller.
             */
            let requirements: { missing: string[]; canProceed: boolean } | null = null;

            if (!cardholder || cardholder.status !== 'APPROVED') {
                requirements = await cardholderRequirements(
                    user.id,
                    provider.capabilities.requiresBvnForNigeria === true,
                );
            }

            return res.status(200).json({
                success: true,
                msg: 'Card configuration',
                // Deliberately not the provider's name. The client has no
                // business branching on it, and shipping it invites exactly
                // the coupling this folder exists to prevent.
                capabilities: {
                    canFreeze: true,
                    canTerminate: caps.canTerminate,
                    canTopUp: caps.canTopUp,
                    canWithdraw: caps.canWithdraw,
                    canReveal: caps.canReveal,
                    canIssuePhysical: caps.canIssuePhysical,
                },
                // Everything the issue screen needs to decide what to show.
                cardholderStatus: cardholder?.status ?? 'NONE',
                cardsHeld: held,
                maxCards: Number(config.kora.MAX_CARDS_PER_USER ?? 3),

                /**
                 * Null once the cardholder is approved — there is nothing
                 * left to ask for. Non-null carries plain-language field
                 * names a screen can show directly.
                 */
                cardholderRequirements: requirements,
            });
        } catch (e) {
            return crash(res, 'config', e);
        }
    }
}

export default new CardsController();

/* ═══════════════════════════════════════════════════════════════════════
   The flow, end to end
   ═══════════════════════════════════════════════════════════════════════

   1. GET  /cards/config
         → cardholderStatus: "NONE", cardholderRequirements: { missing: [...] }
         The app shows what is outstanding. For a Nigerian user that is
         usually "your BVN", collected by the existing /user/bvn/submit.

   2. POST /cards/cardholder          (no body — everything comes from
                                       verified data)
         → 202, cardholderStatus: "APPROVED" | "PENDING"
         403 CARDHOLDER_REQUIRED with the missing fields named, if anything
         is still outstanding.

   3. POST /cards                     { label, amount }
         → 202 with a PENDING card. Issuance is asynchronous.

   4. the card.issued webhook promotes it to ACTIVE and fills in the BIN,
      last four and expiry. The app polls GET /cards or re-reads on focus.

   5. POST /cards/:id/reveal          PAN + CVV, no-store, rate limited

   The webhook lives in cards/webhook/handler.ts and mounts separately,
   because it needs express.raw() ahead of any global json parser.
   ══════════════════════════════════════════════════════════════════════ */