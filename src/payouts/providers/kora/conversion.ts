// src/payouts/providers/kora/conversion.ts
//
// Kora's currency conversion. Quote, execute, look up.
//
// ── Status of what is in here ───────────────────────────────────────
//
// Written from Kora's documentation, NOT yet measured. That distinction
// matters more than usual with this provider: their docs have been wrong
// three times already on the payout side — about where
// `address_information` nests, about `intermediary_routing_number` being
// required, and about `amount` being a number when a numeric string is
// what the API accepts.
//
// So every unverified assumption below is marked UNVERIFIED with what the
// probe should check. Nothing here should be trusted into production before
// `kora-payout-probe --convert` has been run from a whitelisted machine.
//
// ── Four endpoints ──────────────────────────────────────────────────
//
//   POST /api/v1/conversions/rates    quote. NON-MUTATING.
//   POST /api/v1/conversions/         execute. MOVES MONEY.
//   GET  /api/v1/conversions/:ref     one conversion
//   GET  /api/v1/conversions/         history, paged
//
// The split is the important part: the quote is free and repeatable, the
// execute is neither.

import {
    type ConversionQuote,
    type ConversionResult,
    type ConversionStatus,
    type Money,
} from '../../core/conversion';
import { PayoutError } from '../../core/errors';
import clog from '../../core/log';
import { dDiv, dMul } from '../../core/decimal';
import { CURRENCIES, isCurrencyCode } from '../../core/currencies';
import { koraRequest } from './client';

const RATES_PATH = '/api/v1/conversions/rates';

/**
 * The longest reference Kora accepts on a conversion. PROVEN-SAFE BOUND, not
 * the measured maximum.
 *
 * MEASURED 13 Dec, USD→NGN rates:
 *
 *     31 chars   200  rate returned
 *     50 chars   200  rate returned
 *     57 chars   400  "invalid request data"   <- no code, no field named
 *
 * The true limit is somewhere in 51..56 and has not been pinned. 50 is used
 * because it is proven rather than inferred; narrowing it buys nothing, since
 * every reference we generate is now around 30 characters.
 *
 * Worth knowing how this presents: a too-long reference is NOT a field
 * validation error. Kora answers a bare 400 with no `code` and no per-field
 * `data`, which is indistinguishable from a malformed body until you compare
 * a working request side by side.
 */
const REFERENCE_MAX_CHARS = 50;

function capReference(reference: string): string {
    const trimmed = reference.trim();
    if (trimmed.length <= REFERENCE_MAX_CHARS) return trimmed;

    const capped = trimmed.slice(0, REFERENCE_MAX_CHARS);
    clog.warn('Conversion reference truncated to Kora\'s accepted length', {
        from: trimmed.length,
        to: capped.length,
        // The reference is ours, not the recipient's — but the quote path has
        // embedded a user id in it before, so only the length is logged.
        max: REFERENCE_MAX_CHARS,
    });
    return capped;
}
const CONVERSIONS_PATH = '/api/v1/conversions';

/* ═══════════════════════════════════════════════════════════════════════
   Wire shapes
   ═══════════════════════════════════════════════════════════════════════ */

/**
 * The rate response's `data`.
 *
 * Documented as "reference, rate, expiry_in_seconds and other details" —
 * so the three named fields are the contract and everything else is
 * whatever Kora adds. Optional fields below are read defensively because
 * "and other details" is not a schema.
 */
interface KoraRateData {
    /**
     * UNVERIFIED: whether this ECHOES the reference we sent or is a new
     * value Kora minted.
     *
     * It decides whether we own the handle or merely receive it, and
     * therefore whether we can reconcile a timed-out execute against
     * something we recorded beforehand. Read from the response either way,
     * which is correct in both cases — but if Kora echoes ours, the service
     * layer can record it BEFORE calling and that is strictly safer.
     */
    reference?: string;
    rate?: number | string;
    expiry_in_seconds?: number | string;

    /** Sometimes present; never relied on. Computed locally instead. */
    amount?: number | string;
    converted_amount?: number | string;
    from_currency?: string;
    to_currency?: string;
}

/** The execute response's `data`. */
interface KoraConversionData {
    reference?: string;
    converted_amount?: number | string;
    exchange_rate?: number | string;
    status?: string;
    amount?: number | string;
    from_currency?: string;
    to_currency?: string;
    message?: string;
}

/* ═══════════════════════════════════════════════════════════════════════
   Coercion
   ═══════════════════════════════════════════════════════════════════════ */

/**
 * Whatever Kora sent, as a decimal string.
 *
 * Numbers are stringified rather than arithmetic'd. The card module's fee
 * handling learned this: a rate arriving as 1538.4615384615386 must be
 * carried as those digits and not rounded on the way through, because the
 * rounding decision belongs to whoever displays or reconciles it, not to
 * the transport.
 */
function decimal(value: unknown): string | null {
    if (typeof value === 'string' && value.trim()) return value.trim();
    if (typeof value === 'number' && Number.isFinite(value)) return String(value);
    return null;
}

function seconds(value: unknown): number | null {
    if (typeof value === 'number' && Number.isFinite(value)) return value;
    if (typeof value === 'string' && value.trim()) {
        const n = Number(value);
        return Number.isFinite(n) ? n : null;
    }
    return null;
}

function toConversionStatus(raw: unknown): ConversionStatus {
    const s = String(raw ?? '').toLowerCase();
    if (!s) {
        /**
         * No status field at all most likely means it completed — the
         * documented response names converted_amount and exchange_rate and
         * no status — but "probably succeeded" is not a thing to record
         * about money.
         *
         * UNKNOWN forces the caller to confirm rather than assume, and the
         * probe settles whether a status is actually returned.
         */
        return 'UNKNOWN';
    }
    if (['success', 'successful', 'completed', 'complete'].includes(s)) return 'SUCCESS';
    if (['processing', 'pending', 'in_progress'].includes(s)) return 'PROCESSING';
    if (['failed', 'failure', 'declined', 'reversed'].includes(s)) return 'FAILED';
    return 'UNKNOWN';
}

/* ═══════════════════════════════════════════════════════════════════════
   Quote
   ═══════════════════════════════════════════════════════════════════════ */

/**
 * What Kora would give us, and for how long. NON-MUTATING.
 *
 * Safe to call speculatively — to fill in a form, to check a corridor, to
 * re-quote after an expiry. That is also why the probe can exercise this
 * one for real while the execute call has to be kept inert.
 */
export interface QuoteOptions {
    /**
     * Our own reference for this quote. Worth passing.
     *
     * Kora's rate request takes a reference of ours and the rate response
     * returns one. If the response ECHOES what we sent, then supplying it
     * means we can write it to the ledger BEFORE calling — which is the
     * only thing that makes a timed-out execute recoverable, since the
     * execute call carries no idempotency key of its own.
     *
     * So the caller gets to choose it rather than having one generated here
     * where nothing can record it.
     */
    reference?: string;

    /**
     * Which key. MEASURED 9 Dec: the SECRET key, which is the default.
     *
     * Their code sample for this endpoint is a browser `fetch` with no
     * Authorization header at all, which looked like the shape of a call
     * meant for the publishable key — every `/api/v1/misc/*` endpoint wants
     * the public one and rejects the secret. It was a false signal: the
     * sample is simply incomplete, and `/conversions/` behaves like the
     * rest of the non-misc API.
     *
     * The public key is refused here with 403 "invalid authorization key".
     * The override stays only so a future endpoint in this family can use
     * it without another argument.
     */
    auth?: 'secret' | 'public';

    /**
     * Send `amount` as a JSON number instead of a decimal string.
     * MEASURED 9 Dec: a decimal STRING is accepted, which is the default.
     *
     * Their docs type it `number` and their sample sends `10`. Disburse is
     * documented the same way and also accepts a numeric string, so that
     * made two endpoints where the documented type was not the constraint.
     *
     * A string cannot lose precision in transit, so it stays. The override
     * is kept for the day Kora tightens this, not because it is expected.
     */
    amountAsNumber?: boolean;
}

export async function quoteConversion(
    from: Money,
    toCurrency: string,
    opts: QuoteOptions = {},
): Promise<ConversionQuote> {
    const fromCurrency = from.currency.toUpperCase();
    const to = toCurrency.toUpperCase();

    if (fromCurrency === to) {
        /**
         * Caught locally. Kora may well accept it and return a rate of 1,
         * which would be a conversion that costs a round trip and achieves
         * nothing — and more importantly would let a bug upstream silently
         * "convert" NGN to NGN all day without anyone noticing.
         */
        throw new PayoutError('INVALID_REQUEST', `Cannot convert ${fromCurrency} to itself.`);
    }

    if (!decimal(from.amount)) {
        throw new PayoutError('INVALID_REQUEST', `The amount to convert must be a decimal value, got "${from.amount}".`);
    }

    /**
     * Both defaults below are measured rather than assumed — secret key,
     * string amount, confirmed against the live API on 9 Dec from a
     * whitelisted address. See QuoteOptions for what each one ruled out.
     */
    const data = await koraRequest<KoraRateData>({
        method: 'POST',
        path: RATES_PATH,
        auth: opts.auth ?? 'secret',
        operation: 'quoteConversion',
        body: {
            from_currency: fromCurrency,
            to_currency: to,
            amount: opts.amountAsNumber ? Number(from.amount) : from.amount,
            /**
             * Documented as "a string to reference this user... a customer
             * ID, a session ID, or similar". So it is OURS to choose and is
             * for reconciliation, not idempotency — a rate quote moves no
             * money, so there is nothing to make idempotent.
             *
             * ⚠ LENGTH-CAPPED. Kora rejects a long reference with 400
             * "invalid request data" — no field named, no code, nothing
             * actionable. MEASURED 13 Dec: 31 and 50 characters accepted,
             * 57 refused. The quote path sent 57 (a 32-character Clerk user
             * id inside the string) and every quote from the app failed while
             * the identical call from a script succeeded.
             *
             * Capped here as well as fixed at the caller, so no future caller
             * can reintroduce it. Truncation is safe: the service uses the
             * reference Kora ECHOES back, not the one it sent, so a shortened
             * handle still reconciles.
             */
            reference: capReference(opts.reference ?? `vyre-rate-${Date.now()}`),
        },
    });

    const rate = decimal(data.rate);
    const expiry = seconds(data.expiry_in_seconds);
    const rateReference = typeof data.reference === 'string' ? data.reference.trim() : '';

    /**
     * ── Each of these three is fatal, and separately ──────────────────
     *
     * A quote without a rate cannot be shown. One without a reference
     * cannot be executed. One without an expiry cannot be checked before
     * executing, which would mean executing a possibly-dead rate and
     * reading the failure — on a call that moves money.
     *
     * So this does not fall back to a default expiry. A guessed 30 seconds
     * that is really 10 would produce intermittent failures that look like
     * a Kora problem.
     */
    if (!rateReference) {
        throw new PayoutError('PROVIDER_PATH', 'Kora returned a conversion rate with no reference to execute against.', {
            detail: `data keys: ${Object.keys(data).join(', ') || 'none'}`,
        });
    }
    if (!rate) {
        throw new PayoutError('PROVIDER_PATH', 'Kora returned a conversion quote with no rate.', {
            detail: `data keys: ${Object.keys(data).join(', ') || 'none'}`,
        });
    }
    /**
     * MEASURED 9 Dec: Kora returns expiry_in_seconds = 30 on USD->NGN.
     *
     * Thirty seconds is short enough to shape the product. It is about as
     * long as reading a confirmation screen takes, so a rate shown while
     * the user is still typing an amount will usually be dead by the time
     * they tap. Two consequences:
     *
     *   · fetch the Kora rate AT confirmation, not on the amount screen
     *   · Vyre's own quote TTL has to be longer than Kora's, which means
     *     Vyre carries the gap and the margin pays for it. The margin is a
     *     risk budget, not a pricing preference.
     *
     * Not hardcoded anywhere — read from the response every time, because a
     * guessed 30 that is really 10 produces intermittent failures that look
     * like a Kora fault.
     */
    if (expiry === null) {
        throw new PayoutError('PROVIDER_PATH', 'Kora returned a conversion rate with no expiry_in_seconds.', {
            detail: `data keys: ${Object.keys(data).join(', ') || 'none'}`,
        });
    }

    /**
     * What arrives. Computed, direction-aware, and an ESTIMATE.
     *
     * ── The rate response carries no converted_amount ────────────────
     *
     * Measured 10 Dec across all five live pairs: the rate call returns
     * `rate` and `expiry_in_seconds` and no amount at all. So this has to
     * be computed, and computing it wrong is expensive.
     *
     * ── The basis, and it is NOT destination-per-source ──────────────
     *
     *     USD:KES   129.16035     KES per USD
     *     KES:USD   131.639185    KES per USD   <- the SAME basis
     *
     * Those are two sides of one spread, ~1.9% apart. The rate is always
     * LOCAL CURRENCY PER USD, whichever way the conversion runs. So:
     *
     *     USD -> local    destination = amount x rate
     *     local -> USD    destination = amount / rate
     *
     * A single `amount x rate` would have read 1000 KES as $131,639.
     *
     * ── Checked against both real conversions, exact on both ────────
     *
     *     1.00 USD  @ 1482.3981  ->  1482.39 NGN   (API, 9 Dec)
     *     20000 NGN @ 1448.1690  ->    13.81 USD   (dashboard, 28 Nov)
     *
     * Truncating to the minor unit reproduces Kora to the cent in both
     * directions. An earlier version of this note claimed the two rounded
     * differently and called the result an estimate — that was arithmetic
     * error on my part: 20000/1448.1690 is 13.8109, not 13.8091, so it
     * truncates to 13.81 like the other one.
     *
     * Still not a guarantee. Two samples, and the published rate may be a
     * rounded view of a more precise internal one, so a minor-unit
     * difference remains possible. The margin absorbs that, and the
     * authoritative credited figure is `converted_amount` on the EXECUTE
     * response, which is present there even though the rate call omits it.
     */
    const converted = estimateConverted({ amount: from.amount, currency: fromCurrency }, to, rate);

    return {
        rateReference,
        rate,
        from: { amount: from.amount, currency: fromCurrency },
        to: { amount: converted, currency: to },
        expiresInSeconds: expiry,
        // Locally computed: a duration plus our clock, rather than
        // reconciling a provider timestamp's timezone.
        expiresAt: new Date(Date.now() + expiry * 1000),
    };
}

/**
 * What the destination side receives, given a local-per-USD rate.
 *
 * Rounds DOWN to the destination currency's minor unit, matching both
 * pricing.quoteFromSource and Kora's observed USD->NGN behaviour. Rounding
 * up would promise a fraction that may not arrive.
 */
function estimateConverted(from: Money, toCurrency: string, rate: string): string {
    const decimals = isCurrencyCode(toCurrency) ? CURRENCIES[toCurrency].decimals : 2;

    if (from.currency === 'USD') return dDiv(dMul(from.amount, rate), '1', decimals, 'down');
    if (toCurrency === 'USD') return dDiv(from.amount, rate, decimals, 'down');

    /**
     * Neither side is USD, so the rate's basis is unknown.
     *
     * Every pair measured has USD on one side, and Kora's conversion looks
     * USD-centric. A GHS->KES rate could be quoted either way round and
     * guessing would be a four-order-of-magnitude error, so this refuses
     * rather than picks.
     */
    throw new PayoutError(
        'INVALID_REQUEST',
        `Cannot determine the rate basis for ${from.currency} to ${toCurrency}: neither side is USD.`,
        {
            detail:
                'Kora quotes local currency per USD. A pair with USD on neither side has an ' +
                'undetermined basis and has never been measured. Convert via USD in two steps, ' +
                'or probe the pair before trusting a rate.',
        },
    );
}

/**
 * Decimal multiply via integers.
 *
 * No longer used by quoteConversion — see the note there on why the rate
 * must not be multiplied. Kept because it is correct, tested, and the next
 * caller that genuinely knows its rate's basis will want it.
 *
 *
 * Not Number(a) * Number(b): 0.1 × 3 is 0.30000000000000004 in binary
 * floating point, and a figure shown to a user converting their money
 * should not have that in it. Still only a fallback — Kora's own
 * converted_amount wins whenever it is present.
 */
export function decimalMultiply(a: string, b: string): string {
    const [ai, af = ''] = a.split('.');
    const [bi, bf = ''] = b.split('.');
    const scale = af.length + bf.length;
    const product = BigInt(`${ai}${af}` || '0') * BigInt(`${bi}${bf}` || '0');

    if (scale === 0) return product.toString();

    const digits = product.toString().padStart(scale + 1, '0');
    const whole = digits.slice(0, digits.length - scale);
    const frac = digits.slice(digits.length - scale).replace(/0+$/, '');
    return frac ? `${whole}.${frac}` : whole;
}

/* ═══════════════════════════════════════════════════════════════════════
   Execute
   ═══════════════════════════════════════════════════════════════════════ */

/**
 * Move the money. MUTATING, and NOT safely retryable.
 *
 * ── Read this before calling it from anywhere ─────────────────────────
 *
 * Kora's execute body is rate_reference, amount, from_currency,
 * to_currency, customer_name, customer_email, narration. There is NO
 * reference of our own in it — no idempotency key we control.
 *
 * So a request that times out may have converted. Resending it may convert
 * twice, and a double conversion is quieter than a double payout: there is
 * no recipient to call and complain, it surfaces weeks later as a balance
 * nobody can account for.
 *
 * This function therefore never retries, and a caller must treat a timeout
 * as UNKNOWN and reconcile with `fetchConversion()` rather than resend.
 *
 * Whether re-posting the same rate_reference is refused — which would make
 * ── MEASURED 10 Dec: the schema, and what it refuses ─────────────────
 *
 * An empty body returns exactly four required fields:
 *
 *     amount, to_currency, rate_reference, customer_name
 *
 * And `reference` comes back "is not allowed". So an idempotency key of our
 * own CANNOT be added to this call — it was worth asking, and the answer is
 * no.
 *
 * That makes `rate_reference` the only handle, and it is survivable only
 * because Kora echoes the reference we chose on the rate call. Record it
 * before calling; that is the whole recovery story.
 *
 * Whether re-posting a USED rate_reference is refused is still open. A
 * single-use quote would make this idempotent by construction, and the only
 * way to find out is a second execute on a spent reference — worth doing
 * deliberately once rather than discovering during an incident.
 *
 * ── One probe result to IGNORE ───────────────────────────────────────
 *
 * The same 422 also said `from_currency is not allowed`. Do not act on it.
 * A live conversion sent from_currency "USD" and succeeded, so the field is
 * accepted. The probe had set to_currency to XTS, and this API drops
 * conditional fields out of the schema when the currency is invalid — the
 * behaviour already documented for disburse's destination sub-schemas. A
 * call that moved money outranks a 422 from a deliberately broken one.
 */
export async function executeConversion(
    quote: ConversionQuote,
    customer: { name: string; email?: string },
    narration?: string,
): Promise<ConversionResult> {
    if (!quote.rateReference) {
        throw new PayoutError('INVALID_REQUEST', 'Cannot execute a conversion without a rate reference.');
    }

    /**
     * ── Expiry is checked HERE, not left to Kora ──────────────────────
     *
     * An expired rate is a round trip on a money-moving endpoint to learn
     * something we already knew, and — worse — a stale quote whose expiry
     * Kora has decided to honour loosely would convert at a rate the user
     * was not shown.
     *
     * No grace window. A quote that has run out is re-quoted, which costs
     * one free non-mutating call.
     */
    if (quote.expiresAt.getTime() <= Date.now()) {
        throw new PayoutError(
            'INVALID_REQUEST',
            'This exchange rate has expired. Fetch a fresh rate and try again.',
            {
                detail:
                    `rate ${quote.rate} for ${quote.from.currency}->${quote.to.currency} ` +
                    `expired at ${quote.expiresAt.toISOString()}`,
            },
        );
    }

    clog.info('Executing currency conversion', {
        rateReference: quote.rateReference,
        from: quote.from.currency,
        to: quote.to.currency,
        amount: quote.from.amount,
        rate: quote.rate,
        expiresInMs: quote.expiresAt.getTime() - Date.now(),
    });

    const data = await koraRequest<KoraConversionData>({
        method: 'POST',
        path: `${CONVERSIONS_PATH}/`,
        auth: 'secret',
        operation: 'executeConversion',
        body: {
            rate_reference: quote.rateReference,
            amount: quote.from.amount,
            from_currency: quote.from.currency,
            to_currency: quote.to.currency,
            customer_name: customer.name,
            ...(customer.email ? { customer_email: customer.email } : {}),
            ...(narration ? { narration } : {}),
        },
    });

    return fromWire(data, quote.from, quote.to.currency);
}

function fromWire(data: KoraConversionData, from: Money, toCurrency: string): ConversionResult {
    return {
        reference: typeof data.reference === 'string' ? data.reference : null,
        status: toConversionStatus(data.status),
        convertedAmount: decimal(data.converted_amount),
        rate: decimal(data.exchange_rate),
        from,
        toCurrency,
        message: typeof data.message === 'string' ? data.message : null,
    };
}

/* ═══════════════════════════════════════════════════════════════════════
   Look up
   ═══════════════════════════════════════════════════════════════════════ */

/**
 * One conversion, or null when Kora has no record of that reference.
 *
 * The reconciliation path for a timed-out execute, so the absence has to
 * be a DEFINITE absence: a 404 means no such conversion, and anything else
 * throws. A 401 is not evidence that a conversion did not happen, and
 * treating it as one is how a converted balance gets converted again.
 *
 * UNVERIFIED which reference this takes — the rate's, or one minted by the
 * execute response. The payout side had exactly this confusion: a status
 * path was claimed to take Kora's id, from a single 404 observed before any
 * transfer existed, when it in fact takes ours. The probe checks both.
 */
export async function fetchConversion(reference: string): Promise<ConversionResult | null> {
    try {
        const data = await koraRequest<KoraConversionData>({
            method: 'GET',
            path: `${CONVERSIONS_PATH}/${encodeURIComponent(reference)}`,
            auth: 'secret',
            operation: 'fetchConversion',
        });

        return fromWire(
            data,
            {
                amount: decimal(data.amount) ?? '0',
                currency: (data.from_currency ?? '').toUpperCase(),
            },
            (data.to_currency ?? '').toUpperCase(),
        );
    } catch (e) {
        if (e instanceof PayoutError && e.code === 'NOT_FOUND_AT_PROVIDER') return null;
        throw e;
    }
}

/**
 * Conversion history, paged.
 *
 * Returned as `unknown` on purpose: the documented shape is
 * `data.history` as "a list of balance history records", which does not
 * describe the records. Typing it from that sentence would be inventing a
 * contract. The probe prints a real page and the type comes from that.
 */
export function listConversions(opts: { page?: number; limit?: number; dateFrom?: string; dateTo?: string } = {}): Promise<unknown> {
    const q = new URLSearchParams();
    q.set('page', String(opts.page ?? 1));
    q.set('limit', String(opts.limit ?? 10));
    if (opts.dateFrom) q.set('date_from', opts.dateFrom);
    if (opts.dateTo) q.set('date_to', opts.dateTo);

    return koraRequest<unknown>({
        method: 'GET',
        path: `${CONVERSIONS_PATH}/?${q.toString()}`,
        auth: 'secret',
        operation: 'listConversions',
    });
}
