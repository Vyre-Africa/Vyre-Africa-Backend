/* eslint-disable no-console */
// src/cards/scripts/kora-probe.ts
//
// Finds out what Kora actually does, one stage at a time.
//
// Their documentation contradicts itself in at least six places, and every one
// of them is a question a live call answers in seconds:
//
//   the base path          /api/v1/... or /merchant/api/v1/...
//   the auth header        a bare key, or Bearer, or something else
//   country_identity       does national_id work for a Nigerian cardholder
//   the image fields       are the three _reference fields enforced when
//                          identity.image is populated
//   the status path        /api/i/ or /api/v1/
//   the suspend verb       `deactivate` (their enum) or `suspend` (their own
//                          sample request)
//
// Run the stages in order. Each one prints what it learned and what to set.
//
//   npx ts-node src/cards/scripts/kora-probe.ts --base
//   npx ts-node src/cards/scripts/kora-probe.ts --auth
//   npx ts-node src/cards/scripts/kora-probe.ts --balance
//   npx ts-node src/cards/scripts/kora-probe.ts --schema
//   npx ts-node src/cards/scripts/kora-probe.ts --cardholder --refs none
//   npx ts-node src/cards/scripts/kora-probe.ts --card --holder <ref>
//   npx ts-node src/cards/scripts/kora-probe.ts --inspect <ref>
//   npx ts-node src/cards/scripts/kora-probe.ts --paths <ref>
//   npx ts-node src/cards/scripts/kora-probe.ts --freeze <ref>
//   npx ts-node src/cards/scripts/kora-probe.ts --events <ref>
//
// ── Two rules this file follows absolutely ───────────────────────────
//
// It never prints a PAN or a CVV. `--inspect` reports that a card number is
// present and how many digits it has, and nothing more. A probe's output goes
// into a terminal, a scrollback and a shell history, and a card number in any
// of those is a card number that has left your control.
//
// It never lets an axios error reach a logger. An axios error carries the
// full request config, INCLUDING the Authorization header — which is how a
// secret key got printed into this project's terminal history once already.
// Every call goes through `send()`, which extracts a status and a message and
// discards the rest.

// Side-effect import, and it has to be the FIRST one.
//
// A standalone script has no entry point loading .env for it. The server does
// it through config/env.config; `ts-node some-script.ts` does not, so every
// script in this repo starts with this line and this one was missing it —
// which is why it reported KORA_SECRET_KEY as unset while it sat in .env.
//
// First, because the constants below read process.env at module load and
// imports are evaluated in order. Harmless when the variables really are
// exported in the shell: dotenv does not overwrite what is already set.
import 'dotenv/config';

import axios from 'axios';

declare const process: {
    argv: string[];
    env: Record<string, string | undefined>;
    exit(code?: number): never;
};

/* ═══════════════════════════════════════════════════════════════════════
   Arguments
   ═══════════════════════════════════════════════════════════════════════ */

const argv = process.argv.slice(2);
const has = (flag: string) => argv.includes(flag);

/**
 * The value after a flag — but not if the next token is itself a flag.
 *
 * Without the second check, `--inspect --reveal` reads "--reveal" as the card
 * reference and produces a 404 nobody can explain. Fixed once already in the
 * Payshiga probe; same mistake, same guard.
 *
 * And it SAYS SO when a flag arrives with nothing after it, because silence
 * there is the more expensive failure. `--refs` with no value falls back to
 * `none`, which would answer the image-reference question with the wrong
 * experiment and look like a real finding — the shell eating an argument is
 * not something you notice in a wall of probe output.
 */
const missingValues: string[] = [];

function valueAfter(flag: string): string | undefined {
    const i = argv.indexOf(flag);
    if (i === -1) return undefined;

    const next = argv[i + 1];
    if (next && !next.startsWith('--')) return next;

    missingValues.push(flag);
    return undefined;
}

const KEY = (process.env.KORA_SECRET_KEY ?? '').trim();
const ENV_BASE = (process.env.KORA_BASE_URL ?? '').trim();
const IS_PRODUCTION = process.env.NODE_ENV === 'production';
const FORCE = has('--force');

if (!KEY) {
    console.error('KORA_SECRET_KEY is not set. Nothing to probe with.');
    process.exit(1);
}

/** Masked for the one line that reports which key is in play. */
const keyHint = `${KEY.slice(0, 7)}…${KEY.slice(-4)} (${KEY.length} chars)`;

/**
 * ── The guard that NODE_ENV cannot provide ────────────────────────────
 *
 * A live secret key moves real money whatever NODE_ENV says. Running this
 * from a laptop with NODE_ENV unset and `sk_live_…` in .env is the normal
 * situation, not an exotic one — and gating the write stages on NODE_ENV
 * alone would let `--card` issue a real card and debit the real issuing
 * float while the banner cheerfully printed "env dev".
 *
 * So the key itself is consulted. The reads — --base, --auth, --balance,
 * --schema, --inspect, --paths, --events — are unaffected: they create
 * nothing and a validation error creates nothing either, which is the whole
 * reason --schema is free.
 */
const LIVE_KEY = /(^|[_-])live([_-]|$)/i.test(KEY);

/** True when a stage that creates or changes something should refuse. */
function blockWrites(what: string): boolean {
    if (FORCE) return false;
    if (!IS_PRODUCTION && !LIVE_KEY) return false;

    const why = LIVE_KEY
        ? `the key is a LIVE key (${keyHint})`
        : 'NODE_ENV is production';

    line(`  Refusing to ${what}: ${why}.`);
    line('  This stage creates real records and can debit the real issuing float.');
    line();
    line('  Use a test key if Kora issues one — check the dashboard for sk_test_… —');
    line('  or re-run with --force if you genuinely mean to do this live.');
    return true;
}

/* ═══════════════════════════════════════════════════════════════════════
   Transport
   ═══════════════════════════════════════════════════════════════════════ */

interface Reply {
    ok: boolean;
    httpStatus: number | null;
    /** Kora's `status` — NOT the HTTP status. Normalised to a boolean. */
    envelopeStatus: boolean | null;
    /** What `status` arrived AS, before normalising. Their docs disagree. */
    statusType: 'boolean' | 'string' | 'absent';
    message: string;
    data: any;
}

/**
 * One call, with everything dangerous stripped out of the failure path.
 *
 * `family: 4` because the previous provider's host resolved to AAAA records
 * with no route from the office network, and half of every timeout was spent
 * on addresses that could never answer.
 */
/**
 * Kora's per-field validation detail.
 *
 *   { "status": false, "message": "Invalid request data",
 *     "data": { "amount": { "message": "amount is required", … } } }
 *
 * This is the whole value of the --schema stage. Without it every validation
 * failure prints the same four words and the discovery trick is worthless.
 */
function fieldErrors(data: unknown): string {
    if (!data || typeof data !== 'object' || Array.isArray(data)) return '';
    const parts: string[] = [];
    for (const [field, detail] of Object.entries(data as Record<string, unknown>)) {
        if (detail && typeof detail === 'object') {
            const d = detail as { message?: unknown; customErrorMessage?: unknown };
            const m = d.message ?? d.customErrorMessage;
            if (typeof m === 'string' && m) parts.push(`${field}: ${m}`);
        } else if (typeof detail === 'string' && detail) {
            parts.push(`${field}: ${detail}`);
        }
    }
    return parts.join('; ');
}

async function send(
    method: 'get' | 'post' | 'patch',
    base: string,
    path: string,
    opts: { body?: any; authHeader?: Record<string, string>; timeout?: number } = {},
): Promise<Reply> {
    const headers: Record<string, string> = {
        'Content-Type': 'application/json',
        ...(opts.authHeader ?? { Authorization: `Bearer ${KEY}` }),
    };

    try {
        const res = await axios.request({
            method,
            url: `${base}${path}`,
            headers,
            data: opts.body,
            timeout: opts.timeout ?? 20000,
            family: 4,
            // We want to inspect 4xx bodies rather than have axios throw on
            // them — the validation messages are the whole point of --schema.
            validateStatus: () => true,
        } as any);

        const body = res.data;
        /**
         * `status` is documented as a string, shown QUOTED in their success
         * example and UNQUOTED in their error example on the same page. All
         * three disagree, so both forms are read here.
         *
         * null means no `status` key at all — i.e. whatever answered was not
         * Kora's API. That is what --base uses to tell the real endpoint from
         * a web server returning 200.
         */
        const raw = body?.status;
        const envelopeStatus =
            typeof raw === 'boolean'
                ? raw
                : typeof raw === 'string'
                  ? raw.trim().toLowerCase() !== 'false'
                  : null;

        return {
            // A 200 carrying status:false is a FAILURE. This is the shape that
            // catches people out: axios resolves, the code reads `data`, and
            // the data is whatever a failed call returns.
            ok: res.status >= 200 && res.status < 300 && envelopeStatus !== false,
            httpStatus: res.status,
            envelopeStatus,
            statusType:
                typeof raw === 'boolean' ? 'boolean' : typeof raw === 'string' ? 'string' : 'absent',
            // Their top-level message for a 400 is the constant string
            // "Invalid request data". The real reason is per-field in `data`,
            // so it is appended here or --schema learns nothing.
            message: [String(body?.message ?? ''), fieldErrors(body?.data)]
                .filter(Boolean)
                .join(' — '),
            data: body?.data ?? body,
        };
    } catch (e: any) {
        // Message only. NEVER the error object, which holds the request
        // config and therefore the key.
        return {
            ok: false,
            httpStatus: null,
            envelopeStatus: null,
            statusType: 'absent',
            message: String(e?.message ?? 'request failed'),
            data: null,
        };
    }
}

const line = (s = '') => console.log(s);
const head = (s: string) => {
    line();
    line(`─── ${s} ${'─'.repeat(Math.max(0, 62 - s.length))}`);
};
const show = (label: string, r: Reply) =>
    line(
        `  ${label.padEnd(42)} http=${String(r.httpStatus ?? 'ERR').padEnd(4)} ` +
            `status=${String(r.envelopeStatus ?? '-').padEnd(5)} ${r.message.slice(0, 90)}`,
    );

/* ═══════════════════════════════════════════════════════════════════════
   Synthetic identity
   ═══════════════════════════════════════════════════════════════════════ */

/**
 * Obviously fake, and that is deliberate.
 *
 * No real person's name, date of birth, BVN or NIN belongs in a file in a
 * repository. These values are shaped correctly and reference nobody; sandbox
 * should accept them, and if it does not, that is itself a finding worth
 * knowing before a real user meets it.
 *
 * Override any of them from the environment when a live account needs
 * plausible data.
 */
const TEST = {
    firstName: process.env.PROBE_FIRST_NAME ?? 'Test',
    lastName: process.env.PROBE_LAST_NAME ?? 'Probe',
    email: process.env.PROBE_EMAIL ?? 'probe@example.com',
    phone: process.env.PROBE_PHONE ?? '+2348000000000',
    dob: process.env.PROBE_DOB ?? '1990-01-01',
    // Eleven digits, the right shape, belonging to no one.
    nin: process.env.PROBE_NIN ?? '00000000001',
    bvn: process.env.PROBE_BVN,
    // A 1x1 transparent PNG. Enough to answer "is this field validated as an
    // image" without putting a real document anywhere near this script.
    imageBase64:
        process.env.PROBE_IMAGE_BASE64 ??
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8AAAwAB/0E8pR0AAAAASUVORK5CYII=',
};

/* ═══════════════════════════════════════════════════════════════════════
   Stage: base path
   ═══════════════════════════════════════════════════════════════════════ */

const BASE_CANDIDATES = [
    'https://api.korapay.com/merchant',
    'https://api.korapay.com',
];

/**
 * Which base path answers.
 *
 * Worth its own stage because getting it wrong produces a 404 on every single
 * call, and a 404 reads like "that card does not exist" rather than "that URL
 * does not exist". Their identity endpoints are documented in full as
 * `api.korapay.com/merchant/api/v1/identities/...` while the card pages give
 * bare paths, so `/merchant` is the strong candidate — but strong is not
 * confirmed.
 *
 * `/api/v1/cards` with no parameters is the safest discriminator available: it
 * is a read, it creates nothing, and a 404 from it is about the path while a
 * 200 or a 401 both prove the path exists.
 */
async function stageBase(): Promise<void> {
    head('BASE PATH');
    line('  A 404 here is the PATH. A 401 means the path is right and the key is not.');
    line();

    const results: Array<{ base: string; r: Reply }> = [];

    for (const base of BASE_CANDIDATES) {
        const r = await send('get', base, '/api/v1/cards');
        show(base, r);
        results.push({ base, r });
    }

    line();

    /**
     * ── The discriminator is the ENVELOPE, not the status code ────────
     *
     * Every Kora response is `{ status: boolean, message, data }`. So a 401
     * carrying `status: false` is proof that Kora's API received the request,
     * parsed it and answered — the path is right and only the auth is wrong.
     *
     * A 200 with NO envelope is the opposite: something answered, and it was
     * not the cards endpoint. A marketing page, a load balancer, a catch-all
     * route. This probe originally read "not a 404" as "path OK" and so
     * ranked that 200 alongside a genuine API response, which is exactly
     * backwards — an unauthenticated 200 from a card-listing endpoint would
     * be alarming if it were real.
     */
    const apiResponses = results.filter((x) => x.r.envelopeStatus !== null);
    const impostors = results.filter(
        (x) => x.r.envelopeStatus === null && x.r.httpStatus !== null && x.r.httpStatus !== 404,
    );

    for (const { base, r } of apiResponses) {
        const authed = r.httpStatus === 401 || r.httpStatus === 403;
        line(`  ✓ ${base}`);
        line(`    Kora's API answered (envelope present)${authed ? ', and rejected the auth' : ''}.`);
        line(`    KORA_BASE_URL=${base}`);
        if (authed) line(`    Auth message: "${r.message}" — run --auth next.`);
    }

    for (const { base, r } of impostors) {
        line(`  ✗ ${base}`);
        line(
            `    http=${r.httpStatus} but no Kora envelope — this is NOT the API. ` +
                'Something else is serving that host.',
        );
    }

    if (apiResponses.length === 0) {
        line('  ✗ No candidate returned a Kora envelope. Nothing here is the API.');
        return;
    }

    const best = apiResponses[0].base;

    if (ENV_BASE.replace(/\/+$/, '') !== best) {
        line();
        line(`  ⚠ KORA_BASE_URL is currently ${ENV_BASE ? `"${ENV_BASE}"` : 'UNSET'}. Set it to:`);
        line(`      KORA_BASE_URL=${best}`);
        if (!ENV_BASE) {
            line('    Unset means the probe falls back to a guess, and every other stage');
            line('    inherits it. Put it in .env rather than passing --base-url each time.');
        }
    }
}

/* ═══════════════════════════════════════════════════════════════════════
   Stage: auth header
   ═══════════════════════════════════════════════════════════════════════ */

/**
 * Which header shape the key goes in.
 *
 * Learned the expensive way on the previous provider: their docs said
 * "authorization header", the 401 said "Invalid Api Key", and the answer was
 * a third header entirely — indistinguishable from a bad key until the right
 * one was guessed. Kora says "append your secret key to the authorization
 * headers", which does not say whether a prefix belongs there.
 *
 * ONLY 2xx counts. A 405 was briefly accepted as success in the Payshiga
 * probe and sent the whole investigation sideways: a method-not-allowed means
 * the route exists, not that the key was read.
 */
async function stageAuth(base: string): Promise<void> {
    head('AUTH HEADER');
    line(`  key ${keyHint}`);
    line('  Only a 2xx counts. A 405 means the route exists, not that auth worked.');
    line();

    const candidates: Array<[string, Record<string, string>]> = [
        ['Authorization: <key>', { Authorization: KEY }],
        ['Authorization: Bearer <key>', { Authorization: `Bearer ${KEY}` }],
        ['Authorization: Token <key>', { Authorization: `Token ${KEY}` }],
        ['x-api-key', { 'x-api-key': KEY }],
        ['api-key', { 'api-key': KEY }],
        ['secret-key', { 'secret-key': KEY }],
        ['x-secret-key', { 'x-secret-key': KEY }],
    ];

    const winners: string[] = [];
    const results: Array<{ label: string; statusType: Reply['statusType']; winner: boolean }> = [];

    for (const [label, authHeader] of candidates) {
        const r = await send('get', base, '/api/v1/cards', { authHeader });
        show(label, r);
        const won = r.httpStatus !== null && r.httpStatus >= 200 && r.httpStatus < 300;
        if (won) winners.push(label);
        results.push({ label, statusType: r.statusType, winner: won });
    }

    line();
    if (winners.length) {
        line(`  ✓ accepted: ${winners.join(', ')}`);

        if (winners.includes('Authorization: Bearer <key>') && !winners.includes('Authorization: <key>')) {
            // This used to say "set KORA_SECRET_KEY to include the prefix",
            // which was right only while the client passed the header value
            // through verbatim. It now adds `Bearer ` itself — and tolerates a
            // key that already has it — so the old advice was work for nothing
            // and a second trap for whoever copied it into a deploy.
            line('    Bearer is required, and the client already adds it (see authHeader()).');
            line('    KORA_SECRET_KEY should be the bare key. No change needed.');
        }

        /**
         * Which form `status` actually arrives in.
         *
         * Worth one line because their reference documents it as `string`,
         * shows it quoted in the success example and unquoted in the error
         * example. The client handles both, and this says whether that is
         * doing real work today or sitting there as insurance.
         */
        const sample = results.find((x) => x.winner);
        if (sample) {
            line(
                `    envelope status arrived as a ${sample.statusType}` +
                    (sample.statusType === 'string'
                        ? ' — the string handling in client.ts is load-bearing, not defensive.'
                        : ' — their docs also show a quoted string, so both forms stay handled.'),
            );
        }
    } else {
        line('  ✗ none accepted. Either the key is wrong, or the base path is.');
        line('    Run --base first if you have not.');
    }
}

/* ═══════════════════════════════════════════════════════════════════════
   Stage: issuing balance
   ═══════════════════════════════════════════════════════════════════════ */

/**
 * The central USD float that funds every card.
 *
 * Checked early because an empty float makes card creation fail with a 422
 * that reads exactly like a validation error — three wrong theories were
 * chased on the previous provider before "the wallet is empty" turned out to
 * be the answer.
 */
async function stageBalance(base: string): Promise<void> {
    head('ISSUING BALANCE');

    // /api/v1/balances is CONFIRMED. The other two are kept only because a
    // 404 from them is informative: /api/v1/cards/balance answers "Card not
    // found", which shows anything after /api/v1/cards/ is read as a card id.
    for (const path of ['/api/v1/balances', '/api/v1/cards/balance', '/api/v1/issuing/balance']) {
        const r = await send('get', base, path);
        show(path, r);

        if (!r.ok) continue;

        line();
        line(`  ✓ ${path}`);

        const wallets = (r.data ?? {}) as Record<string, Record<string, unknown>>;

        for (const [currency, pots] of Object.entries(wallets)) {
            const parts = Object.entries(pots ?? {})
                .map(([k, v]) => `${k}=${String(v)}`)
                .join('  ');
            line(`    ${currency.padEnd(5)} ${parts}`);
        }

        /**
         * The number that decides whether --card can work at all.
         *
         * `available_balance` is the merchant wallet; `issuing_balance` is the
         * pot card creation draws down. A funded wallet with an empty issuing
         * balance fails every card operation with a 422 that reads like a
         * validation error, so this is called out rather than left in a JSON
         * dump for somebody to notice.
         */
        const issuing = wallets.USD?.issuing_balance;

        line();
        if (typeof issuing !== 'number') {
            line('  ⚠ No USD.issuing_balance in the response. Ask Kora where the card float is');
            line('    reported before relying on a pre-flight check.');
        } else if (issuing <= 0) {
            line(`  ⚠ ISSUING BALANCE IS ${issuing}. Card creation and funding WILL fail.`);
            line('    It can only be topped up from the Kora dashboard — there is no API for it.');
            line('    Fund it before running --card, or the 422 will look like a bad payload.');
        } else {
            line(`  ✓ issuing balance ${issuing} USD — enough for --card at --amount up to that.`);
        }

        return;
    }

    line();
    line('  No balance endpoint answered. Ask Kora which one reports the issuing balance.');
    line('  Until then, a 422 on card creation may simply mean the float is empty.');
}

/* ═══════════════════════════════════════════════════════════════════════
   Stage: schema discovery
   ═══════════════════════════════════════════════════════════════════════ */

/**
 * Make the API describe its own validation, for free.
 *
 * The highest-leverage trick from the Payshiga work: a rejected request
 * creates nothing and costs nothing, and a validation error enumerates the
 * rules. One deliberately empty body found the undocumented required field,
 * the real currency list, the brand enum and the type enum in a single call.
 *
 * Nothing here is billable and nothing here is created. Safe to run against
 * production, which is why it is not behind the write guard.
 */
async function stageSchema(base: string): Promise<void> {
    head('SCHEMA DISCOVERY (nothing is created)');

    const probes: Array<[string, 'post' | 'patch', string, any]> = [
        ['cardholders: empty body', 'post', '/api/v1/cardholders', {}],
        ['cards: empty body', 'post', '/api/v1/cards', {}],
        [
            'cards: bad currency + brand + type',
            'post',
            '/api/v1/cards',
            {
                currency: 'ZZZ',
                amount: 1,
                card_holder_reference: 'probe',
                reference: `probe_${Date.now()}`,
                type: 'hologram',
                brand: 'DINERS',
            },
        ],
        [
            'cards: amount below any floor',
            'post',
            '/api/v1/cards',
            {
                currency: 'USD',
                amount: 0.01,
                card_holder_reference: 'probe',
                reference: `probe_${Date.now()}`,
                type: 'virtual',
                brand: 'visa',
            },
        ],
        [
            'cardholders: bad identity + country_identity enums',
            'post',
            '/api/v1/cardholders',
            {
                first_name: TEST.firstName,
                last_name: TEST.lastName,
                email: TEST.email,
                gender: 'unspecified',
                date_of_birth: TEST.dob,
                address: { street: 'x', city: 'x', state: 'x', country: 'NG', zip_code: '100001' },
                country_identity: { type: 'drivers_soul', number: '1', country: 'NG' },
                identity: { type: 'library_card', number: '1', image: '', country: 'NG' },
            },
        ],
    ];

    for (const [label, method, path, body] of probes) {
        const r = await send(method, base, path, { body });
        show(label, r);
        // The message is the finding. Printed in full because validation
        // errors are often comma-joined lists of every rule at once.
        if (r.message) line(`      ${r.message}`);
    }

    line();
    line('  Read the messages above for: required fields the docs omit, the real');
    line('  currency/brand/type enums, and the minimum amount.');
}

/* ═══════════════════════════════════════════════════════════════════════
   Stage: cardholder — the image-reference question
   ═══════════════════════════════════════════════════════════════════════ */

/**
 * The question this whole stage exists for.
 *
 * Kora's field table marks `identity.image` (base64) AND three `_reference`
 * fields all Required. That cannot be the live rule: the base64 covers only
 * the front of the document while the references cover front, back and a
 * selfie, so one is a strict subset of the other. Kora has never explained
 * the references and there is no documented upload endpoint.
 *
 * `--refs` picks which shape to send:
 *
 *   none    references omitted entirely. Success means they are vestigial
 *           and the integration is nearly done.
 *   empty   references sent as empty strings. Distinguishes "must be present"
 *           from "must be non-empty", which are different validators.
 *   dv:REF  a DV- reference from their document-verification endpoint in all
 *           three. Success means the references ARE the DV references, which
 *           is the strongest hypothesis.
 *
 * Also carries the country_identity question: with no BVN it sends the NIN as
 * `national_id`, which their docs scope to non-Nigerians and never forbid.
 */
async function stageCardholder(base: string): Promise<void> {
    head('CARDHOLDER');

    if (blockWrites('create a cardholder')) return;

    const mode = valueAfter('--refs') ?? 'none';
    const useBvn = Boolean(TEST.bvn);

    let refs: Record<string, string> = {};
    let identityRefs: Record<string, string> = {};

    if (mode === 'empty') {
        refs = { selfie_reference: '' };
        identityRefs = { id_front_reference: '', id_back_reference: '' };
    } else if (mode.startsWith('dv:')) {
        const dv = mode.slice(3);
        refs = { selfie_reference: dv };
        identityRefs = { id_front_reference: dv, id_back_reference: dv };
    }

    line(`  refs mode          ${mode}`);
    line(`  country_identity   ${useBvn ? 'bvn' : 'national_id (NIN — UNCONFIRMED for NG)'}`);
    line();

    const body = {
        first_name: TEST.firstName,
        last_name: TEST.lastName,
        email: TEST.email,
        phone: TEST.phone,
        gender: 'male',
        date_of_birth: TEST.dob,
        ...refs,
        address: {
            street: '1 Probe Street',
            city: 'Lagos',
            state: 'Lagos',
            country: 'NG',
            zip_code: '100001',
        },
        country_identity: {
            type: useBvn ? 'bvn' : 'national_id',
            number: useBvn ? TEST.bvn : TEST.nin,
            country: 'NG',
        },
        identity: {
            type: 'nin',
            number: TEST.nin,
            image: TEST.imageBase64,
            ...identityRefs,
            country: 'NG',
        },
    };

    const r = await send('post', base, '/api/v1/cardholders', { body });
    show(`createCardholder (refs=${mode})`, r);
    if (r.message) line(`      ${r.message}`);

    line();

    if (r.ok) {
        // Field names printed, values not — the response echoes an identity.
        line(`  ✓ accepted. response keys: ${Object.keys(r.data ?? {}).join(', ')}`);
        const ref = r.data?.reference ?? r.data?.id ?? r.data?.card_holder_reference;
        line(`    cardholder reference: ${ref ?? '(none found — check the keys above)'}`);
        line();
        if (mode === 'none') {
            line('  FINDING: the three _reference fields are NOT enforced. identity.image alone');
            line('  is sufficient, and the missing upload endpoint is not a blocker.');
        }
        if (!useBvn) {
            line('  FINDING: national_id is accepted as country_identity for a Nigerian');
            line('  cardholder. No BVN capture screen is needed.');
        }
        line(`    Next: --card --holder ${ref}`);
        return;
    }

    const m = r.message.toLowerCase();

    if (/selfie_reference|id_front_reference|id_back_reference|reference/.test(m)) {
        line('  FINDING: the _reference fields ARE enforced. The upload endpoint is a hard');
        line('  dependency — ask Kora for it, and try --refs dv:<ref> once you have a DV-');
        line('  reference from POST /api/v1/identities/verifications/documents.');
    }

    if (/country_identity|national_id|bvn/.test(m)) {
        line('  FINDING: national_id is NOT accepted for a Nigerian cardholder. A BVN is');
        line('  required, which means a capture screen and a product decision.');
    }

    if (/image/.test(m)) {
        line('  NOTE: identity.image was rejected. The 1x1 test PNG may be too small, or');
        line('  they may want a data: URI prefix rather than raw base64.');
    }
}

/* ═══════════════════════════════════════════════════════════════════════
   Stage: card
   ═══════════════════════════════════════════════════════════════════════ */

async function stageCard(base: string): Promise<void> {
    head('CREATE CARD');

    if (blockWrites('create a card')) return;

    const holder = valueAfter('--holder');
    if (!holder) {
        line('  Needs --holder <cardholder reference> from the --cardholder stage.');
        return;
    }

    const amount = Number(valueAfter('--amount') ?? 5);
    const reference = `probe_card_${Date.now()}`;

    line(`  holder   ${holder}`);
    line(`  amount   ${amount} USD   (this DEBITS the issuing float)`);
    line(`  ref      ${reference}`);
    line();

    const r = await send('post', base, '/api/v1/cards', {
        body: {
            currency: 'USD',
            amount,
            card_holder_reference: holder,
            reference,
            type: 'virtual',
            brand: String(valueAfter('--brand') ?? 'visa'),
        },
    });

    show('createCard', r);
    if (r.message) line(`      ${r.message}`);
    line();

    if (r.ok) {
        line(`  ✓ keys: ${Object.keys(r.data ?? {}).join(', ')}`);
        line(`    Issuance is asynchronous — expect status "pending" and no card number yet.`);
        line(`    Next: --inspect ${reference}`);
    } else if (/insufficient/i.test(r.message)) {
        line('  The issuing float is short. Fund it from the Kora dashboard — there is no');
        line('  API for it. Nothing about the payload is wrong.');
    }
}

/* ═══════════════════════════════════════════════════════════════════════
   Stage: inspect — the PCI-scope call
   ═══════════════════════════════════════════════════════════════════════ */

/**
 * ⚠ This endpoint returns `pan` and `cvv` IN THE CLEAR.
 *
 * Kora has no decrypt flag and no masked variant: one endpoint is both "show
 * me the card" and "show me the secrets". So this stage reports the SHAPE of
 * what came back and never a digit of it. Field names, presence, lengths.
 *
 * That is not squeamishness. Probe output lands in a terminal scrollback, a
 * CI log and a shell history, and a card number in any of those has left your
 * control in a way you cannot undo.
 */
async function stageInspect(base: string): Promise<void> {
    head('INSPECT CARD  (⚠ response contains pan + cvv — neither is printed)');

    const ref = valueAfter('--inspect');
    if (!ref) {
        line('  Needs --inspect <card reference>.');
        return;
    }

    const r = await send('get', base, `/api/v1/cards/${ref}`);
    show('getCard', r);
    if (!r.ok) {
        if (r.message) line(`      ${r.message}`);
        return;
    }

    const d = r.data ?? {};
    const SENSITIVE = new Set(['pan', 'cvv', 'card_number', 'number', 'cvc', 'pin']);

    line();
    line('  fields returned:');

    for (const [k, v] of Object.entries(d)) {
        if (SENSITIVE.has(k.toLowerCase())) {
            const len = typeof v === 'string' ? v.replace(/\s+/g, '').length : 0;
            line(`    ${k.padEnd(24)} <present, ${len} chars — NOT PRINTED>`);
            continue;
        }
        if (v !== null && typeof v === 'object') {
            line(`    ${k.padEnd(24)} {${Object.keys(v as object).join(', ')}}`);
            continue;
        }
        line(`    ${k.padEnd(24)} ${JSON.stringify(v)}`);
    }

    line();
    line('  Confirm against the mapper: status, brand, balance, currency, last_four,');
    line('  first_six, expiry_month, expiry_year, date_created.');
    if (d.expiry_year !== undefined) {
        line(`  expiry_year came back as ${JSON.stringify(d.expiry_year)} — their docs show both`);
        line('  "2023" and "25" for this field, which is why toExpiry widens by century.');
    }
}

/* ═══════════════════════════════════════════════════════════════════════
   Stage: paths — /api/i vs /api/v1
   ═══════════════════════════════════════════════════════════════════════ */

/**
 * The status and events endpoints are documented under `/api/i/` while
 * everything else is `/api/v1/`. Probably a typo, but guessing wrong gives a
 * 404 that reads like a missing card — so both are tried against a card that
 * is known to exist.
 *
 * The events call is the safe discriminator: it is a read.
 */
async function stagePaths(base: string): Promise<void> {
    head('STATUS / EVENTS PATH');

    const ref = valueAfter('--paths');
    if (!ref) {
        line('  Needs --paths <card reference> for a card that exists.');
        return;
    }

    for (const prefix of ['/api/v1', '/api/i']) {
        const r = await send('get', base, `${prefix}/cards/${ref}/events`);
        show(`${prefix}/cards/:ref/events`, r);
        if (r.ok) {
            line();
            line(`  ✓ KORA_STATUS_PATH=${prefix}`);
            return;
        }
    }

    line();
    line('  Neither worked. Either the card reference is wrong or the path is a third thing.');
}

/* ═══════════════════════════════════════════════════════════════════════
   Stage: freeze — deactivate vs suspend
   ═══════════════════════════════════════════════════════════════════════ */

/**
 * Their parameter table says `action` is `activate` or `deactivate`; the
 * sample request immediately below it sends `suspend`. One is wrong, and the
 * failure is a harmless 400, so both get tried.
 */
async function stageFreeze(base: string): Promise<void> {
    head('SUSPEND VERB');

    if (blockWrites('change a card status')) return;

    const ref = valueAfter('--freeze');
    if (!ref) {
        line('  Needs --freeze <card reference>.');
        return;
    }

    const statusPath = process.env.KORA_STATUS_PATH ?? '/api/i';
    const only = valueAfter('--action');
    const actions = only ? [only] : ['deactivate', 'suspend'];

    for (const action of actions) {
        const r = await send('patch', base, `${statusPath}/cards/${ref}/status`, {
            body: { action, reason: 'probe' },
        });
        show(`action=${action}`, r);
        if (r.message) line(`      ${r.message}`);

        if (r.ok) {
            line();
            line(`  ✓ KORA_SUSPEND_ACTION=${action}`);
            line(`    returned status: ${JSON.stringify(r.data?.status ?? r.data)}`);
            line('    Re-activate with: --freeze <ref> --action activate');
            return;
        }
    }

    line();
    line('  Neither verb worked. Check KORA_STATUS_PATH with --paths first.');
}

/* ═══════════════════════════════════════════════════════════════════════
   Stage: events
   ═══════════════════════════════════════════════════════════════════════ */

async function stageEvents(base: string): Promise<void> {
    head('CARD EVENTS');

    const ref = valueAfter('--events');
    if (!ref) {
        line('  Needs --events <card reference>.');
        return;
    }

    const statusPath = process.env.KORA_STATUS_PATH ?? '/api/i';
    const r = await send('get', base, `${statusPath}/cards/${ref}/events`);
    show('listCardEvents', r);
    if (!r.ok) {
        if (r.message) line(`      ${r.message}`);
        return;
    }

    const rows: any[] = Array.isArray(r.data) ? r.data : (r.data?.events ?? r.data?.data ?? []);
    line();
    line(`  ${rows.length} event(s). Field names on the first:`);
    if (rows[0]) line(`    ${Object.keys(rows[0]).join(', ')}`);
    line();
    line('  Expect lifecycle only — no amount, no currency. Spending comes from the');
    line('  webhook stream, which is why a complete history needs both sources.');
}

/* ═══════════════════════════════════════════════════════════════════════
   Main
   ═══════════════════════════════════════════════════════════════════════ */

async function main(): Promise<void> {
    /**
     * `||`, not `??`.
     *
     * An unset KORA_BASE_URL becomes an empty string, and `?? ` only falls
     * through on null or undefined — so the empty string won this chain, every
     * request went out with a bare path, and axios answered "Invalid URL"
     * seven times while the auth stage concluded the key might be wrong.
     *
     * The lesson is the diagnosis, not the operator: a misconfiguration
     * produced a message about the key. Hence the explicit validation and the
     * source label below, so the base is never silently nothing again.
     */
    const flagBase = valueAfter('--base-url');
    const base = (flagBase || ENV_BASE || BASE_CANDIDATES[0]).replace(/\/+$/, '');
    const source = flagBase ? '--base-url' : ENV_BASE ? 'KORA_BASE_URL' : 'default guess';

    line();
    line('Kora probe');
    line(`  key     ${keyHint}`);
    line(`  base    ${base}  (${source})`);

    // Fail here rather than letting every stage report a transport error that
    // looks like an auth or network problem.
    try {
        // eslint-disable-next-line no-new
        new URL(base);
    } catch {
        line();
        line(`  ✗ "${base}" is not a usable URL. Set KORA_BASE_URL in .env:`);
        line(`      KORA_BASE_URL=${BASE_CANDIDATES[0]}`);
        line();
        process.exit(1);
    }
    line(`  env     ${IS_PRODUCTION ? 'PRODUCTION' : (process.env.NODE_ENV ?? 'development')}`);

    if (LIVE_KEY) {
        // Said on every run, not only when a write stage refuses. "env dev"
        // on the line above is about NODE_ENV and says nothing about whose
        // money this key spends.
        line();
        line('  ⚠ This is a LIVE key. NODE_ENV says nothing about that.');
        line('    Reads are fine. --cardholder, --card and --freeze will refuse');
        line('    unless you pass --force, because they create real records.');
    }

    const ran: string[] = [];

    if (has('--base')) { await stageBase(); ran.push('base'); }
    if (has('--auth')) { await stageAuth(base); ran.push('auth'); }
    if (has('--balance')) { await stageBalance(base); ran.push('balance'); }
    if (has('--schema')) { await stageSchema(base); ran.push('schema'); }
    if (has('--cardholder')) { await stageCardholder(base); ran.push('cardholder'); }
    if (has('--card')) { await stageCard(base); ran.push('card'); }
    if (has('--inspect')) { await stageInspect(base); ran.push('inspect'); }
    if (has('--paths')) { await stagePaths(base); ran.push('paths'); }
    if (has('--freeze')) { await stageFreeze(base); ran.push('freeze'); }
    if (has('--events')) { await stageEvents(base); ran.push('events'); }

    if (ran.length === 0) {
        line();
        line('  Pick a stage. In this order the first time:');
        line('    --base        which base URL answers');
        line('    --auth        which header shape the key goes in');
        line('    --balance     is the issuing float funded');
        line('    --schema      make the API describe its own validation (creates nothing)');
        line('    --cardholder  [--refs none|empty|dv:REF]  the image-reference question');
        line('    --card        --holder <ref> [--amount 5] [--brand visa]');
        line('    --inspect     <ref>   (never prints a PAN or CVV)');
        line('    --paths       <ref>   /api/i vs /api/v1');
        line('    --freeze      <ref> [--action deactivate|suspend|activate]');
        line('    --events      <ref>');
        line();
        line('  Set KORA_BASE_URL in .env rather than passing --base-url each time.');
        line('  --force is needed for write stages when NODE_ENV=production OR the key is live.');
    }

    // Reported at the END, where it is still on screen after the stage output
    // rather than scrolled away above it.
    if (missingValues.length) {
        line();
        for (const flag of missingValues) {
            line(`  ⚠ ${flag} was given no value — it was ignored and the default used.`);
        }
    }

    line();
}

/**
 * Top-level catch.
 *
 * Without it an unhandled rejection prints the whole error — and for an axios
 * failure that includes the request config and the Authorization header. That
 * is not hypothetical: it is how a secret key reached this project's shell
 * history once already.
 */
main().catch((e: any) => {
    console.error(`probe failed: ${String(e?.message ?? e)}`);
    process.exit(1);
});