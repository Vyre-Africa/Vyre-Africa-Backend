/**
 * Turn a winston metadata object into one safe, readable line.
 *
 * ── Why this exists ──────────────────────────────────────────────────
 * The console format printed `timestamp [level] message` and nothing else,
 * so every `logger.error('...', { error })` in the codebase threw the error
 * away. On 2026-12-28 eleven admin wallets failed to provision and the log
 * said `Failed to create USDC wallet on BASE` eleven times, with no cause,
 * no status code and no provider message. The diagnosis existed and was
 * discarded a function call later.
 *
 * ── Why it is not just JSON.stringify ────────────────────────────────
 * Three ways that gives you nothing, or worse:
 *
 *  1. ERRORS SERIALIZE TO `{}`. `message` and `stack` are non-enumerable, so
 *     `JSON.stringify(new Error('boom'))` is `'{}'`. Printing `{"error":{}}`
 *     is as useless as printing nothing, while LOOKING like it worked.
 *
 *  2. AXIOS ERRORS ARE CIRCULAR and enormous: config, request and response
 *     reference each other, so stringify throws, and the throw happens
 *     inside the logger while logging a failure.
 *
 *  3. AXIOS ERRORS CARRY CREDENTIALS. `error.config.headers` holds the
 *     `x-api-key` sent to Tatum. A naive fix would have written the live API
 *     key into logs/combined.log and into pm2's scrollback — the same class
 *     of mistake that already cost this project the Payshiga key.
 *
 * So: errors are unwrapped by hand, the useful parts of an HTTP failure are
 * pulled out by name, credentials are dropped rather than redacted, and the
 * result is depth- and length-limited.
 */

/** Keys whose values never reach a log, whatever a caller passes. */
const FORBIDDEN = new Set([
    'share', 'shares', 'privatekey', 'private_key', 'mnemonic', 'secret',
    'clientapikey', 'client_api_key', 'apikey', 'api_key', 'x-api-key',
    'authorization', 'cookie', 'set-cookie', 'password', 'pin', 'otp',
    'rpcurl', 'rpc_url', 'headers', 'config', 'request',
    // PAN/CVV must never be logged, at any level, including an error path.
    'pan', 'cvv', 'cvc', 'cardnumber', 'card_number',
]);

/**
 * Deep enough to reach `error.response.data.message`, which is where the
 * actual diagnosis lives — "Subscription limit reached", "No route for
 * bank". At 4 that field came back as «…» and this file reproduced the exact
 * failure it exists to prevent: a log that looks informative and says
 * nothing.
 *
 * Depth is not the thing bounding output size anyway — MAX_LEN is, and the
 * circular check stops the only unbounded case. So err on the side of
 * reaching the message.
 */
const MAX_DEPTH = 8;
const MAX_LEN = 2000;

function scrub(text: string): string {
    return text
        // Tatum gateway URLs: the path IS the key.
        .replace(/(https:\/\/[a-z0-9.-]*gateway\.tatum\.io)\/[A-Za-z0-9_-]+/gi, '$1/«key»')
        .replace(/([?&](?:api[_-]?key|key|token)=)[^&\s]+/gi, '$1«redacted»');
}

/**
 * Pull the parts of an HTTP failure that say what went wrong.
 *
 * `response.data` is the one that matters: it carries the provider's own
 * message — "No route for bank", "Smart Wallets are not activated" — which
 * is the difference between a diagnosis and a shrug.
 */
function fromHttpError(err: any): Record<string, unknown> | null {
    const res = err?.response;
    if (!res && !err?.status) return null;
    return {
        status: res?.status ?? err?.status,
        statusText: res?.statusText,
        // The body, not the request. Never err.config — it holds the key.
        data: res?.data,
        url: typeof err?.config?.url === 'string' ? scrub(err.config.url) : undefined,
        method: err?.config?.method,
    };
}

function unwrapError(err: Error & Record<string, any>): Record<string, unknown> {
    const out: Record<string, unknown> = {
        name: err.name,
        message: scrub(err.message ?? ''),
    };

    // Own enumerable extras — `code`, and whatever a custom error attaches.
    for (const k of Object.keys(err)) {
        if (FORBIDDEN.has(k.toLowerCase())) continue;
        if (k === 'response' || k === 'stack') continue;
        out[k] = (err as any)[k];
    }

    const http = fromHttpError(err);
    if (http) out.http = http;

    // Only the first few frames. The rest is node internals.
    if (typeof err.stack === 'string') {
        out.stack = err.stack.split('\n').slice(0, 4).join('\n');
    }
    // `cause` is where the real failure hides when something re-wraps it.
    if (err.cause instanceof Error) {
        out.cause = unwrapError(err.cause as Error & Record<string, any>);
    }
    return out;
}

function walk(value: unknown, depth: number, seen: WeakSet<object>): unknown {
    if (value === null || value === undefined) return value;
    if (typeof value === 'string') return scrub(value);
    if (typeof value === 'number' || typeof value === 'boolean') return value;
    if (typeof value === 'bigint') return value.toString();
    if (typeof value === 'function') return '«fn»';

    if (value instanceof Error) {
        return walk(unwrapError(value as Error & Record<string, any>), depth + 1, seen);
    }
    if (value instanceof Date) return value.toISOString();

    if (typeof value === 'object') {
        // Circular references are the norm in axios errors, not an edge case.
        if (seen.has(value as object)) return '«circular»';
        if (depth >= MAX_DEPTH) return '«…»';
        seen.add(value as object);

        if (Array.isArray(value)) {
            const head = value.slice(0, 20).map((v) => walk(v, depth + 1, seen));
            return value.length > 20 ? [...head, `«+${value.length - 20} more»`] : head;
        }

        const out: Record<string, unknown> = {};
        for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
            // Dropped outright, not redacted: a redacted key is still a
            // signal that one was there, and nothing needs that signal.
            if (FORBIDDEN.has(k.toLowerCase())) continue;
            out[k] = walk(v, depth + 1, seen);
        }
        return out;
    }
    return String(value);
}

/**
 * Returns '' when there is nothing worth printing, so the format can append
 * it unconditionally without producing trailing whitespace on every line.
 */
export function formatMeta(meta: Record<string, unknown>): string {
    const keys = Object.keys(meta);
    if (keys.length === 0) return '';

    let text: string;
    try {
        text = JSON.stringify(walk(meta, 0, new WeakSet()));
    } catch (err) {
        // The logger must never throw while logging a failure.
        return ` «meta unprintable: ${(err as Error)?.message ?? 'unknown'}»`;
    }
    if (!text || text === '{}') return '';
    if (text.length > MAX_LEN) text = `${text.slice(0, MAX_LEN)}…«truncated»`;
    return ` ${text}`;
}
