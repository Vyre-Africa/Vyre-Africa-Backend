// src/cards/contract/cards.contract.ts
//
// ⚠️ DUPLICATED, BYTE FOR BYTE, IN THE MOBILE REPO AT
//    lib/vyre/contract/cards.contract.ts
//
// The same arrangement as payout.contract.ts: one description of what
// crosses the wire, both sides validating against it, and cards.vectors.json
// duplicated alongside so drift fails on whichever side did not change.
//
// ── This one deliberately matches EXISTING behaviour, not the ideal ──
//
// The payout contract refuses a JSON number for an amount. These schemas
// ACCEPT one, because `parseAmount` in cards.controller.ts already does:
//
//     typeof raw === 'number' ? String(raw) : typeof raw === 'string' ? raw.trim() : ''
//
// The mobile app sends strings (useCards.ts types `amount: string`), so
// tightening this would probably be safe — but "probably" is not good enough
// for a live endpoint with a web client this repo cannot see. Matching the
// current rule exactly means the contract is a description before it is a
// change, and tightening it later is one line plus a vector.
//
// It is bounded anyway: the eight-decimal cap rejects the float case that
// matters. `String(0.1 + 0.2)` is "0.30000000000000004" — seventeen decimals,
// refused.

import { z } from 'zod';

/* ═══════════════════════════════════════════════════════════════════════
   Primitives
   ═══════════════════════════════════════════════════════════════════════ */

/**
 * A card amount, as `parseAmount` has always read it.
 *
 * Accepts a string or a number, trims, and requires a plain decimal with at
 * most eight places. Returns a STRING, so everything downstream of the
 * boundary works in decimal strings whatever the client sent.
 */
export const cardAmount = z
    .union([z.string(), z.number()])
    .transform((raw) => (typeof raw === 'number' ? String(raw) : raw.trim()))
    .refine(
        (s) => /^\d+(\.\d{1,8})?$/.test(s),
        'Enter an amount as a plain number, for example 10 or 10.50.',
    )
    .refine((s) => Number(s) > 0, 'Enter an amount greater than zero.');

/** What the user calls the card. `parseLabel`'s rule, unchanged. */
export const cardLabel = z
    .string()
    .trim()
    .min(1, 'Give the card a name.')
    .max(40, 'That name is too long. Keep it under 40 characters.');

/**
 * An idempotency key the client generated.
 *
 * Optional, because the controller treats it as optional today. Bounded
 * because it reaches a provider: the mobile app's `idempotencyKey()` is
 * `${Date.now()}-${random}`, about 20 characters.
 */
export const idempotencyKey = z
    .string()
    .trim()
    .min(8, 'is too short to be unique')
    .max(100, 'is too long')
    .regex(/^[A-Za-z0-9_.:-]+$/, 'may only contain letters, digits and - _ . :');

/**
 * Why a card is being terminated. Free text, on its way to a provider.
 *
 * Control characters are stripped rather than rejected, and 300 matches the
 * controller's own `slice(0, 300)`.
 */
export const terminateReason = z
    .string()
    .transform((s) => s.replace(/[\u0000-\u001F\u007F]/g, ' ').trim())
    .refine((s) => s.length <= 300, 'must be 300 characters or fewer');

/* ═══════════════════════════════════════════════════════════════════════
   Requests
   ═══════════════════════════════════════════════════════════════════════ */

/**
 * POST /cards — issue one.
 *
 * `brand`, `type` and `currency` are passed through loosely because the
 * controller hands them to the provider, which is the thing that knows its
 * own enums. A closed list here would need updating in two repos every time
 * Kora adds a product, and a stale copy would refuse a card Kora would
 * happily issue.
 */
export const IssueCardRequest = z.strictObject({
    label: cardLabel,
    amount: cardAmount,
    brand: z.string().trim().min(1).max(32).optional(),
    type: z.string().trim().min(1).max(32).optional(),
    currency: z.string().trim().toUpperCase().regex(/^[A-Z]{3}$/).optional(),
});
export type IssueCardRequestBody = z.infer<typeof IssueCardRequest>;

/** POST /cards/:id/fund */
export const FundCardRequest = z.strictObject({
    amount: cardAmount,
    idempotencyKey: idempotencyKey.optional(),
});
export type FundCardRequestBody = z.infer<typeof FundCardRequest>;

/** POST /cards/:id/withdraw — same shape as fund, separate name on purpose. */
export const WithdrawCardRequest = z.strictObject({
    amount: cardAmount,
    idempotencyKey: idempotencyKey.optional(),
});
export type WithdrawCardRequestBody = z.infer<typeof WithdrawCardRequest>;

/** POST /cards/:id/terminate */
export const TerminateCardRequest = z.strictObject({
    reason: terminateReason.optional(),
});
export type TerminateCardRequestBody = z.infer<typeof TerminateCardRequest>;

/**
 * POST /cards/:id/reveal
 *
 * ── An empty body, and it stays empty ────────────────────────────────
 *
 * The card is in the path and the user is on the session. There is nothing
 * legitimate to send, so `strictObject({})` refuses anything at all — which
 * matters more here than anywhere else in this file, because this is the
 * endpoint that returns a PAN and the one with a rate limiter in front of it
 * for that reason.
 *
 * Nothing about the RESPONSE is described here on purpose. The PAN and CVV
 * must not be named in a schema that both repos share and that something
 * might later be tempted to log, cache or persist.
 */
export const RevealCardRequest = z.strictObject({});
export type RevealCardRequestBody = z.infer<typeof RevealCardRequest>;

/* ═══════════════════════════════════════════════════════════════════════
   The shared failure message
   ═══════════════════════════════════════════════════════════════════════ */

/**
 * The first problem, as a sentence.
 *
 * Identical in intent to payout.contract.ts's version. Duplicated rather
 * than imported across module boundaries so each contract stands alone and
 * can be copied into the app as one file.
 */
export function firstProblem(error: z.ZodError): string {
    const issue = error.issues[0];
    if (!issue) return 'That request could not be read';
    const where = issue.path.filter((p) => typeof p !== 'symbol').join('.');
    return where ? `${where} ${issue.message}` : issue.message;
}
