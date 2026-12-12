// src/payouts/core/decimal.ts
//
// Exact decimal arithmetic on money, as strings.
//
// ── Why this exists rather than `Number` ────────────────────────────
//
// Because binary floating point cannot represent 0.1, and every figure
// here is either shown to a customer or reconciled against a provider.
// `0.1 * 3` is `0.30000000000000004`, and a user converting their savings
// should not read that next to their recipient's name.
//
// Everything in and out is a decimal STRING. Nothing in this file produces
// a `number`, so there is no path by which a float sneaks into a balance.
//
// ── Why not a library ───────────────────────────────────────────────
//
// decimal.js would be fine and this is ~150 lines with no dependency and
// no version to keep current. If this grows past division and rounding,
// swap it — the surface is small enough that the swap is mechanical.

import { PayoutError } from './errors';

/**
 * How to drop the digits that do not fit.
 *
 * `up` and `down` are toward and away from zero, which for money is what
 * matters: a recipient's amount rounds DOWN and a payer's amount rounds UP,
 * so the rounding never lands in the customer's favour at Vyre's expense.
 * Half a kobo per transaction is not a rounding nit at volume.
 */
export type RoundingMode = 'down' | 'up' | 'half-up';

interface Parsed {
    neg: boolean;
    /** The digits with the point removed, as an integer. */
    unscaled: bigint;
    /** How many of those digits are after the point. */
    scale: number;
}

const DECIMAL = /^-?(?:\d+)(?:\.\d+)?$/;

function parse(value: string, what = 'value'): Parsed {
    const s = (value ?? '').trim();

    if (!DECIMAL.test(s)) {
        /**
         * Rejected rather than coerced. `Number('')` is 0 and
         * `Number('1,000')` is NaN, and a silent 0 in a money path is far
         * worse than a thrown error: it converts nothing, pays out nothing,
         * and looks like it worked.
         */
        throw new PayoutError('INVALID_REQUEST', `Not a decimal ${what}: "${value}"`);
    }

    const neg = s.startsWith('-');
    const body = neg ? s.slice(1) : s;
    const [whole, frac = ''] = body.split('.');

    return {
        neg,
        unscaled: BigInt(`${whole}${frac}`),
        scale: frac.length,
    };
}

function pow10(n: number): bigint {
    return 10n ** BigInt(n);
}

/** Back to a string, with exactly `scale` decimal places. */
function format(neg: boolean, unscaled: bigint, scale: number): string {
    const sign = neg && unscaled !== 0n ? '-' : '';

    if (scale === 0) return `${sign}${unscaled.toString()}`;

    const digits = unscaled.toString().padStart(scale + 1, '0');
    const whole = digits.slice(0, digits.length - scale);
    const frac = digits.slice(digits.length - scale);
    return `${sign}${whole}.${frac}`;
}

/** Drops trailing zeros. For an intermediate value, never for a displayed one. */
function trim(neg: boolean, unscaled: bigint, scale: number): string {
    let u = unscaled;
    let s = scale;
    while (s > 0 && u % 10n === 0n) {
        u /= 10n;
        s -= 1;
    }
    return format(neg, u, s);
}

/* ═══════════════════════════════════════════════════════════════════════
   Operations
   ═══════════════════════════════════════════════════════════════════════ */

/** Exact. No rounding, because multiplication never needs any. */
export function dMul(a: string, b: string): string {
    const x = parse(a, 'multiplicand');
    const y = parse(b, 'multiplier');
    return trim(x.neg !== y.neg, x.unscaled * y.unscaled, x.scale + y.scale);
}

export function dAdd(a: string, b: string): string {
    const x = parse(a);
    const y = parse(b);
    const scale = Math.max(x.scale, y.scale);
    const xu = (x.neg ? -x.unscaled : x.unscaled) * pow10(scale - x.scale);
    const yu = (y.neg ? -y.unscaled : y.unscaled) * pow10(scale - y.scale);
    const sum = xu + yu;
    return trim(sum < 0n, sum < 0n ? -sum : sum, scale);
}

export function dSub(a: string, b: string): string {
    const y = parse(b);
    return dAdd(a, format(!y.neg, y.unscaled, y.scale));
}

/**
 * Division, which is the one operation that MUST be told how precise to be
 * and how to round. 1/3 has no exact decimal form, so a `dDiv` without
 * these arguments would have to pick for you — and picking silently is how
 * a half-kobo per transaction becomes a reconciliation problem.
 */
export function dDiv(a: string, b: string, places: number, mode: RoundingMode = 'down'): string {
    if (places < 0) throw new PayoutError('INVALID_REQUEST', `places must not be negative, got ${places}`);

    const x = parse(a, 'dividend');
    const y = parse(b, 'divisor');

    if (y.unscaled === 0n) {
        throw new PayoutError('INVALID_REQUEST', 'Division by zero in a money calculation.');
    }

    /**
     * a/b = (xu / yu) × 10^(ys - xs), and we want that scaled by 10^places
     * as an integer. Shift whichever side keeps both operands integral.
     */
    const shift = y.scale - x.scale + places;
    const numerator = shift >= 0 ? x.unscaled * pow10(shift) : x.unscaled;
    const denominator = shift >= 0 ? y.unscaled : y.unscaled * pow10(-shift);

    const q = numerator / denominator;
    const remainder = numerator % denominator;
    const neg = x.neg !== y.neg;

    return format(neg, applyRounding(q, remainder, denominator, neg, mode), places);
}

function applyRounding(
    quotient: bigint,
    remainder: bigint,
    denominator: bigint,
    neg: boolean,
    mode: RoundingMode,
): bigint {
    if (remainder === 0n) return quotient;

    switch (mode) {
        case 'down':
            // Toward zero. The magnitude is already truncated.
            return quotient;
        case 'up':
            // Away from zero.
            return quotient + 1n;
        case 'half-up':
            return remainder * 2n >= denominator ? quotient + 1n : quotient;
        default: {
            const exhaustive: never = mode;
            throw new PayoutError('INVALID_REQUEST', `Unknown rounding mode: ${String(exhaustive)}`);
        }
    }
    // `neg` is deliberately unused: `up` and `down` are defined relative to
    // zero, and the sign is carried separately by `format`.
}

/**
 * To a fixed number of places, padding if needed.
 *
 * Padding matters: a balance of "5" in a 2-decimal currency should read
 * "5.00" wherever it is shown, and trimming it is how a figure starts
 * looking like an integer count of whole naira.
 */
export function dRound(value: string, places: number, mode: RoundingMode = 'down'): string {
    return dDiv(value, '1', places, mode);
}

/** -1, 0 or 1. */
export function dCmp(a: string, b: string): -1 | 0 | 1 {
    const d = parse(dSub(a, b));
    if (d.unscaled === 0n) return 0;
    return d.neg ? -1 : 1;
}

export function dIsZero(value: string): boolean {
    return parse(value).unscaled === 0n;
}

export function dIsNegative(value: string): boolean {
    const p = parse(value);
    return p.neg && p.unscaled !== 0n;
}

export function dMax(a: string, b: string): string {
    return dCmp(a, b) >= 0 ? a : b;
}

export function dMin(a: string, b: string): string {
    return dCmp(a, b) <= 0 ? a : b;
}

/** True when the string is a well-formed decimal. For validating input. */
export function isDecimal(value: string): boolean {
    return DECIMAL.test((value ?? '').trim());
}
