import rateLimit, { ipKeyGenerator } from 'express-rate-limit';
import RedisStore from 'rate-limit-redis';
import redis from '../config/redis.config';
import { Request } from 'express';

/**
 * One Redis store per limiter, built the way rate-limit-redis@4 requires.
 *
 * ── What was wrong, and why nothing caught it ────────────────────────
 *
 * Every limiter below used to pass `client: redis` with a `// @ts-ignore`
 * over it. rate-limit-redis dropped `client` at v4 — this project is on
 * 4.3.1 — and the constructor THROWS:
 *
 *     options must include either sendCommand or sendCommandCluster
 *
 * That throw is at module scope, so importing this file at all crashes the
 * process. It never did, because nothing in src imported it: the five
 * limiters were defined and never wired to a route, so the module was never
 * loaded and the bug sat there invisible. Wiring them is what made it fire.
 *
 * The `@ts-ignore` is the part worth remembering. The type error it
 * suppressed was exactly this error, a year earlier and for free.
 *
 * ── Why `call` and not `sendCommand` ─────────────────────────────────
 *
 * The client here is ioredis (redis.config exports an IORedis instance),
 * whose generic-command method is `call(command, ...args)`. node-redis would
 * want `client.sendCommand(args)` as a single array instead — the two are
 * not interchangeable, and passing the wrong one fails at the first request
 * rather than at startup.
 */
function store(prefix: string): RedisStore {
    return new RedisStore({
        sendCommand: (...args: string[]) =>
            redis.call(args[0], ...args.slice(1)) as Promise<never>,
        prefix,
    });
}

// General API rate limiter
export const apiLimiter = rateLimit({
    store: store('rl:api:'),
    windowMs: 15 * 60 * 1000,
    max: 100,
    standardHeaders: true,
    legacyHeaders: false,
    message: {
        success: false,
        message: 'Too many requests, please try again later'
    }
});

// Auth routes (strict)
export const authLimiter = rateLimit({
    store: store('rl:auth:'),
    windowMs: 15 * 60 * 1000,
    max: 5,
    standardHeaders: true,
    legacyHeaders: false,
    message: {
        success: false,
        message: 'Too many login attempts, please try again later'
    }
});

// Transfer routes (moderate)
export const transferLimiter = rateLimit({
    store: store('rl:transfer:'),
    windowMs: 60 * 1000,
    max: 10,
    keyGenerator: (req: Request & { user?: any }) => {
        /**
         * The user id when there is one, otherwise the IP — NORMALISED.
         *
         * `req.ip` on its own is what express-rate-limit v8 refuses with
         * ERR_ERL_KEY_GEN_IPV6, and it is right to. An IPv6 client is handed
         * a /64 at minimum — eighteen quintillion addresses — so keying on
         * the raw address lets one person present a fresh key per request
         * and the limit stops existing. `ipKeyGenerator` collapses it to the
         * /56 subnet, which is the unit actually allocated to a subscriber.
         *
         * It matters most on the OTP limiter below: three an hour is there
         * because every message costs money, and an unbounded IPv6 caller
         * would be sending them at line rate.
         */
        return req.user?.id || ipKeyGenerator(req.ip ?? '');
    },
    standardHeaders: true,
    legacyHeaders: false,
    handler: (req, res) => {
        res.status(429).json({
            success: false,
            message: 'Transfer limit exceeded. Please wait before trying again.',
            retryAfter: res.getHeader('Retry-After')
        });
    }
});

// Read operations (generous)
export const readLimiter = rateLimit({
    store: store('rl:read:'),
    windowMs: 60 * 1000,
    max: 100,
    standardHeaders: true,
    legacyHeaders: false,
});

/**
 * Account-name resolution. Tighter than readLimiter on purpose.
 *
 * ⚠ This is not an ordinary read. Resolving an account number returns the
 * REAL NAME of a person who is not our customer and never agreed to anything.
 * We proved how indiscriminate it is by accident: a made-up ten-digit number
 * used as a test resolved to a real Nigerian account holder, full name
 * returned, looking entirely legitimate.
 *
 * So the endpoint is a name-disclosure oracle over every account in the
 * country, and readLimiter's 100/minute is 144,000 lookups a day per caller.
 * 20/minute is well above what a real payout needs — a handful of lookups
 * before sending money — and far below what enumeration needs.
 *
 * It matches the limit already placed on /transfers/parse-recipient, which
 * is throttled for the same shape of reason.
 *
 * Keyed per user, falling back to the IPv6-safe subnet key. The limiter is
 * the second line: the first is that this route requires authentication at
 * all, which it did not until scan-to-pay made us look at it.
 */
export const resolveLimiter = rateLimit({
    store: store('rl:resolve:'),
    windowMs: 60 * 1000,
    max: 20,
    keyGenerator: (req: Request & { user?: any }) => {
        return req.user?.id || ipKeyGenerator(req.ip ?? '');
    },
    standardHeaders: true,
    legacyHeaders: false,
    handler: (req, res) => {
        res.status(429).json({
            success: false,
            msg: 'Too many account lookups. Please wait a moment and try again.',
            retryAfter: res.getHeader('Retry-After'),
        });
    },
});

// OTP/SMS routes (very strict)
export const otpLimiter = rateLimit({
    store: store('rl:otp:'),
    windowMs: 60 * 60 * 1000,
    max: 3,
    keyGenerator: (req: Request & { user?: any; body?: any }) => {
        /**
         * THE EMAIL FIRST, not the IP.
         *
         * Every route this guards is unauthenticated — sign-in, resend,
         * forgot-password — so `req.user` is absent and the fallback was the
         * caller's address. Three an hour PER ADDRESS is not a limit in
         * Nigeria: the mobile carriers run CGNAT, so hundreds of real users
         * share one public IP, and the fourth person to request a code in an
         * hour would be refused because three strangers on the same network
         * got there first. That is an outage wearing a limiter's clothes.
         *
         * These routes all carry `email` in the body (user.validator.ts
         * requires it), so the quota belongs to the ACCOUNT. One person's
         * codes cannot be exhausted by their neighbours, and a script cannot
         * get more by changing networks.
         *
         * The trade, stated plainly: someone who knows an address can spend
         * its three codes and keep that person from signing in for an hour.
         * That is also the protection — it is what stops a victim being
         * mailed a code every five seconds — and the cost of the alternative
         * is every message this sends being paid for by us, without limit.
         * A per-IP ceiling can sit alongside this later, set far higher.
         */
        const email = typeof req.body?.email === 'string'
            ? req.body.email.trim().toLowerCase()
            : '';
        if (email) return `email:${email}`;
        return req.user?.id || ipKeyGenerator(req.ip ?? '');
    },
    standardHeaders: true,
    legacyHeaders: false,
    handler: (req, res) => {
        res.status(429).json({
            success: false,
            message: 'Too many OTP requests. Please try again later.',
            retryAfter: res.getHeader('Retry-After')
        });
    }
});

// Revealing a card number.
//
// Its own limiter rather than a shared one, because what is being limited is
// not request volume but EXPOSURE. Unlimited, POST /cards/:id/reveal is a
// card-enumeration oracle for anyone holding a session — which is why
// cards.routes.ts warns at every boot when deps.revealLimiter is absent.
//
// Five in fifteen minutes is far more than a person ever needs to look at
// their own card, and far less than a script wants.
export const revealLimiter = rateLimit({
    store: store('rl:reveal:'),
    windowMs: 15 * 60 * 1000,
    max: 5,
    standardHeaders: true,
    legacyHeaders: false,
    message: {
        success: false,
        message: 'Too many card detail requests. Please wait before trying again.'
    }
});
