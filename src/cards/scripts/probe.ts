/* eslint-disable no-console */
// src/cards/scripts/probe.ts
//
// Talks to Payshiga directly — no adapter, no Prisma, no app — and answers
// the three things their documentation does not.
//
//   1. Is the Authorization header a bare key or `Bearer <key>`?
//   2. What are the card object's real field names? (mapper.ts is guessing)
//   3. Does /customers/create accept a Nigerian customer with no BVN?
//
//   npx ts-node src/cards/scripts/probe.ts --auth
//   npx ts-node src/cards/scripts/probe.ts --customer
//   npx ts-node src/cards/scripts/probe.ts --card <customerId>
//   npx ts-node src/cards/scripts/probe.ts --inspect <cardId>
//   npx ts-node src/cards/scripts/probe.ts --reveal  <cardId>
//   npx ts-node src/cards/scripts/probe.ts --manage  <cardId>
//   npx ts-node src/cards/scripts/probe.ts --txns
//   npx ts-node src/cards/scripts/probe.ts --all
//
// ── It never prints a card number ─────────────────────────────────────
//
// --reveal exists to learn FIELD NAMES, which it can do without showing a
// single digit. It prints each key, its type, and a shape ("16 digits",
// "3 digits"), and nothing else. A probe that dumps a live PAN into a
// terminal puts it in scrollback, in the shell history file, and in
// whatever captures CI output — and the whole reason this folder is careful
// about reveals would be undone by the script written to test them.
//
// Point it at SANDBOX. In live, every --customer run costs ₦50.

// Side-effect import, and it has to be the FIRST one.
//
// This script does not boot the app, so nothing else reads .env — the
// live-activity scripts only got their variables because they import
// config/env.config, which loads it on the way past. Without this line the
// probe reports both variables missing on a machine where they are plainly
// set, because they are set in a FILE and not in the shell.
//
// Harmless when they really are exported in the environment: dotenv does not
// overwrite a variable that already exists.
import 'dotenv/config';

import axios from 'axios';

/**
 * Declared rather than pulled from @types/node.
 *
 * This project's tsconfig narrows `types`, so the node globals are only
 * visible when something in the import graph drags them in — which is why
 * the live-activity scripts compile (they import Prisma, which references
 * them) and this one did not (it imports axios and nothing else).
 *
 * Three members, declared where they are used. Adding "node" to the tsconfig
 * `types` array would also work, but that changes what every file in the
 * project sees in order to fix one script.
 */
declare const process: {
    env: Record<string, string | undefined>;
    argv: string[];
    exit(code?: number): never;
};

const BASE = process.env.PAYSHIGA_BASE_URL ?? '';
const KEY = process.env.PAYSHIGA_SECRET_KEY ?? '';

const args = process.argv.slice(2);
const has = (f: string) => args.includes(f);
const valueAfter = (f: string) => {
    const i = args.indexOf(f);
    if (i < 0) return undefined;
    const next = args[i + 1];
    // A flag is not a value. `--inspect --reveal` used to read "--reveal" as
    // a card id and then ask Payshiga for a card called that, which 404s in
    // a way that looks like the card is missing rather than like the
    // arguments were misread.
    return next && !next.startsWith('--') ? next : undefined;
};
const ALL = has('--all');

const ok = (s: string) => console.log(`  \x1b[32mPASS\x1b[0m  ${s}`);
const bad = (s: string) => console.log(`  \x1b[31mFAIL\x1b[0m  ${s}`);
const info = (s: string) => console.log(`        ${s}`);
const head = (n: number, s: string) => console.log(`\n${n}. ${s}`);

if (!BASE || !KEY) {
    console.error('\nPAYSHIGA_BASE_URL and PAYSHIGA_SECRET_KEY must be set.\n');
    process.exit(1);
}

/**
 * The header carrying the key, and its value.
 *
 * Discovered by stage 1 and then reused by every later stage — otherwise a
 * probe that successfully identifies the header still fails every call after
 * it, which is what the first run of this script did.
 */
let AUTH: { header: string; value: string } = {
    // `api-key`, confirmed against a working curl. The search below stays
    // for the next provider, and for the day this changes.
    header: process.env.PAYSHIGA_AUTH_HEADER ?? 'api-key',
    value: KEY,
};

const call = (header: string, value: string) =>
    axios.create({
        baseURL: BASE,
        headers: { [header]: value, 'Content-Type': 'application/json' },
        timeout: 20000,
        // Never throw on a STATUS: a 401 is an answer here, not a failure.
        // Connection errors still throw, which is what send() is for.
        validateStatus: () => true,
        // IPv4 only.
        //
        // api.payshiga.com is behind Cloudflare and resolves to both
        // families. A real run produced EHOSTUNREACH on both AAAA records
        // and ETIMEDOUT on both A records — the v6 attempts were never going
        // to work from this network, and Node's happy-eyeballs tries them
        // anyway, so half the wait was spent on addresses with no route.
        family: 4,
    });

type Res = { status: number; data: any; netError?: string };

/**
 * Run a request and never throw.
 *
 * A connection failure is not a validation result, and axios reports one by
 * throwing an object several hundred lines long containing the full request
 * — headers included, which on this API means the secret key printed to the
 * terminal. A probe that leaks the key while reporting a timeout is worse
 * than one that says "ETIMEDOUT".
 */
async function send(fn: () => Promise<any>): Promise<Res> {
    try {
        const r = await fn();
        return { status: r.status, data: r.data };
    } catch (e: any) {
        const codes = [e?.code, ...((e?.errors ?? []) as any[]).map((x) => x?.code)]
            .filter(Boolean)
            .filter((c, i, a) => a.indexOf(c) === i);
        return { status: 0, data: null, netError: codes.join(' / ') || e?.message || 'unknown' };
    }
}

/** True when the request never reached Payshiga at all. */
function netFailed(r: Res, where: string): boolean {
    if (!r.netError) return false;
    bad(`${where} — could not reach ${BASE}`);
    info(`${r.netError}`);
    info('Transient from this network before: the same host answered minutes earlier.');
    info('Retry, or try another connection.');
    return true;
}

const api = () => call(AUTH.header, AUTH.value);

/**
 * Header names worth trying, in rough order of likelihood.
 *
 * "Request is missing secret key" is not the wording an API uses when a
 * header is present but malformed — it is the wording for a header it never
 * found. So the question is the NAME, not the format, and the fastest way to
 * settle a name is to ask for all of them once rather than guess twice.
 *
 * The key itself is prefixed `shg_sk_`, which is Shiga plus secret-key, so
 * the vendor-prefixed variants are plausible even though nothing documents
 * them.
 */
const AUTH_CANDIDATES: Array<[string, string]> = [
    // Whatever PAYSHIGA_AUTH_HEADER names goes first, so telling the probe
    // the answer costs one request instead of ten.
    ...(process.env.PAYSHIGA_AUTH_HEADER
        ? ([[process.env.PAYSHIGA_AUTH_HEADER, KEY]] as Array<[string, string]>)
        : []),
    ['api-key', KEY],
    ['secret-key', KEY],
    ['x-secret-key', KEY],
    ['secretKey', KEY],
    ['x-api-key', KEY],
    ['shiga-secret-key', KEY],
    ['x-shiga-secret-key', KEY],
    ['payshiga-secret-key', KEY],
    ['Authorization', KEY],
    ['Authorization', `Bearer ${KEY}`],
];

/** Field names and shapes. Never values that could be sensitive. */
function describe(obj: Record<string, any>, indent = '        '): void {
    if (!obj || typeof obj !== 'object') {
        info('(not an object)');
        return;
    }
    for (const [k, v] of Object.entries(obj)) {
        const sensitive = /pan|cardnumber|number|cvv|cvc|securitycode|pin/i.test(k);
        let shown: string;

        if (v === null || v === undefined) shown = 'null';
        else if (sensitive) {
            // Shape only. This is the whole trick: a mapper needs the NAME
            // and the FORM, and neither requires seeing the digits.
            const digits = String(v).replace(/\D/g, '').length;
            shown = `\x1b[33m<${digits} digits, hidden>\x1b[0m`;
        } else if (typeof v === 'object') shown = Array.isArray(v) ? `[${v.length} items]` : '{…}';
        else shown = `${JSON.stringify(v)}`;

        console.log(`${indent}${k.padEnd(24)} ${typeof v === 'object' && v !== null ? '' : `(${typeof v}) `}${shown}`);
    }
}

/* ═══════════════════════════════════════════════════════════════════ */

async function stageAuth(): Promise<boolean> {
    head(1, 'Which header carries the secret key');
    info('"Request is missing secret key" means the header was never found,');
    info('so the unknown is its NAME. Trying the plausible set.\n');

    // GET /cards is the cheapest authenticated call — no side effects, no fee.
    for (const [header, value] of AUTH_CANDIDATES) {
        const label = value.startsWith('Bearer ') ? `${header}: Bearer …` : `${header}`;
        try {
            const res = await send(() => call(header, value).get('/cards'));
            if (res.netError) { bad(`${label.padEnd(22)} -> ${res.netError}`); continue; }
            const line = `${label.padEnd(22)} -> ${res.status} ${res.data?.message ?? ''}`;

            // Only a 2xx proves the key was accepted.
            //
            // The first version treated "not 401" as success, and a 405
            // Method Not Allowed sailed through as "found it" — a status
            // that says nothing about authentication, since the endpoint
            // refused the verb before ever looking at the header. Anything
            // 400 and above is not an answer to this question.
            if (res.status >= 400) {
                bad(line);
                continue;
            }

            ok(line);
            AUTH = { header, value };
            info('');
            info(`\x1b[32mFound it: ${header}\x1b[0m — remaining stages will use this.`);
            info('');
            info('In client.ts, change the axios headers to:');
            info(`    { '${header}': config.PAYSHIGA_SECRET_KEY, 'Content-Type': 'application/json' }`);
            if (value.startsWith('Bearer ')) {
                info('…and put the "Bearer " prefix in the env var, not the code.');
            }
            return true;
        } catch (e: any) {
            bad(`${label.padEnd(22)} -> ${e.code ?? e.message}`);
        }
    }

    info('');
    info('\x1b[31mNone of them authenticated.\x1b[0m Two things worth checking before');
    info('trying more names:');
    info('  · is this key for THIS environment? api.payshiga.com is production,');
    info('    and a sandbox key will 401 there however it is sent');
    info('  · does the account need the key activated, or an IP allowlisted?');
    info('');
    info('If you learn the header name from Payshiga, skip the search with:');
    info('    PAYSHIGA_AUTH_HEADER=<name> npx ts-node src/cards/scripts/probe.ts --all');
    return false;
}

/**
 * Find the business wallet and read its balance.
 *
 * "Insufficient balance" is a useless error without a number beside it — it
 * cannot distinguish a deposit that has not settled from one that landed in
 * a different wallet from a card that costs more than expected. Payshiga
 * must expose the balance somewhere; nothing in the documentation handed
 * over says where, so the plausible paths are tried.
 *
 * All GETs. A 404 costs nothing and rules a path out.
 */
async function stageBalance(): Promise<void> {
    head(0, 'Business wallet');

    const paths = [
        '/wallets', '/wallet', '/balance', '/balances',
        '/business/wallet', '/business/balance',
        '/businesses/wallet', '/account/balance', '/accounts/balance',
    ];

    let found = false;
    for (const path of paths) {
        const res = await send(() => api().get(path));
        if (res.netError) { bad(`${path.padEnd(22)} -> ${res.netError}`); continue; }
        if (res.status === 404) continue;          // not a path; say nothing
        if (res.status >= 400) {
            info(`${path.padEnd(22)} -> ${res.status} ${res.data?.message ?? ''}`);
            continue;
        }

        found = true;
        ok(`${path.padEnd(22)} -> ${res.status}`);
        const d = res.data?.data ?? res.data;
        if (Array.isArray(d)) {
            for (const w of d) {
                info(`  ${String(w?.currency ?? '?').padEnd(5)} ${w?.balance ?? w?.availableBalance ?? '?'}`);
            }
        } else if (d && typeof d === 'object') {
            describe(d);
        }
    }

    if (!found) {
        info('No balance endpoint among the paths tried. Ask Payshiga which one,');
        info('or read it from the dashboard.');
    }

    // Whether the deposit arrived at all, which the ledger can answer even
    // when the balance endpoint cannot be found.
    const tx = await send(() => api().get('/transactions', { params: { list: 5, page: 1, type: 'CREDIT' } }));
    if (!tx.netError && tx.status < 400) {
        const d = tx.data?.data ?? {};
        const key = Object.keys(d).find((k) => Array.isArray((d as any)[k]));
        const rows: any[] = key ? (d as any)[key] : [];
        info('');
        info(`recent credits: ${rows.length} (meta ${JSON.stringify(d.meta ?? {})})`);
        for (const r of rows.slice(0, 5)) {
            info(`  ${r.createdAt ?? '?'}  ${r.currency ?? '?'} ${r.amount ?? '?'}  ${r.status ?? '?'}  ${r.description ?? ''}`);
        }
        if (rows.some((r) => String(r.status).toUpperCase() === 'PENDING')) {
            info('');
            info('\x1b[33mA credit is still PENDING — an unsettled deposit is not spendable.\x1b[0m');
        }
    }
}

async function stageCustomer(): Promise<string | null> {
    head(2, 'Create a customer — no BVN');
    info('The real question: does Payshiga enforce BVN for country=NG?');
    info('Sandbox passes every KYC regardless, so a PASS here proves the');
    info('request SHAPE is right and nothing about live behaviour.\n');

    const stamp = Date.now();
    const body = {
        email: `probe+${stamp}@vyre.africa`,
        firstName: 'Probe',
        lastName: 'Tester',
        phoneNumber: '+2348131911964',
        city: 'Lagos',
        state: 'Lagos',
        country: 'NG',
        zipCode: '100001',
        line1: '1 Probe Street',
        dateOfBirth: '1995-01-01',
        reference: `vyre_probe_${stamp}`,
        // bvn deliberately absent — that IS the test.
    };

    const res = await send(() => api().post('/customers/create', body));
    if (netFailed(res, 'POST /customers/create')) return null;

    if (res.status >= 400) {
        bad(`${res.status} ${res.data?.message ?? ''}`);
        if (/bvn/i.test(JSON.stringify(res.data ?? {}))) {
            info('');
            info('\x1b[33mBVN is enforced.\x1b[0m Card issuance needs a BVN step before it,');
            info('or an agreement with Payshiga to accept NIN instead.');
        }
        return null;
    }

    const data = res.data?.data ?? {};
    ok(`${res.status} — customer ${data.id}`);
    info(`status ${data.status}${data.reason ? ` · reason: ${data.reason}` : ''}`);
    info('');
    info('Fields returned:');
    describe(data);
    return data.id ?? null;
}

/**
 * Enumerate /cards/generate's real schema without creating anything.
 *
 * Two facts make this free and reliable:
 *
 *   a rejected request creates no card and costs nothing, and
 *   Payshiga reports EVERY validation failure in one comma-joined string
 *   ("amount must not be less than 5,label must be a string")
 *
 * So one deliberately invalid payload returns the whole validation surface
 * at once. That is how `label` was found — required, and absent from the
 * documented body — and the same trick settles whether a currency field
 * exists, since Payshiga issues both naira and dollar cards while the
 * documented body has nowhere to say which.
 *
 * Every probe below is designed to FAIL. A 2xx here means a card was
 * created by accident, and the stage says so loudly.
 */
async function stageDiscoverGenerate(customerId: string): Promise<void> {
    head(3, 'Discover the generate schema — nothing is created');
    info('Each request is deliberately invalid, so each one is free.\n');

    const base = { customerId, brand: 'VISA', type: 'virtual' as const };

    const probes: Array<[string, Record<string, any>]> = [
        // Everything wrong at once: the reply lists every required field.
        ['all fields invalid', { ...base, amount: 0, reference: '' }],

        // Does a currency field exist and get validated? An error naming
        // "currency" proves the field; an error listing allowed values gives
        // the vocabulary. Silence about it means the field is ignored, and
        // currency is decided some other way — by the customer, or by brand.
        ['currency: "XXX"', { ...base, amount: 0, label: 'probe', reference: `d_${Date.now()}`, currency: 'XXX' }],

        // Same question, different spelling. APIs disagree about this one.
        ['cardCurrency: "XXX"', { ...base, amount: 0, label: 'probe', reference: `d_${Date.now()}`, cardCurrency: 'XXX' }],

        // `type` is a one-member enum (virtual). Payshiga has confirmed
        // physical cards are not built yet, so there is nothing left to ask
        // here — re-add a probe if that changes.
        ['type: "physical"', { ...base, type: 'physical', amount: 0, label: 'probe', reference: `d_${Date.now()}` }],

        // Is brand validated, and is MASTERCARD available?
        ['brand: "AMEX"', { ...base, brand: 'AMEX', amount: 0, label: 'probe', reference: `d_${Date.now()}` }],
    ];

    for (const [name, body] of probes) {
        const res = await send(() => api().post('/cards/generate', body));
        if (res.netError) { bad(`${name.padEnd(22)} -> ${res.netError}`); continue; }
        const msg = res.data?.message ?? JSON.stringify(res.data ?? {});

        if (res.status < 300) {
            bad(`${name.padEnd(22)} -> ${res.status} \x1b[31mA CARD WAS CREATED\x1b[0m`);
            info(`  id ${res.data?.data?.id ?? '(unknown)'} — freeze or note it`);
            continue;
        }

        ok(`${name.padEnd(22)} -> ${res.status} ${msg}`);
    }

    info('');
    info('Read the messages above for: which fields are required, whether a');
    info('currency field exists, and which brands and types are accepted.');
    info('A field mentioned in an error EXISTS. One never mentioned does not.');
}

async function stageCard(customerId: string): Promise<string | null> {
    head(3, 'Generate a card');

    // Explicit, because the default is not ours to assume.
    //
    // The first attempt sent no currency and failed with "Insufficient
    // balance" against a wallet holding naira — which fits Payshiga
    // defaulting to USD, where `amount: 5` is five dollars and needs roughly
    // ₦8,000 behind it rather than ₦5. Naming the currency removes that
    // guess from the test entirely.
    const currency = (valueAfter('--currency') ?? 'NGN').toUpperCase();

    /**
     * The opening balance, and why it is not simply 5.
     *
     * Payshiga's validator says "amount must not be less than 5" and that
     * floor is currency-agnostic — five dollars is a real card, five naira
     * is about half a US cent. A ₦5 request failed with "Insufficient
     * balance" against a wallet holding ₦19,750, which does not fit the
     * wallet being short.
     *
     * The reading that does fit: "balance" is the CARD's, not the wallet's.
     * If issuance takes a fee out of the amount loaded, then ₦5 minus any
     * fee is negative, and the validator's floor of 5 is a syntactic check
     * that never looks at the currency.
     *
     * So the amount is a flag. There is no safe way to ladder upward looking
     * for the threshold — the first value that clears it creates a real card
     * and spends real money — which is why this is a deliberate choice
     * rather than a search.
     */
    const amount = Number(valueAfter('--amount') ?? 5);

    const stamp = Date.now();
    info(`currency ${currency}, amount ${amount}, brand VISA`);
    const res = await send(() => api().post('/cards/generate', {
        customerId,
        brand: 'VISA',
        currency,
        reference: `vyre_card_probe_${stamp}`,
        amount,
        // Required, and absent from the documented request body entirely.
        // Live: "label must be a string".
        label: 'Vyre probe',
        type: 'virtual',
    }));
    if (netFailed(res, 'POST /cards/generate')) return null;

    if (res.status >= 400) {
        const msg = String(res.data?.message ?? '');
        bad(`${res.status} ${msg}`);

        // 422 + "insufficient" is the business wallet, not the request. It
        // is an operational condition on OUR account — nothing about the
        // customer, the currency or the payload is wrong, and retrying
        // changes nothing until the wallet is funded. The adapter maps this
        // to BUSINESS_WALLET_SHORT for exactly this reason.
        if (res.status === 422 && /insufficient|balance|wallet|fund/i.test(msg)) {
            info('');
            info('\x1b[33mThis is the Payshiga business wallet, not the request.\x1b[0m');
            info(`The card was requested in ${currency}, so it draws on the ${currency} wallet —`);
            info('a balance in another currency does not count toward it.');
            info('');
            info(`  · --amount <n>         ${amount} may be below the real minimum for ${currency};`);
            info('                         the ">= 5" in their validator ignores currency');
            info('  · --balance            what each wallet actually holds');
            info('  · --currency NGN|USD   issue against the wallet you have funded');
            info('');
            info('The ₦50 KYC check also drew on the naira wallet earlier.');
        }
        return null;
    }

    const data = res.data?.data ?? {};
    ok(`${res.status} — card ${data.id ?? '(no id field!)'}`);
    info('');
    info('\x1b[36mFields on the generate response — mapper.ts guesses these:\x1b[0m');
    describe(data);
    return data.id ?? null;
}

/**
 * Borrow a card that already exists, rather than creating one.
 *
 * Everything stages 4 to 6 need to learn — real field names, the status
 * vocabulary, whether `decrypt` actually does anything — can be read off ANY
 * card on the account. Creating one is only necessary when there are none,
 * and on production that is \u20a650 for the customer plus the card's opening
 * balance. So: look first, spend second.
 *
 * GET /cards is business-wide, so this may pick a card belonging to another
 * customer. For reading metadata that is fine. It is also exactly why
 * --manage is not run against a borrowed card: locking a stranger's live
 * card to discover what status string comes back is not a reasonable way to
 * find out.
 */
async function borrowExistingCard(): Promise<string | null> {
    const res = await send(() => api().get('/cards'));
    if (res.netError) return null;
    if (res.status >= 400) return null;

    const data = res.data?.data;
    const cards: any[] = Array.isArray(data) ? data : (data?.cards ?? data?.data ?? []);
    if (!cards.length) return null;

    const id = cards[0]?.id ?? cards[0]?.cardId;
    if (!id) return null;

    info(`Borrowed an existing card (${cards.length} on the account) \u2014 nothing created.`);
    return String(id);
}

async function stageInspect(cardId: string): Promise<void> {
    head(4, 'GET /cards/{id} — masked');

    const res = await send(() => api().get(`/cards/${cardId}`, { params: { decrypt: false } }));

    if (netFailed(res, 'request')) return;
    if (res.status >= 400) return bad(`${res.status} ${res.data?.message ?? ''}`);

    ok(`${res.status}`);
    info('');
    info('\x1b[36mThese names go into mapper.ts toCard():\x1b[0m');
    describe(res.data?.data ?? {});

    const d = res.data?.data ?? {};
    const missing = ['status', 'balance', 'brand'].filter(
        (k) => !Object.keys(d).some((kk) => kk.toLowerCase().includes(k)),
    );
    if (missing.length) {
        info('');
        info(`\x1b[33mNo obvious field for: ${missing.join(', ')}\x1b[0m — check the names above.`);
    }
}

async function stageReveal(cardId: string): Promise<void> {
    head(5, 'GET /cards/{id}?decrypt=true — names only');
    info('No digits are printed. Only which keys exist and how long they are.\n');

    const res = await send(() => api().get(`/cards/${cardId}`, { params: { decrypt: true } }));

    if (netFailed(res, 'request')) return;
    if (res.status >= 400) return bad(`${res.status} ${res.data?.message ?? ''}`);

    const data = res.data?.data ?? {};
    ok(`${res.status}`);
    info('');
    describe(data);

    const keys = Object.keys(data).map((k) => k.toLowerCase());
    const hasPan = keys.some((k) => /pan|cardnumber|number/.test(k));
    const hasCvv = keys.some((k) => /cvv|cvc|securitycode/.test(k));

    info('');
    (hasPan ? ok : bad)(`PAN field ${hasPan ? 'present' : 'MISSING — reveal cannot work'}`);
    (hasCvv ? ok : bad)(`CVV field ${hasCvv ? 'present' : 'MISSING — card unusable online'}`);

    // Does decrypt actually change anything? If the masked and decrypted
    // responses are identical, the parameter is not doing what we assume and
    // revealCard would quietly return a masked card forever.
    const masked = await send(() => api().get(`/cards/${cardId}`, { params: { decrypt: false } }));
    const same = JSON.stringify(masked.data?.data ?? {}) === JSON.stringify(data);
    (same ? bad : ok)(
        same
            ? 'decrypt=true returned the SAME body as decrypt=false — the flag is not working'
            : 'decrypt=true returns a different body than decrypt=false',
    );
}

async function stageManage(cardId: string): Promise<void> {
    head(6, 'Label, lock, unlock');

    const label = await send(() => api().put(`/cards/${cardId}/label`, { label: 'Probe label' }));
    (label.status < 400 ? ok : bad)(`PUT /label  -> ${label.status} ${label.data?.message ?? ''}`);

    const lock = await send(() => api().put(`/cards/${cardId}/lock`));
    (lock.status < 400 ? ok : bad)(`PUT /lock   -> ${lock.status} ${lock.data?.message ?? ''}`);

    // Read back rather than trusting the 200: the status field is what the
    // mapper keys on, and this is the only way to learn what a locked card
    // actually reports. toStatus() is guessing at that vocabulary too.
    const after = await send(() => api().get(`/cards/${cardId}`, { params: { decrypt: false } }));
    const st = (after.data?.data ?? {}).status ?? (after.data?.data ?? {}).cardStatus;
    info(`locked card reports status: \x1b[36m${JSON.stringify(st)}\x1b[0m  <- add to toStatus()`);

    const unlock = await send(() => api().put(`/cards/${cardId}/unlock`));
    (unlock.status < 400 ? ok : bad)(`PUT /unlock -> ${unlock.status} ${unlock.data?.message ?? ''}`);
}

async function stageTxns(): Promise<void> {
    head(7, 'GET /transactions');

    const res = await send(() => api().get('/transactions', { params: { list: 5, page: 1 } }));

    if (netFailed(res, 'request')) return;
    if (res.status >= 400) return bad(`${res.status} ${res.data?.message ?? ''}`);

    const data = res.data?.data ?? {};

    // The documented shape is { transactions: [...], meta: {...} }, but a live
    // call returned meta.totalItems = 2 alongside an empty `transactions`.
    // One of those is wrong, so find the array rather than assume its name.
    const arrayKey = Object.keys(data).find((k) => Array.isArray((data as any)[k]));
    const rows: any[] = arrayKey ? (data as any)[arrayKey] : [];

    ok(`${res.status} — ${rows.length} row(s), meta ${JSON.stringify(data.meta ?? {})}`);
    info(`envelope keys: ${Object.keys(data).join(', ')}`);
    info(`rows found under: ${arrayKey ?? 'NOTHING — no array in the envelope'}`);
    if (!arrayKey && (data as any).meta?.totalItems > 0) {
        info('\x1b[33mmeta claims rows exist but none are in the body.\x1b[0m');
        info('Raw envelope below so the real shape is visible:');
        describe(data);
    }

    const withCard = rows.filter((r) => r.cardId);
    info(`${withCard.length} of ${rows.length} carry a cardId`);

    // The capability claim, tested rather than assumed. If an undocumented
    // cardId filter works, canFilterTransactionsByCard flips to true and card
    // history stops having to be rebuilt from webhooks.
    if (withCard.length) {
        const id = withCard[0].cardId;
        const filtered = await send(() => api().get('/transactions', { params: { list: 5, page: 1, cardId: id } }));
        const got: any[] = filtered.data?.data?.transactions ?? [];
        const honoured = got.length > 0 && got.every((r) => r.cardId === id);
        (honoured ? ok : bad)(
            honoured
                ? 'UNDOCUMENTED cardId filter WORKS — set canFilterTransactionsByCard: true'
                : 'cardId filter ignored, as documented — card history must come from webhooks',
        );
    } else {
        info('No card rows yet — run again after the card has been charged.');
    }

    if (rows[0]) {
        info('');
        info('Row shape:');
        describe(rows[0]);
    }
}

/* ═══════════════════════════════════════════════════════════════════ */

(async () => {
    console.log(`\nPayshiga probe · ${BASE}`);
    console.log(`key ${KEY.slice(0, 6)}…${KEY.slice(-4)} (${KEY.length} chars)`);

    // ── The production guard gates SPENDING, not the whole run ────────
    //
    // An earlier version refused everything on a non-sandbox host, which
    // blocked stage 1 — a read-only GET that costs nothing and answers the
    // only question that mattered. Reading on production is fine; creating a
    // customer is ₦50 of real money and creating a card moves real funds.
    const LIVE = !/sandbox|test|staging|dev/i.test(BASE);
    const maySpend = !LIVE || has('--yes');

    if (LIVE) {
        console.log(`\n\x1b[33m⚠ ${BASE} looks like PRODUCTION.\x1b[0m`);
        console.log(
            maySpend
                ? '  --yes given: customer and card creation WILL spend real money.'
                : '  Read-only stages will run. --customer and --card need --yes.',
        );
    }

    // Cheap, read-only, and the first thing worth knowing before anything
    // that spends: a wallet that cannot cover the card makes every later
    // stage fail with a message about the request.
    if (has('--balance') || ALL || ((has('--card') || has('--customer')) && LIVE)) {
        await stageBalance();
    }

    if (has('--auth') || ALL) {
        const found = await stageAuth();
        // Every later stage authenticates the same way, so continuing after a
        // failed search just prints the same 401 eight more times.
        if (!found) {
            console.log('\nStopping: nothing else can authenticate until the header is known.\n');
            return;
        }
    }

    let customerId = valueAfter('--card');
    if (has('--customer') || ALL) {
        if (maySpend) customerId = (await stageCustomer()) ?? undefined;
        else {
            head(2, 'Create a customer — SKIPPED');
            info('Costs ₦50 on production. Re-run with --yes, or point at sandbox.');
        }
    }

    // Free, and it tells the paid stage below what to send.
    if ((has('--discover') || ALL) && customerId) await stageDiscoverGenerate(customerId);

    let cardId = valueAfter('--inspect') ?? valueAfter('--reveal') ?? valueAfter('--manage');
    if ((has('--card') || ALL) && customerId) {
        if (maySpend) cardId = (await stageCard(customerId)) ?? undefined;
        else {
            head(3, 'Generate a card — SKIPPED');
            info('Moves real funds on production. Re-run with --yes.');
        }
    }

    // Nothing created, nothing passed — see whether the account already has
    // a card we can read. Free, and it is the whole point of stages 4-6.
    let borrowed = false;
    if (!cardId && (has('--inspect') || has('--reveal') || ALL)) {
        const existing = await borrowExistingCard();
        if (existing) {
            cardId = existing;
            borrowed = true;
        }
    }

    if (cardId) {
        if (has('--inspect') || ALL) await stageInspect(cardId);
        if (has('--reveal') || ALL) await stageReveal(cardId);

        if (has('--manage') || ALL) {
            if (borrowed) {
                head(6, 'Label, lock, unlock — SKIPPED');
                info("This card was borrowed from the account and may be someone's live card.");
                info('Pass --manage <cardId> explicitly against one you own.');
            } else {
                await stageManage(cardId);
            }
        }
    } else if (has('--inspect') || has('--reveal') || has('--manage')) {
        bad('No card on the account and none created.');
        info('Either --yes to create one, or point PAYSHIGA_BASE_URL at sandbox.');
    }

    if (has('--txns') || ALL) await stageTxns();

    if (!args.length) {
        console.log('\nFlags: --auth --balance --customer --discover --card <customerId> --inspect <cardId>');
        console.log('       --reveal <cardId> --manage <cardId> --txns --all\n');
    } else {
        console.log('\nCollapse each pick() in mapper.ts to the names printed above.\n');
    }
})().catch((e: any) => {
    // Last resort. Nothing should reach here now that every request goes
    // through send(), but an unhandled rejection prints the whole axios
    // object — and its `config.headers` contains the api-key in clear text.
    console.error(`\nProbe aborted: ${e?.code ?? e?.message ?? 'unknown error'}`);
    console.error('(full object suppressed — it contains the API key)\n');
    process.exit(1);
});