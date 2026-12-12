// src/cards/api/cards.routes.ts
//
// Registers onto the app's single flat router, rather than exporting one.
//
// ── Why not a mounted sub-router ─────────────────────────────────────
//
// `routes/index.ts` is one `Router()` with every path on it, and `/cards/` is
// already occupied: `/cards/contro/start`, `/cards/contro/status`,
// `/cards/contro/issue`, `/cards/contro/:cardId/fund` and
// `/cards/contro/:cardId/reveal` all live there from the previous card
// provider.
//
// `router.use('/cards', subRouter)` would put this router in front of all of
// them. Mine would not match their paths, so Express would fall through
// correctly — but only after running this router's auth middleware first, so
// every contro request would authenticate twice. Registering onto the same
// router avoids that entirely and keeps one readable list of paths in
// `routes/index.ts`, which is how the rest of this codebase works.
//
// ── Middleware comes in as arguments ─────────────────────────────────
//
// Not imported. Partly so this file does not depend on the shape of
// `../middleware`, and partly because one of these routes returns a card
// number — a registration function that cannot run without being handed auth
// is better than one that trusts the caller to remember.

import type { RequestHandler, Router } from 'express';
import clog from '../core/log';
import controller from './cards.controller';
import { validateBody } from '../../middleware/validateBody';
import {
    FundCardRequest,
    IssueCardRequest,
    RevealCardRequest,
    TerminateCardRequest,
    WithdrawCardRequest,
} from '../contract/cards.contract';

export interface CardRouteDeps {
    /** `requireAuthWithCORS()` — note it is CALLED to produce the handler. */
    requireAuthWithCORS: RequestHandler;
    /** `authMiddleware`, which attaches `req.user`. */
    authMiddleware: RequestHandler;

    /**
     * `requireTransactionPin`.
     *
     * Required, not optional, because this codebase already treats it as
     * mandatory for anything that moves money — `/wallet/bank_tranfer`,
     * `/payouts/nuvion`, and `/cards/contro/issue` and `/fund` all sit behind
     * it. Issuing a card debits the issuing float and funding one moves a
     * customer balance, so leaving it off here would make the new card
     * endpoints the only money-moving routes in the app without a PIN.
     */
    requireTransactionPin: RequestHandler;

    /**
     * `requireKycTier(n)`, already built.
     *
     * Required rather than optional, and that is a deliberate difference from
     * the rate limiters below.
     *
     * Issuing a card sends a person's verified legal name, date of birth,
     * document number, BVN and a photograph of their passport to a third
     * party. An unverified user has none of those on file, so the call would
     * fail anyway — but failing at Kora rather than at our own gate means the
     * attempt is made, logged there, and possibly billed.
     *
     * More to the point: `/wallet/create/:currencyId` in this codebase sits
     * behind `requireKycTier(2)`. A card is not a lesser instrument than a
     * wallet, and leaving the card routes ungated would make them the softest
     * entry point to the regulated part of the product.
     *
     * Which tier is the caller's decision — pass `requireKycTier(1)` if
     * identity verification is the bar, or `requireKycTier(2)` to match the
     * wallet. The identity tier is the minimum that makes the data available.
     */
    requireKycTier: RequestHandler;

    /**
     * A throttle for the reveal endpoint specifically.
     *
     * Worth its own limiter rather than a global one. Revealing a PAN is the
     * most abusable call in this surface: a stolen session enumerating it is
     * the difference between reading one card and harvesting every card the
     * account holds, while the legitimate rate is roughly "twice, while
     * typing it into a checkout".
     *
     * Optional so this can ship before a limiter exists — `parseRateLimiter`
     * in this codebase is the obvious model — but its absence is logged
     * loudly, because nothing breaks when it is missing and so it stays
     * missing.
     */
    revealLimiter?: RequestHandler;

    /**
     * Whether revealing a card number requires the transaction PIN.
     *
     * Defaults to TRUE, which is deliberately stricter than the existing
     * `/cards/contro/:cardId/reveal`, where it is absent. A PIN on reveal is
     * the difference between a stolen phone session showing someone's card
     * number and not. Set false only to match the old behaviour knowingly.
     */
    pinOnReveal?: boolean;
}

/**
 * Add the card routes to an existing router.
 *
 * Call it AFTER the `/cards/contro/*` block in `routes/index.ts`. Nothing
 * here collides with those paths today — they are all three or four segments
 * deep with a literal `contro` second segment, and these are one to three
 * deep with literals in the third — but Express matches top-down, and
 * registering after means a literal `contro` path always wins regardless of
 * what gets added here later.
 */
export function registerCardRoutes(router: Router, deps: CardRouteDeps): void {
    const { requireAuthWithCORS, authMiddleware, requireTransactionPin, requireKycTier } = deps;

    /** Signed in. Enough to READ your own cards. */
    const auth = [requireAuthWithCORS, authMiddleware];

    /**
     * Signed in AND verified. Required for anything that creates a card,
     * moves money, or reveals a number — all of which need a verified
     * identity to exist in the first place.
     *
     * Reads stay on `auth` on purpose: a user whose tier lapsed should still
     * be able to see the cards they already hold, and freeze them.
     */
    const verified = [...auth, requireKycTier];
    const pinned = [...verified, requireTransactionPin];

    if (!deps.revealLimiter) {
        clog.warn(
            'cards: POST /cards/:id/reveal has NO rate limiter. A stolen session can enumerate ' +
                'card numbers as fast as the network allows. Pass deps.revealLimiter.',
        );
    }

    /* ── Cardholder ────────────────────────────────────────────────── */

    /**
     * No body, and that is the security property.
     *
     * Every field comes from verified data — the user's Didit decision and
     * the columns written from it. Accepting a name or a document number from
     * the request would let a client submit an identity that is not the one
     * on the ID it was verified against, which is the whole thing identity
     * verification exists to prevent.
     *
     * Behind the PIN as well as the tier: it sends somebody's passport
     * photograph and BVN to a third party.
     */
    router.post('/cards/cardholder', ...pinned, controller.createCardholder.bind(controller));

    /* ── Reads ─────────────────────────────────────────────────────── */

    /**
     * Before `/cards/:id`, and this ordering is not cosmetic.
     *
     * Express matches top-down, so registered after, `/cards/config` would be
     * swallowed by `/cards/:id` with id = "config" and answer "card not
     * found" for a route that exists. This codebase has already paid for that
     * lesson once: the comment above `/payouts/nuvion/supported-currencies`
     * records it being unreachable for exactly this reason. Kora's own API has
     * the same bug — `/api/v1/cards/balance` answers "Card not found".
     */
    router.get('/cards/config', ...auth, controller.config.bind(controller));

    router.get('/cards', ...auth, controller.list.bind(controller));
    router.get('/cards/:id', ...auth, controller.get.bind(controller));
    router.get('/cards/:id/transactions', ...auth, controller.transactions.bind(controller));

    /* ── Reveal ────────────────────────────────────────────────────── */

    /**
     * POST, not GET, and not because it changes anything.
     *
     * A GET is the request written to proxy logs, kept in history, retried
     * automatically on a flaky connection and prefetched by anything trying to
     * be helpful. A response carrying a PAN must be none of those. The method
     * is the cheapest defence available, and the handler also sets
     * `Cache-Control: no-store`.
     */
    router.post(
        '/cards/:id/reveal',
        ...(deps.pinOnReveal === false ? verified : pinned),
        ...(deps.revealLimiter ? [deps.revealLimiter] : []),
        // An empty body, enforced. The card is in the path and the user is on
        // the session, so there is nothing legitimate to send — and this is
        // the endpoint that returns a PAN, so "nothing" is worth enforcing
        // here more than anywhere else in this file.
        validateBody(RevealCardRequest),
        controller.reveal.bind(controller),
    );

    /* ── Money ─────────────────────────────────────────────────────── */

    router.post('/cards', ...pinned, validateBody(IssueCardRequest), controller.issue.bind(controller));
    router.post('/cards/:id/fund', ...pinned, validateBody(FundCardRequest), controller.fund.bind(controller));
    router.post('/cards/:id/withdraw', ...pinned, validateBody(WithdrawCardRequest), controller.withdraw.bind(controller));

    /**
     * Terminate takes the PIN too.
     *
     * It is irreversible and it moves money — both providers return the
     * card's remaining balance to the issuing float — so it belongs with the
     * money routes rather than with freeze.
     */
    router.post('/cards/:id/terminate', ...pinned, validateBody(TerminateCardRequest), controller.terminate.bind(controller));

    /* ── State ─────────────────────────────────────────────────────── */

    /**
     * No PIN on freeze, on purpose.
     *
     * Freezing is the safety action. Somebody who thinks their card is
     * compromised should be able to stop it in one tap, and a PIN prompt
     * between them and that is a reason not to bother. It is reversible and
     * it moves no money, so the asymmetry with unfreeze is intentional.
     */
    /**
     * Freeze requires neither a PIN nor a current KYC tier.
     *
     * It is the safety action. Someone who thinks their card is compromised
     * must be able to stop it in one tap — and a user whose verification has
     * lapsed is exactly the person who should not be locked out of stopping
     * their own card. It is reversible and it moves no money.
     */
    router.post('/cards/:id/freeze', ...auth, controller.freeze.bind(controller));
    router.post('/cards/:id/unfreeze', ...pinned, controller.unfreeze.bind(controller));
}

/* ═══════════════════════════════════════════════════════════════════════
   Wiring it in — two places
   ═══════════════════════════════════════════════════════════════════════

   ── 1. routes/index.ts, one import and one call ──────────────────────

   import { registerCardRoutes } from '../cards/api/cards.routes';

   …and immediately AFTER the existing `/cards/contro/*` block:

   registerCardRoutes(router, {
       requireAuthWithCORS: requireAuthWithCORS(),   // called — it is a factory
       authMiddleware,
       requireTransactionPin,
       requireKycTier: requireKycTier(1),            // also a factory
       // revealLimiter: parseRateLimiter,           // see the note on deps
   });

   Both `requireAuthWithCORS` and `requireKycTier` are FACTORIES in this
   codebase and must be called. `requireKycTier(1)` is the identity tier —
   the minimum at which a verified name, date of birth and document number
   exist to send. Use `requireKycTier(2)` to match `/wallet/create`.

   Note `requireAuthWithCORS()` with the parentheses. Everywhere in
   routes/index.ts it appears as `requireAuthWithCORS()`, so it returns the
   handler rather than being one. Passed without them, every card route would
   receive a factory function as middleware and never call next().

   ── 2. The webhook: raw body in app.ts, route in routes/index.ts ─────

   Two lines in two files, following the pattern app.ts already uses for the
   other seven webhooks — the raw-body parser registered per path with
   `app.use`, and the route itself living with every other route.

   In app.ts, alongside its siblings and ABOVE `app.use(express.json(...))`:

       app.use('/api/v1/webhook/cards', express.raw({ type: '* / *', limit: '10mb' }));

   In routes/index.ts, next to the other webhook routes (no auth — the
   signature is the authentication):

       import { handleCardWebhook } from '../cards/webhook/handler';

       router.post('/webhook/cards/:provider', handleCardWebhook);

   Order is what matters. The raw bytes ARE the signed artefact: once
   `express.json()` has consumed the stream, re-serialising the parsed object
   does not reproduce them — key order, whitespace and number formatting all
   differ — so every signature check fails for a reason nobody finds quickly.
   The handler logs explicitly when `req.body` is not a Buffer, which is the
   symptom of getting this wrong.

   ⚠ `type: '* / *'` (without the spaces), NOT `'application/json'`.

   The other seven lines in app.ts use `'application/json'`, and that is fine
   for a provider known to send it. Here it is a gamble: `express.raw` ignores
   any request whose Content-Type does not match, so a delivery sent as
   `text/plain`, or with no Content-Type at all, arrives with an unparsed body
   and fails verification — looking exactly like a wrong secret. Kora's
   signing scheme is already the least certain part of this integration, so
   removing one way for it to appear broken is worth the divergence.

   ── The URLs, with the /api/v1 prefix ────────────────────────────────

   The router mounts at `/api/v1`, so the Kora dashboard webhook URL is:

       https://<your-host>/api/v1/webhook/cards/kora

   and the card endpoints are:

       GET    /api/v1/cards/config
       GET    /api/v1/cards
       GET    /api/v1/cards/:id
       GET    /api/v1/cards/:id/transactions
       POST   /api/v1/cards                       → 202
       POST   /api/v1/cards/:id/reveal
       POST   /api/v1/cards/:id/freeze | /unfreeze | /terminate
       POST   /api/v1/cards/:id/fund | /withdraw  → 202

   ── On the existing contro routes ────────────────────────────────────

   `/cards/contro/*` and `controController` sit outside this folder and keep
   working untouched. Worth knowing that `ProviderName` in core/types.ts
   already includes `'contro'`, so that implementation could become a fourth
   adapter later and collapse into `/cards/*` with the rest — but that is a
   migration with live cards attached, not a tidy-up, and nothing here depends
   on it happening.
   ══════════════════════════════════════════════════════════════════════ */