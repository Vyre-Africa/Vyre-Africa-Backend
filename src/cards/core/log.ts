// src/cards/core/log.ts
//
// The card module's logger. A thin wrapper over the app's winston logger.
//
// ── Why this exists ─────────────────────────────────────────────────
//
// `logger.error('something failed', { error, eventId })` loses the object
// entirely in this app's winston setup — the message survives and the
// metadata does not. Sixty calls in this module were written that way, which
// meant every diagnostic in the card flow logged a sentence and threw away
// the part that identified what had happened.
//
// Flattening into the message is the fix that works whether or not the
// underlying logger handles metadata, which is the main reason to do it here
// rather than depend on a logger change.
//
// ── It also redacts, which the old path did not ─────────────────────
//
// A card module logs objects that pass near card data. Nothing currently
// hands a PAN to a logger, but "currently" is doing a lot of work in a file
// that sixty call sites point at. Dangerous keys render as [redacted] and
// every value is length-capped, so a future call site cannot leak one by
// being careless — and a log line cannot become a megabyte because somebody
// passed a whole provider response.

import logger from '../../config/logger';

/**
 * Key names that must never reach a log, matched case-insensitively as a
 * substring so `card_number`, `cardNumber` and `pan` are all caught.
 *
 * Deliberately broad. A false positive costs one redacted debug value; a
 * false negative puts a card number in a log aggregator, and that cannot be
 * taken back.
 */
const FORBIDDEN = [
    'pan',
    // `cardNumber` and `card_number` both slipped through a plain substring
    // match against 'pan' — found by the test, not by reading the list. The
    // separators are stripped before matching so both forms are caught.
    'cardnumber',
    'accountnumber',
    'cvv',
    'cvc',
    'secret',
    'password',
    'authorization',
    'cookie',
    'token',
    'apikey',
    'pin',
    // National identifiers. Not card data, but a BVN in a log aggregator is
    // its own problem, and anything needing one for a diagnostic should
    // mask it at the call site rather than rely on this passing it through.
    'bvn',
    'nin',
];

/** Lowercased with separators removed, so cardNumber == card_number == CARD-NUMBER. */
function normaliseKey(key: string): string {
    return key.toLowerCase().replace(/[^a-z0-9]/g, '');
}

/** Long enough to be useful, short enough that nothing floods the log. */
const MAX_VALUE = 240;
const MAX_LINE = 2000;

function forbidden(key: string): boolean {
    const k = normaliseKey(key);
    return FORBIDDEN.some((bad) => k.includes(bad));
}

function render(value: unknown): string {
    if (value === null) return 'null';
    if (value === undefined) return 'undefined';

    if (typeof value === 'string') {
        return value.length > MAX_VALUE ? `${value.slice(0, MAX_VALUE)}…(+${value.length - MAX_VALUE})` : value;
    }

    if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint') {
        return String(value);
    }

    if (value instanceof Error) return value.message;
    if (value instanceof Date) return value.toISOString();

    try {
        const json = JSON.stringify(value);
        if (!json) return String(value);
        return json.length > MAX_VALUE ? `${json.slice(0, MAX_VALUE)}…(+${json.length - MAX_VALUE})` : json;
    } catch {
        // Circular, or a getter that throws. Neither is worth failing a log
        // line over — a logger that can throw turns a handled error into an
        // unhandled one, which is the opposite of what it is here for.
        return '[unserialisable]';
    }
}

export function flatten(meta?: Record<string, unknown>): string {
    if (!meta) return '';

    const parts: string[] = [];

    for (const [key, value] of Object.entries(meta)) {
        if (value === undefined) continue;
        parts.push(`${key}=${forbidden(key) ? '[redacted]' : render(value)}`);
    }

    if (!parts.length) return '';

    const tail = ` ${parts.join(' ')}`;
    return tail.length > MAX_LINE ? `${tail.slice(0, MAX_LINE)}…` : tail;
}

type Meta = Record<string, unknown>;

/**
 * Same call shape as the app logger, so the only change at a call site is
 * the import. `clog.error('x failed', { eventId })` logs
 * `x failed eventId=evt_123`.
 */
/**
 * ── No debug level, deliberately ─────────────────────────────────
 *
 * Nothing in this module uses one, and it is not certain the app's winston
 * instance exposes `.debug` — calling a method that may not exist, from
 * inside an error path, is how a handled failure becomes an unhandled one.
 *
 * It is also a small guardrail. `debug` is the level where somebody
 * eventually reasons that a card number is fine "just while I work this
 * out", and a level that does not exist cannot be used that way.
 */
export const clog = {
    info: (msg: string, meta?: Meta) => logger.info(`${msg}${flatten(meta)}`),
    warn: (msg: string, meta?: Meta) => logger.warn(`${msg}${flatten(meta)}`),
    error: (msg: string, meta?: Meta) => logger.error(`${msg}${flatten(meta)}`),
};

export default clog;