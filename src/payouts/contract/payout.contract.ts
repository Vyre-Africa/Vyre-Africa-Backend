// src/payouts/contract/payout.contract.ts
//
// ⚠️ THIS FILE IS DUPLICATED, BYTE FOR BYTE, IN THE MOBILE REPO AT
//    lib/vyre/contract/payout.contract.ts
//
// It is the one description of what crosses the wire for a payout, and both
// sides validate against it: the backend on the way in, the app on the way
// out AND on the way back. If the two copies drift, the payout breaks after
// the customer has entered their PIN, which is the worst place available.
//
// Drift is caught by payout.vectors.json, which is also duplicated and which
// each repo runs against its own copy. Change this file and the vectors
// together, in both repos, in the same commit.
//
// ── Why zod here when the backend uses express-validator ─────────────
//
// The 12 files in src/validators are express-validator and should stay that
// way; rewriting them buys nothing. What express-validator cannot do is run
// in a React Native app, and a rule that exists on only one side of the wire
// is the thing this file is for. So:
//
//   express-validator  everything already using it
//   this contract      anything the app and the server must agree on
//
// ── What the schemas deliberately do NOT encode ──────────────────────
//
// Business policy. The $20 minimum, the corridor ceilings, which currencies
// are switched on — none of that is here, because it changes without the
// wire format changing, and a floor encoded in two repos is a floor that
// gets raised in one of them. Shape here; policy in pricing.config,
// payouts.config and routing.ts, where the error messages are better anyway.

import { z } from 'zod';

/* ═══════════════════════════════════════════════════════════════════════
   Primitives
   ═══════════════════════════════════════════════════════════════════════ */

/**
 * A money amount, as a decimal string.
 *
 * A STRING and never a number, the whole way down. JSON numbers are IEEE
 * doubles; the backend's decimal layer works on strings precisely so that
 * 0.1 + 0.2 never becomes a customer's problem. Accepting a number here
 * would undo that at the one point where it is cheapest to get right.
 *
 * Rejects, deliberately:
 *   ""  "abc"  "-5"  "0"  "1e3"  "1,000"  " 30 "  "30."  ".5"  "00030"
 *
 * Six decimal places, because the amount is typed into a field whose
 * precision is the SOURCE wallet's — USDC and USDT are both 6 — and
 * truncating it here would silently send less than the user typed.
 *
 * Twelve integer digits caps a hostile payload without capping a real
 * transfer: a trillion dollars is not a transfer.
 */
export const decimalAmount = z
    .string()
    .regex(
        /^(?!0\d)\d{1,12}(\.\d{1,6})?$/,
        'must be a plain decimal amount, e.g. "30" or "30.50"',
    )
    .refine((s) => Number(s) > 0, 'must be greater than zero');

/**
 * An ISO 4217 code. SHAPE only — not a list.
 *
 * Enumerating the supported currencies here would mean a schema change in
 * two repositories every time a corridor is switched on, and a stale copy
 * would refuse a currency the backend serves perfectly well. Whether a
 * currency is live is routing.ts's answer, and it gives a far better message
 * than a schema can: "not a currency we pay out to" reads differently from
 * "temporarily unavailable" and from "coming soon".
 */
export const currencyCode = z
    .string()
    .trim()
    .toUpperCase()
    .regex(/^[A-Z]{3}$/, 'must be a three-letter currency code');

/**
 * How the money arrives. A CLOSED set, unlike the currency.
 *
 * Safe to enumerate because it is a property of what Kora's API accepts
 * rather than of what Vyre has switched on: the destination types are
 * bank_account, crypto and mobile_money, measured, and payouts serve two of
 * them. A new member here would mean a new kind of destination, which is a
 * code change on both sides anyway.
 */
export const destinationKind = z.enum(['bank', 'mobileMoney']);

/**
 * A database id.
 *
 * Loose on purpose: this codebase mixes cuid and uuid — PayoutQuote is
 * `@default(cuid())` while TransferRequest is `@default(uuid())` — so a
 * schema demanding either would reject half the real ids. Length and the
 * absence of whitespace is as much as can honestly be asserted.
 */
export const id = z
    .string()
    .trim()
    .min(8, 'is not a valid id')
    .max(64, 'is not a valid id')
    .regex(/^[A-Za-z0-9_-]+$/, 'is not a valid id');

/**
 * Free text the customer typed, on its way to a third party.
 *
 * Control characters are stripped rather than rejected: a pasted narration
 * can carry a newline and refusing the payout over it would be absurd, while
 * passing it to a provider's API unexamined is how a field ends up truncated
 * or a log line ends up forged. 120 matches the controller's own cap.
 */
export const narration = z
    .string()
    .transform((s) => s.replace(/[\u0000-\u001F\u007F]/g, ' ').trim())
    .refine((s) => s.length <= 120, 'must be 120 characters or fewer');

/* ═══════════════════════════════════════════════════════════════════════
   Requests — validated by the BACKEND on the way in
   ═══════════════════════════════════════════════════════════════════════ */

/**
 * POST /payouts/quote
 *
 * `strictObject`, so an unknown key is a 400 rather than silence. That is
 * the point of it: the previous quote took `beneficiaryId`, `paymentDetailId`
 * and `amount`, and an app still sending those would otherwise be quietly
 * quoted on a corridor it did not mean to ask about.
 */
export const QuoteRequest = z.strictObject({
    sendAmountUsd: decimalAmount,
    destinationCurrency: currencyCode,
    destinationKind,
});
/**
 * The TYPE is named apart from the schema on purpose.
 *
 * zod's usual idiom gives both the same name and leans on declaration
 * merging. It works, and it makes every read of `QuoteRequest` ambiguous
 * between the validator and the shape — and eslint's no-redeclare flags it
 * in both repos. `…Body` for the type, the bare name for the schema.
 */
export type QuoteRequestBody = z.infer<typeof QuoteRequest>;

/**
 * POST /payouts/resolve-mobile-money
 *
 * A name enquiry, not a payout. No amount, no reference, nothing stored.
 *
 * `operatorCode` is Kora's numeric mobileMoneyCode — '0004', '63907', '97'.
 * It is a string because the widths differ and the leading zeros matter: a
 * number would turn '0001' into 1 and resolve would refuse it.
 *
 * `phoneNumber` is digits with the country code. Measured 15 Dec: the
 * national form resolves nothing (AA024, no country to route by) and a
 * spaced number fails the /^[0-9]+$/ pattern with 422. A leading `+` is
 * accepted here and stripped before it reaches Kora.
 */
export const ResolveMobileMoneyRequest = z.strictObject({
    operatorCode: z.string().trim().min(1).max(12).regex(/^[0-9]+$/, 'Digits only.'),
    phoneNumber: z
        .string()
        .trim()
        .min(7)
        .max(20)
        .regex(/^\+?[0-9]+$/, 'Digits only, with the country code.'),
    // Kora documents no other currency on this endpoint, and refusing here
    // is a clearer answer than a provider error the user cannot act on.
    currency: z.enum(['GHS', 'KES']),
});
export type ResolveMobileMoneyRequestBody = z.infer<typeof ResolveMobileMoneyRequest>;

/**
 * POST /payouts/confirm
 *
 * NO AMOUNTS, and the schema is what enforces that. Everything the customer
 * agreed to is read back from the stored quote, so an `amount` in this body
 * could only be a second opinion about what they agreed to — and
 * `strictObject` refuses it instead of ignoring it.
 */
export const ConfirmRequest = z.strictObject({
    quoteId: id,
    beneficiaryId: id,
    paymentDetailId: id,
    /** The source wallet — a Currency row id, not an ISO code. */
    cryptoCurrencyId: id,
    narration: narration.optional(),
});
export type ConfirmRequestBody = z.infer<typeof ConfirmRequest>;

/* ═══════════════════════════════════════════════════════════════════════
   Responses — validated by the APP on the way back
   ═══════════════════════════════════════════════════════════════════════ */

/**
 * ── This half is the one that catches a real leak ─────────────────────
 *
 * A request schema stops a bad payload reaching the server, which the server
 * was going to reject anyway. A RESPONSE schema catches the server changing
 * shape underneath a shipped app — and that failure is silent: a renamed
 * field renders as `undefined NGN` on a confirmation screen, or a number
 * where a string was expected prints `[object Object]`. Nothing throws.
 *
 * Parsed on the app, so the quote is either the shape this file describes or
 * an error the user can see.
 */
export const QuoteLine = z.object({
    key: z.enum(['amount', 'network', 'vyre']),
    label: z.string().optional(),
    amountUsd: decimalAmount,
    confidence: z.enum(['measured', 'estimated']).optional(),
    note: z.string().optional(),
});

export const QuoteResponse = z.object({
    quoteId: id,
    source: z.object({ currency: currencyCode, amount: decimalAmount }),
    destination: z.object({
        currency: currencyCode,
        kind: destinationKind,
        amount: decimalAmount,
    }),
    rate: z.object({
        value: decimalAmount,
        /**
         * REQUIRED, not optional, and that is the point of validating the
         * response at all.
         *
         * Kora quotes the local currency per USD in BOTH directions — USD:KES
         * came back 129.16 and KES:USD 131.639185, two sides of one spread.
         * A rate with no stated basis is how 1,000 KES gets rendered as
         * $131,639. If the backend ever stops sending it, this fails loudly
         * instead of letting the screen guess.
         */
        basis: z.string().min(1),
    }),
    lines: z.array(QuoteLine),
    totalFeeUsd: decimalAmount,
    totalDebitUsd: decimalAmount,
    exact: z.boolean(),
    refundNote: z.string().optional(),
    expiresAt: z.string().refine(
        (s) => Number.isFinite(new Date(s).getTime()),
        'must be a parseable timestamp',
    ),
    proven: z.boolean().optional(),
});
export type QuoteResponseBody = z.infer<typeof QuoteResponse>;

/**
 * The 202 from a confirm.
 *
 * `transferRequestId` is required: it is how the app opens the payout
 * afterwards, and a success with no id is a success the user cannot follow.
 */
export const ConfirmResponse = z.object({
    transferRequestId: id,
    status: z.string().optional(),
    recipientAmount: decimalAmount.optional(),
    totalDebit: decimalAmount.optional(),
});
export type ConfirmResponseBody = z.infer<typeof ConfirmResponse>;

/* ═══════════════════════════════════════════════════════════════════════
   One shared failure shape
   ═══════════════════════════════════════════════════════════════════════ */

/**
 * The first problem, as a sentence a person could read.
 *
 * Deliberately ONE message rather than the whole issue list. Validation
 * failures in this codebase currently return `errors.array()` — a bare array
 * with no `msg` — while every controller returns `{ success, msg }` and the
 * app reads `data.msg`. So today a validation failure shows the app's
 * generic fallback instead of the actual reason. One sentence in the house
 * shape fixes that; the full list goes to the log.
 */
export function firstProblem(error: z.ZodError): string {
    const issue = error.issues[0];
    if (!issue) return 'That request could not be read';
    const where = issue.path.filter((p) => typeof p !== 'symbol').join('.');
    return where ? `${where} ${issue.message}` : issue.message;
}
