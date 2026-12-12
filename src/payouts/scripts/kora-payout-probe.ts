// Side-effect import, first — a standalone script loads no .env on its own.
import 'dotenv/config';

/* eslint-disable no-console */
// src/payouts/scripts/kora-payout-probe.ts
//
// Finds out what Kora's payout API actually is, before a line of adapter is
// written against what their documentation says it is.
//
//   npx ts-node src/payouts/scripts/kora-payout-probe.ts --auth
//   npx ts-node src/payouts/scripts/kora-payout-probe.ts --banks NG
//   npx ts-node src/payouts/scripts/kora-payout-probe.ts --balance
//   npx ts-node src/payouts/scripts/kora-payout-probe.ts --resolve 0123456789 058
//   npx ts-node src/payouts/scripts/kora-payout-probe.ts --schema
//
// ── Why this exists, and why it comes first ─────────────────────────
//
// On the card integration their published field table was wrong about at
// least six things: `phone` was really `phone_number` and required when the
// table said optional, validation errors came back 422 not 400, the identity
// image had to be a data URL rather than raw base64, `national_id` was
// rejected as an enum value, and four field minimums were undocumented.
//
// Twice a test suite of mine was green while the live API refused the exact
// payload it asserted — because the test encoded the documentation. A test
// that asserts vendor docs rather than vendor behaviour is worse than no
// test, and the cost was paid in live debugging.
//
// The cheapest fix turned out to be deliberate failure. One intentionally
// invalid payload against a 422 enumerates real field names, which are
// required, their enums and their minimums, for free and without moving
// money. `--schema` does that for disbursement. Everything the adapter then
// hardcodes will have come from the API, not from a document.
//
// ── Already settled by a live run on 30 Nov ─────────────────────────
//
//   · Base path is https://api.korapay.com/merchant — /api/v1/balances
//     answers 200 with the envelope. /api/v1/balance does not exist.
//
//   · TWO KEYS. /api/v1/misc/* refuses the secret key with 401 "Invalid
//     authentication token" while /api/v1/balances accepts it. Their docs
//     show pk_live_… on the payout-country and mobile-money endpoints.
//
//   · Name enquiry is POST /api/v1/misc/banks/resolve with { bank, account }.
//     Proved by status code, not by a field list: that shape returned 400
//     "We couldn't find this bank account" — validated and looked up — while
//     bank_code/account_number and bankCode/accountNumber both got 422.
//
//   · `bank` accepts BOTH the 3-digit legacy code and the 6-digit NIBSS
//     code, and normalises internally. Access Bank resolved identically on
//     044 and 000014, echoing back whichever was sent. 92 of 285 NG banks
//     have differing values in the two columns, so this mattered: it means
//     saved beneficiaries need NO remapping whichever generation of code
//     they hold. An unknown code is a 404 "Invalid bank provided", so the
//     bank value is validated independently of the account.
//
//   · Balances come back as per-currency pots with available_balance and
//     pending_balance, plus issuing_balance under USD only. A payout must
//     read available_balance and must not be able to spend the card float.
//
// ── Nothing here moves money ────────────────────────────────────────
//
// There is no stage that completes a transfer. `--schema` sends a payload
// built to be rejected, and the live-key guard below refuses to run it on a
// live key at all. Reading balances, banks and name enquiry are all
// non-mutating.

import axios, { AxiosError } from 'axios';

declare const process: {
    argv: string[];
    env: Record<string, string | undefined>;
    exit(code?: number): never;
};
declare const console: { log(...a: unknown[]): void; error(...a: unknown[]): void };

/* ═══════════════════════════════════════════════════════════════════════
   Setup
   ═══════════════════════════════════════════════════════════════════════ */

const argv = process.argv.slice(2);
const has = (f: string) => argv.includes(f);

function valueAfter(flag: string): string | undefined {
    const i = argv.indexOf(flag);
    if (i === -1) return undefined;
    const next = argv[i + 1];
    return next && !next.startsWith('--') ? next : undefined;
}

/**
 * EVERY occurrence of a repeatable flag.
 *
 * `--mmo GH --mmo KE` previously ran GH only: `valueAfter` finds the first
 * index and stops, so the second pair was read, accepted and silently
 * dropped. A flag that is quietly ignored is worse than one that errors —
 * the output looked complete.
 */
/**
 * Every value belonging to a flag, however it was written.
 *
 * Handles both `--mmo KE GH` and `--mmo KE --mmo GH`, because people write
 * both and a flag that accepts a list should accept a list.
 *
 * ── Fixed twice, and the second time cost a real run ─────────────────
 *
 * The first version read only `argv[i + 1]`, so `--mmo GH --mmo KE` ran GH
 * and dropped KE without a word. That was fixed by scanning every
 * occurrence — but it still read only ONE token per occurrence, so
 * `--countries UGX TZS RWF XOF ZMW EGP` probed UGX and silently discarded
 * five currencies. A probe whose job is to find out what is true must not
 * quietly do less than it was asked.
 */
function allValuesAfter(flag: string, fallback: string): string[] {
    const found: string[] = [];

    for (let i = 0; i < argv.length; i += 1) {
        if (argv[i] !== flag) continue;

        // Take every following token up to the next flag, not just the first.
        for (let j = i + 1; j < argv.length; j += 1) {
            const value = argv[j];
            if (!value || value.startsWith('--')) break;
            found.push(value);
        }
    }

    return found.length ? found : [fallback];
}

function positionalsAfter(flag: string, count: number): string[] {
    const i = argv.indexOf(flag);
    if (i === -1) return [];
    return argv.slice(i + 1, i + 1 + count).filter((v) => v && !v.startsWith('--'));
}

const KEY = (process.env.KORA_SECRET_KEY || '').trim();

/**
 * ── Kora uses TWO keys, and this is not in the obvious place ─────────
 *
 * `/api/v1/misc/*` answered 401 "Invalid authentication token" to the same
 * secret key that gets 200 from `/api/v1/balances`. Their payout-country
 * and mobile-money docs show `pk_live_…` in the Authorization header and
 * state that requests without a valid PUBLIC key return 401.
 *
 * So: secret key for money movement, public key for the reference data
 * (banks, countries, mobile-money operators, name enquiry). A single-key
 * client would have reported the bank list as an auth failure forever.
 */
const PUBLIC_KEY = (process.env.KORA_PUBLIC_KEY || '').trim();

/**
 * `||` and not `??`.
 *
 * A key present but empty in .env is the common case, and `??` only guards
 * null and undefined — so an empty string won the fallback chain, every
 * request went out against a bare path, and the probe reported that the
 * CREDENTIALS were wrong. The diagnosis pointed at the wrong thing entirely.
 */
const BASE =
    (valueAfter('--base-url') || '').trim() ||
    (process.env.KORA_BASE_URL || '').trim() ||
    'https://api.korapay.com/merchant';

/**
 * Guarded on the KEY PREFIX, not on NODE_ENV.
 *
 * The card probe checked NODE_ENV, which meant a live key with NODE_ENV=dev
 * would happily have issued a real card while the banner read "dev". The key
 * itself is the only honest signal of which environment you are pointed at.
 */
const IS_LIVE = KEY.startsWith('sk_live') || KEY.includes('_live_');

function bearer(raw: string): string {
    return raw.toLowerCase().startsWith('bearer ') ? raw : `Bearer ${raw}`;
}

const http = axios.create({
    baseURL: BASE,
    timeout: 30_000,
    headers: { 'Content-Type': 'application/json' },
    // Never throw: every status is information here, and an axios error
    // object carries the request headers — which is how a secret key got
    // printed into a terminal twice during the card work.
    validateStatus: () => true,
});

/**
 * ── Kora's envelope `status` is not the HTTP status ──────────────────
 *
 * On the card integration it came back as a quoted string in the success
 * example, an unquoted boolean in the error example, and documented as a
 * string — three sources, three answers. So both forms have to be handled,
 * and the card client carries this same function.
 *
 * It matters here because Kora answers 200 with `status: false` for
 * business failures. A probe that reads only the HTTP code calls those
 * successes — which is exactly what happened on the first --bank-column
 * run: a deliberately non-existent account reported OK.
 */
function envelopeFailed(status: unknown): boolean {
    if (status === false) return true;
    if (typeof status === 'string') {
        const v = status.trim().toLowerCase();
        return v === 'false' || v === 'failed' || v === 'error';
    }
    return false;
}

interface Probe {
    /** HTTP 2xx AND the envelope did not report a failure. */
    ok: boolean;
    /** 2xx on the wire — kept separate so the two can be reported apart. */
    httpOk: boolean;
    /** True when HTTP said 2xx but the envelope said otherwise. */
    envelopeLies: boolean;
    /** 0 means no HTTP response: either not attempted, or transport failed. */
    status: number;
    /** True when no request was even sent, so the status is not a verdict on the API. */
    skipped?: boolean;
    /** Kora's envelope `status`, which is boolean in some responses and a string in others. */
    envelope: unknown;
    message: string;
    data: unknown;
    /** True when the body looks like Kora's envelope at all. */
    isKoraEnvelope: boolean;
}

/**
 * The only function that touches the network.
 *
 * Single choke point on purpose: an axios error thrown anywhere else can be
 * caught by a logger upstream and printed whole, headers included. Nothing
 * here throws and nothing returns the raw error.
 */
async function send(
    method: 'GET' | 'POST',
    path: string,
    body?: unknown,
    /** Which key this endpoint wants. `/api/v1/misc/*` wants the public one. */
    auth: 'secret' | 'public' = 'secret',
): Promise<Probe> {
    const raw = auth === 'public' ? PUBLIC_KEY : KEY;

    if (!raw) {
        return {
            ok: false,
            httpOk: false,
            envelopeLies: false,
            status: 0,
            envelope: undefined,
            message: `${auth} key is not set — add ${
                auth === 'public' ? 'KORA_PUBLIC_KEY' : 'KORA_SECRET_KEY'
            } to .env`,
            data: undefined,
            isKoraEnvelope: false,
            skipped: true,
        };
    }

    try {
        const res = await http.request({
            method,
            url: path,
            data: body,
            headers: { Authorization: bearer(raw) },
        });
        const d = res.data as { status?: unknown; message?: unknown; data?: unknown } | undefined;

        const isEnvelope =
            !!d && typeof d === 'object' && ('status' in d || 'message' in d);

        const httpOk = res.status >= 200 && res.status < 300;
        const failed = envelopeFailed(d?.status);

        return {
            ok: httpOk && !failed,
            httpOk,
            envelopeLies: httpOk && failed,
            status: res.status,
            envelope: d?.status,
            message: typeof d?.message === 'string' ? d.message : '',
            data: d?.data,
            isKoraEnvelope: isEnvelope,
        };
    } catch (e) {
        // A transport failure, not an HTTP response. Only the message —
        // never the error object.
        const msg = (e as AxiosError)?.message ?? 'unknown transport error';
        return {
            ok: false,
            httpOk: false,
            envelopeLies: false,
            status: 0,
            envelope: undefined,
            message: msg,
            data: undefined,
            isKoraEnvelope: false,
        };
    }
}

/* ═══════════════════════════════════════════════════════════════════════
   Reporting
   ═══════════════════════════════════════════════════════════════════════ */

const line = (s = '') => console.log(s);
const rule = () => line('─'.repeat(72));

function show(label: string, p: Probe): void {
    /**
     * `NOT ATTEMPTED` and `NO RESPONSE` are different facts and were being
     * reported identically. One means a missing local config value, the
     * other means the API did not answer — and conflating them sends you
     * reading network logs for a line you could have added to .env.
     */
    const verdict = p.skipped
        ? 'NOT ATTEMPTED'
        : p.status === 0
          ? 'NO RESPONSE'
          : p.envelopeLies
            ? `${p.status} but status=${JSON.stringify(p.envelope)}`
            : p.ok
              ? 'OK'
              : `HTTP ${p.status}`;

    line(`  ${label.padEnd(44)} ${verdict}`);
    if (p.message) line(`      message: ${p.message}`);

    if (p.envelopeLies) {
        line('      ⚠ 2xx on the wire, FAILURE in the envelope. This is a business');
        line('        failure, not a success — read `message`, not the status code.');
    }
    if (!p.isKoraEnvelope && p.status >= 200 && p.status < 300) {
        line('      ⚠ 200 but NOT a Kora envelope — this is probably not the API');
    }
}

/**
 * Renders one field's constraint detail.
 *
 * ── This function is the whole point of the script ───────────────────
 *
 * The first version did `String(detail)`, which prints `[object Object]`
 * for every nested value — and the nested value IS the constraint. A live
 * run produced eight lines of `[object Object]` and harvested nothing,
 * which is worse than useless: it looked like output.
 *
 * Known message keys first, then full JSON. Never `String()` on an object.
 */
function renderDetail(detail: unknown): string {
    if (detail === null || detail === undefined) return String(detail);
    if (typeof detail === 'string') return detail;
    if (typeof detail === 'number' || typeof detail === 'boolean') return String(detail);
    if (Array.isArray(detail)) return detail.map(renderDetail).join('; ');

    if (typeof detail === 'object') {
        const o = detail as Record<string, unknown>;
        for (const k of ['message', 'msg', 'error', 'description', 'detail']) {
            if (typeof o[k] === 'string') return o[k] as string;
        }
        try {
            return JSON.stringify(detail);
        } catch {
            return '[unserialisable]';
        }
    }

    return String(detail);
}

/** Pretty-prints whatever a 422 put in `data`, which is where the real schema lives. */
function showFieldErrors(p: Probe): void {
    const d = p.data;
    if (!d || typeof d !== 'object') {
        /**
         * No field data — so print the provider's SENTENCE, which is the
         * only thing left that explains anything.
         *
         * ── Why this line exists ────────────────────────────────────
         *
         * The rate stage returned 400 on six currency pairs, every one with
         * a message and no field data. This function printed
         * "(no per-field detail)" six times and discarded the message, so
         * the output was a confident table of failures with the reason
         * deleted — and the next step was guesswork about which pairs Kora
         * converts, which is precisely what this script exists to replace.
         *
         * A probe that reaches the API and then hides what it said is worse
         * than one that never ran, because it looks like evidence.
         */
        if (p.message) line(`      message: ${p.message}`);
        else line('      (no field detail and no message)');

        if (d !== undefined && d !== null) {
            try {
                line(`      body: ${JSON.stringify(d).slice(0, 600)}`);
            } catch {
                line('      body: [unserialisable]');
            }
        }
        return;
    }

    for (const [field, detail] of Object.entries(d as Record<string, unknown>)) {
        line(`      ${field.padEnd(30)} ${renderDetail(detail)}`);
    }

    /**
     * The raw body too, always.
     *
     * A backstop against exactly the bug above: if `renderDetail` ever
     * misses a shape, the real content is still on screen rather than
     * silently flattened. Costs a line, saves a live run.
     */
    try {
        line(`      raw: ${JSON.stringify(d).slice(0, 900)}`);
    } catch {
        line('      raw: [unserialisable]');
    }
}

/* ═══════════════════════════════════════════════════════════════════════
   Candidate paths
   ═══════════════════════════════════════════════════════════════════════

   Candidates rather than one assumed path, for the same reason the card
   probe tried seven base paths: the documented one was not the working one,
   and the bare host answered 200 from something that was not the API at all.
   Whichever of these returns a Kora envelope is the real one.
   ═══════════════════════════════════════════════════════════════════════ */

/*
   CONFIRMED against the live API on 30 Nov. Candidates that 404'd are gone:
   keeping them would mean re-reading nine lines of noise on every run.

     /api/v1/balances                    200, secret key
     /api/v1/balance                     404 — does not exist
     /api/v1/misc/banks                  401 on the SECRET key; wants public
     /api/v1/banks                       404 — does not exist
     /api/v1/misc/banks/resolve          exists; takes { bank, account }
     /api/v1/misc/bank-account/resolve   404
     /api/v1/account/resolve             404
*/

const BALANCE_PATH = '/api/v1/balances';
const BANKS_PATH = '/api/v1/misc/banks';
const RESOLVE_PATH = '/api/v1/misc/banks/resolve';

/** Documented, pk-authenticated. USD/GBP bank support by destination country. */
const COUNTRIES_PATH = '/api/v1/misc/payout-countries-by-currency-code';

/** Documented, pk-authenticated. Mobile-money operators — GH for GHS, KE for KES. */
const MMO_PATH = '/api/v1/misc/mobile-money';

/**
 * Documented as the single disbursement endpoint for both bank and crypto
 * destinations, distinguished by `destination.type`. Still probed rather
 * than assumed, because one path being documented correctly is not evidence
 * about the payload.
 */
const DISBURSE_PATH = '/api/v1/transactions/disburse';

/**
 * Beneficiaries. Documented, secret key, keyed on a MERCHANT-supplied
 * `reference` rather than a Kora id — which means Vyre's own
 * BeneficiaryPaymentDetail.id can be the reference and no new column is
 * needed to join the two systems.
 */
const BENEFICIARY_PATH = '/api/v1/payouts/beneficiaries';

/* ═══════════════════════════════════════════════════════════════════════
   Stages
   ═══════════════════════════════════════════════════════════════════════ */

async function stageAuth(): Promise<void> {
    rule();
    line('AUTH — both keys, because this API wants both');
    rule();

    show(`GET ${BALANCE_PATH}  [secret]`, await send('GET', BALANCE_PATH, undefined, 'secret'));
    show(`GET ${BANKS_PATH}?countryCode=NG  [public]`,
        await send('GET', `${BANKS_PATH}?countryCode=NG`, undefined, 'public'));

    line();
    line('  The misc endpoint 401s on the secret key and the balances endpoint');
    line('  works with it. If the second line above is also 401, the PUBLIC key');
    line('  is wrong or unset — not the secret one.');
    line();
}

async function stageBalance(): Promise<void> {
    rule();
    line('BALANCE — which currency pots exist, and is a payout float funded?');
    rule();

    const p = await send('GET', BALANCE_PATH);
    show(`GET ${BALANCE_PATH}`, p);

    if (p.ok && p.data) {
        line(`      ${JSON.stringify(p.data).slice(0, 700)}`);
        line();
        line('      A live run returned per-currency pots with `available_balance` and');
        line('      `pending_balance`, plus `issuing_balance` under USD only — the same');
        line('      card-side shape. So payouts draw on `available_balance`, and the');
        line('      card float is a THIRD pot that a payout must not be able to spend.');
        line('      Whatever the adapter reads, it should not be the issuing one.');
    }
    line();
}

async function stageBanks(country: string): Promise<void> {
    rule();
    line(`BANKS — the list beneficiaries are built against (${country})`);
    rule();

    const path = `${BANKS_PATH}?countryCode=${country}`;
    const p = await send('GET', path, undefined, 'public');
    show(`GET ${path}  [public]`, p);

    if (p.ok && Array.isArray(p.data)) {
        line(`      ${p.data.length} banks`);
        line(`      first: ${JSON.stringify(p.data[0])}`);
        line(`      last:  ${JSON.stringify(p.data[p.data.length - 1])}`);
        line();
        line('      The CODE field name above is what a beneficiary row must store, and');
        line('      it is the field `resolve` and `disburse` take as `bank`.');
        line();
        line('      Nuvion bank codes are NOT assumed portable. If these are');
        line('      Kora-internal ids rather than NIP codes, every saved beneficiary');
        line('      needs remapping and this is a migration, not a swap.');
    } else if (p.status === 401) {
        line('      401 here means KORA_PUBLIC_KEY is unset or wrong. The secret key');
        line('      cannot read this endpoint at all.');
    }
    line();
}

interface KoraBank {
    name: string;
    slug: string;
    code: string;
    country: string;
    nibss_bank_code: string;
}

async function fetchBanks(country: string): Promise<KoraBank[] | null> {
    const p = await send('GET', `${BANKS_PATH}?countryCode=${country}`, undefined, 'public');
    return p.ok && Array.isArray(p.data) ? (p.data as KoraBank[]) : null;
}

/**
 * How big the beneficiary migration actually is.
 *
 * ── Why this is not a formality ──────────────────────────────────────
 *
 * A live list showed `code` and `nibss_bank_code` agreeing for one bank and
 * disagreeing for another — 9 Payment Service Bank is 120001/120001, while
 * ZINTERNET-KONGAPAY is 939/100025. So Kora's `code` is Kora's own
 * identifier and happens to equal the NIP code often enough to look like
 * the same field.
 *
 * Nigerian beneficiaries are stored against NIP codes almost everywhere, so
 * any saved Nuvion beneficiary has to be re-keyed. Copying the old column
 * across would work for most banks and silently send money to the wrong
 * institution for the rest — which is the worst available outcome, because
 * it fails for a minority and therefore survives testing.
 *
 * This stage says how many rows that is before anyone decides how to handle
 * it.
 */
async function stageCodes(country: string): Promise<void> {
    rule();
    line(`BANK CODES — how far Kora's \`code\` differs from the NIP code (${country})`);
    rule();

    const banks = await fetchBanks(country);
    if (!banks) {
        line('  Could not read the bank list — run --banks first to see why.');
        line();
        return;
    }

    const same = banks.filter((b) => b.code === b.nibss_bank_code);
    const differ = banks.filter((b) => b.code !== b.nibss_bank_code);
    const missing = banks.filter((b) => !b.nibss_bank_code);

    line(`  ${banks.length} banks`);
    line(`  ${same.length} where code === nibss_bank_code`);
    line(`  ${differ.length} where they DIFFER`);
    if (missing.length) line(`  ${missing.length} with no nibss_bank_code at all`);
    line();

    if (differ.length) {
        line('  The ones that would be silently misrouted by a straight column copy:');
        line();
        line(`      ${'name'.padEnd(38)} ${'kora code'.padEnd(11)} nibss`);
        for (const b of differ.slice(0, 25)) {
            line(`      ${b.name.slice(0, 36).padEnd(38)} ${b.code.padEnd(11)} ${b.nibss_bank_code}`);
        }
        if (differ.length > 25) line(`      … and ${differ.length - 25} more`);
        line();
    }

    // Duplicate NIP codes would make the reverse mapping ambiguous, which is
    // worth knowing before writing a migration that assumes it is a function.
    const byNibss = new Map<string, KoraBank[]>();
    for (const b of banks) {
        if (!b.nibss_bank_code) continue;
        const list = byNibss.get(b.nibss_bank_code) ?? [];
        list.push(b);
        byNibss.set(b.nibss_bank_code, list);
    }
    const ambiguous = [...byNibss.entries()].filter(([, v]) => v.length > 1);

    if (ambiguous.length) {
        line(`  ⚠ ${ambiguous.length} NIP codes map to MORE THAN ONE Kora bank.`);
        line('    A NIP-code to Kora-code migration is not a function for these —');
        line('    each one needs a decision, not a lookup.');
        line();
        for (const [nip, list] of ambiguous.slice(0, 10)) {
            line(`      ${nip}  ->  ${list.map((b) => `${b.name} (${b.code})`).join(' | ')}`);
        }
        line();
    } else {
        line('  Every nibss_bank_code maps to exactly one Kora bank, so the');
        line('  migration is a clean lookup keyed on nibss_bank_code.');
        line();
    }
}

/**
 * Which column does `bank` actually mean?
 *
 * The earlier run passed 058 — GTBank's NIP code — and got back "We couldn't
 * find this bank account", which proves the PAYLOAD shape but not which
 * identifier was accepted: that message is about the account, so the bank
 * value may have been taken, or ignored, or never reached.
 *
 * This settles it by comparison rather than by reading docs. Three calls
 * with the same dummy account: a bank where the two codes differ, tried both
 * ways, plus a code that exists in neither column. Whichever of the first two
 * produces the same error as the nonsense one is the column Kora does NOT
 * accept.
 *
 * Non-mutating — name enquiry moves nothing.
 */
async function stageBankColumn(country: string, account: string): Promise<void> {
    rule();
    line('BANK COLUMN — does `bank` mean Kora\'s code or the NIP code?');
    rule();

    const banks = await fetchBanks(country);
    if (!banks) {
        line('  Could not read the bank list — run --banks first.');
        line();
        return;
    }

    const probe = banks.find((b) => b.code !== b.nibss_bank_code && b.nibss_bank_code);
    if (!probe) {
        line('  No bank in this list has differing codes, so the question cannot be');
        line('  decided here — and it also does not matter for this country.');
        line();
        return;
    }

    /**
     * ── The account number is supplied, never invented ───────────────
     *
     * This used a hardcoded 0000000000, described in a comment as
     * "well-formed, not a real account". That was an assumption with
     * nothing behind it, and it was wrong: the number resolved to a real
     * Access Bank customer, and a stranger's name was printed to a terminal
     * as a side effect of a schema probe.
     *
     * Nigerian name enquiry is open by design — anyone can resolve any
     * account before sending money — so the harm was small. The reasoning
     * was still bad: "certainly fake" is not something you can know about
     * somebody else's account numbering, and the script had no need to find
     * out. Pass an account you own.
     */
    line(`  using ${probe.name}`);
    line(`      kora code  ${probe.code}`);
    line(`      nibss code ${probe.nibss_bank_code}`);
    line(`      account    ${account} (supplied)`);
    line();

    const trials: Array<[string, string]> = [
        ['kora code', probe.code],
        ['nibss code', probe.nibss_bank_code],
        ['nonsense', '00000'],
    ];

    const seen: Array<{ label: string; status: number; message: string }> = [];

    for (const [label, bank] of trials) {
        const p = await send('POST', RESOLVE_PATH, { bank, account }, 'public');
        show(`${label.padEnd(12)} bank=${bank}`, p);

        /**
         * The data matters as much as the status.
         *
         * A first run reported OK for a deliberately fake account, because
         * only the HTTP code was read. If an account name comes back, the
         * lookup genuinely succeeded and that account exists; if `data` is
         * empty behind a 200, it did not.
         */
        if (p.data !== undefined) line(`      data: ${JSON.stringify(p.data).slice(0, 300)}`);
        if (p.status === 422) showFieldErrors(p);

        seen.push({ label, status: p.status, message: p.message });
    }

    line();
    const nonsense = seen[2];
    const matchesNonsense = seen
        .slice(0, 2)
        .filter((t) => t.status === nonsense.status && t.message === nonsense.message);

    if (matchesNonsense.length === 1) {
        const rejected = matchesNonsense[0].label;
        const accepted = rejected === 'kora code' ? 'nibss code' : 'kora code';
        line(`  VERDICT: \`bank\` is the ${accepted}.`);
        line(`  The ${rejected} answered identically to a nonsense value.`);
    } else if (matchesNonsense.length === 2) {
        line('  Both real codes answered like the nonsense one. Either this bank');
        line('  is not resolvable, or the bank value is not validated at all here —');
        line('  in which case only a real account number can settle it.');
    } else {
        line('  Neither real code answered like the nonsense one, so BOTH appear to');
        line('  be accepted — Kora normalises internally and either column resolves.');
        line();
        line('  Read the two `data` lines before trusting that. If both are empty');
        line('  behind a 200, neither lookup actually found anything and this stage');
        line('  has only proved that both codes are RECOGNISED, not that either');
        line('  resolves. Recognition is still the answer to the migration question,');
        line('  but it is a weaker claim than it looks.');
        line();
        line('  Send the Kora `code` regardless — it is the field their own list is');
        line('  keyed on, and the one their examples use.');
    }
    line();
}

/** Bank support by destination country, per currency. Public key. */
async function stageCountries(currencies: string[]): Promise<void> {
    rule();
    line(`PAYOUT COUNTRIES — where bank payouts are supported (${currencies.join(', ')})`);
    rule();

    for (const currency of currencies) {
        const path = `${COUNTRIES_PATH}/${currency}`;
        const p = await send('GET', path, undefined, 'public');
        show(`GET ${path}  [public]`, p);

        if (p.ok && p.data) {
            line(`      ${JSON.stringify(p.data).slice(0, 700)}`);
            line();
            line('      The response says `countryCode` while their integration note');
            line('      says to send `iso2`. The response is the one to believe.');
        }
        line();
    }
}

/**
 * The beneficiary contract, harvested the same way.
 *
 * ── Why this needs its own stage ─────────────────────────────────────
 *
 * Their beneficiary doc marks SIX address fields required — country, state,
 * city, zip_code, street, full_address — plus first_name, last_name,
 * beneficiary_type, account_type, account_number_type, payment_method and
 * routing_number. That is more than Nuvion asked for, not less, and it
 * decides whether a USD payout can be built from what Vyre already holds
 * about a recipient or needs a new set of questions.
 *
 * It also settles a contradiction in their own docs: the field table lists
 * `address_information.country` at the TOP level while their sample request
 * nests the whole block inside `bank_account`. Both cannot be right, and a
 * 422 says which.
 *
 * Safe to run outright. Creating a beneficiary moves no money, and this
 * payload is malformed so it creates nothing either.
 */
async function stageBeneficiarySchema(): Promise<void> {
    rule();
    line('BENEFICIARY SCHEMA — what a USD recipient actually requires');
    rule();

    const cases: Array<{ label: string; body: unknown }> = [
        {
            // Their SAMPLE's shape: address_information nested in bank_account.
            label: 'address_information nested inside bank_account (their sample)',
            body: {
                reference: '',
                destination: {
                    type: 'bank_account',
                    currency: 'XXX',
                    customer: { name: '', email: 'not-an-email' },
                    bank_account: {
                        account: '',
                        account_name: '',
                        bank_name: '',
                        beneficiary_type: 'not_a_type',
                        first_name: '',
                        last_name: '',
                        account_type: 'not_a_type',
                        account_number_type: 'not_a_type',
                        payment_method: 'not_a_method',
                        routing_number: '',
                        address_information: {
                            country: '',
                            state: '',
                            city: '',
                            zip_code: '',
                            street: '',
                            full_address: '',
                        },
                    },
                },
            },
        },
        {
            // Their TABLE's shape: address_information one level up.
            label: 'address_information as a sibling of bank_account (their table)',
            body: {
                reference: '',
                destination: {
                    type: 'bank_account',
                    currency: 'XXX',
                    customer: { name: '', email: 'not-an-email' },
                    bank_account: { account: '', account_name: '', bank_name: '' },
                    address_information: { country: '', state: '', city: '' },
                },
            },
        },
        {
            // Nothing but the envelope. Whatever it names is the true
            // required set, with no help from a document.
            label: 'bare envelope — let Kora list the requirements itself',
            body: { reference: '', destination: { type: 'bank_account' } },
        },
    ];

    for (const c of cases) {
        line(`  ── ${c.label} ──`);
        const p = await send('POST', BENEFICIARY_PATH, c.body);
        show(`POST ${BENEFICIARY_PATH}`, p);
        if (p.status === 422 || p.status === 400) showFieldErrors(p);
        if (p.status === 404) line('      404 — wrong path, not a payload problem.');
        line();
    }

    line('  Read out of the above:');
    line();
    line('    1. WHERE address_information lives. Their table and their own');
    line('       sample disagree, and only one shape validates.');
    line();
    line('    2. Whether the six address fields are genuinely required. If they');
    line('       are, a USD payout needs a real recipient address, and the');
    line('       placeholder arrangement Nuvion allowed on the African rails');
    line('       does not carry over to this one.');
    line();
    line('    3. Whether a beneficiary is required for a payout at all, or only');
    line('       a convenience. The NG rail resolves on { bank, account } alone,');
    line('       so inline details may still work for local payouts.');
    line();
}

/**
 * What a bank_account needs, PER CURRENCY.
 *
 * ── Why this is the only way to ask ──────────────────────────────────
 *
 * A first run sent `currency: 'XXX'` and got back every documented
 * bank_account field marked "is not allowed" — account, account_name,
 * bank_name, first_name, routing_number, address_information, all of them.
 * That reads like Kora rejecting its own documentation, and it is not:
 * `destination.currency` was invalid, so Kora could not choose a sub-schema
 * and disallowed every field belonging to any of them.
 *
 * The bank_account shape is CONDITIONAL ON THE CURRENCY. Which means the
 * question "does a Naira payout need the recipient's address" cannot be
 * answered from the USD documentation at all — only by sending a valid NGN
 * and an empty bank_account, and reading what Kora then says is required.
 *
 * That distinction matters for the product and not just the code: six
 * address fields on a Naira transfer is a form nobody fills in, and the
 * answer decides whether the NG flow stays as short as it is today.
 *
 * Creates nothing — an empty bank_account cannot validate.
 */
async function stageCurrencySchema(currencies: string[]): Promise<void> {
    rule();
    line(`BANK ACCOUNT SCHEMA PER CURRENCY — ${currencies.join(', ')}`);
    rule();
    line('  The schema is gated on a VALID currency, so each of these asks');
    line('  Kora what THAT corridor requires rather than what the USD docs say.');
    line();

    for (const currency of currencies) {
        line(`  ── ${currency} ──`);

        const p = await send('POST', BENEFICIARY_PATH, {
            // Non-empty: "reference is not allowed to be empty" otherwise
            // masks everything else behind one complaint.
            reference: `vyre-schema-probe-${currency.toLowerCase()}`,
            destination: {
                type: 'bank_account',
                currency,
                customer: { name: 'Probe Probe', email: 'probe@example.com' },
                // Empty on purpose: Kora then has to enumerate what belongs
                // in here for this currency.
                bank_account: {},
            },
        });

        show(`POST ${BENEFICIARY_PATH}  currency=${currency}`, p);

        if (p.status === 422 || p.status === 400) {
            showFieldErrors(p);
        } else if (p.ok) {
            // Should not happen with an empty bank_account. If it does, a
            // beneficiary was created and that reference needs deleting.
            line('      ⚠ ACCEPTED. An empty bank_account validated, which means a');
            line(`        beneficiary now exists under the probe reference above.`);
            line(`      ${JSON.stringify(p.data).slice(0, 400)}`);
        }

        line();
    }

    line('  Read the per-field lines above, not the docs:');
    line();
    line('    · a field listed as REQUIRED is one this corridor cannot go without');
    line('    · a field listed as NOT ALLOWED belongs to a different corridor');
    line('    · if address_information is absent from the NGN list entirely, the');
    line('      Naira flow needs no recipient address and the form stays short');
    line();
}

/** Mobile-money operators. GH for GHS, KE for KES. Public key. */
async function stageMmo(countries: string[]): Promise<void> {
    rule();
    line(`MOBILE MONEY — operators for ${countries.join(', ')}`);
    rule();

    for (const country of countries) {
        const path = `${MMO_PATH}?countryCode=${country}`;
        const p = await send('GET', path, undefined, 'public');
        show(`GET ${path}  [public]`, p);

        if (p.ok && p.data) {
            line(`      ${JSON.stringify(p.data).slice(0, 900)}`);
            line();
            line('      Note `min` and `max` per operator — a per-network amount limit');
            line('      that nothing in the Nuvion rail table had. A payout above an');
            line('      operator ceiling has to be refused before it is attempted,');
            line('      which means these numbers belong in the rail config.');
        }
        line();
    }
}

/* ═══════════════════════════════════════════════════════════════════════
   CONVERSION — the four endpoints, and the four things docs leave open
   ═══════════════════════════════════════════════════════════════════════

   Paths are known now, from Kora's documentation:

     POST /api/v1/conversions/rates    quote.  NON-MUTATING.
     POST /api/v1/conversions/         execute. MOVES MONEY.
     GET  /api/v1/conversions/:ref     one conversion
     GET  /api/v1/conversions/         history, paged

   So this is no longer path discovery. It answers what the documentation
   does not say, and it matters because the treasury plan rests on it:
   Vyre holds USD, converts into the local currency, pays out.

     1. WHICH PAIRS. Does Kora convert USD into each of the four payout
        currencies? Conversion existing says nothing about direction, and a
        collections-first provider would plausibly only convert INTO USD.
        If any pair is missing, that corridor cannot be funded this way.

     2. THE REFERENCE. The rate request takes a `reference` of ours and the
        rate response returns a `reference`. Nobody has said whether the
        second echoes the first. This is now the most consequential unknown
        in the integration: the execute call carries NO idempotency key of
        ours, so if a convert request is lost in flight, an echoed
        reference makes it recoverable with one GET, and a Kora-minted one
        means reconciling by amount and timestamp.

     3. THE AMOUNT'S TYPE. Documented `number`. Disburse was documented
        `number` too and accepts a numeric string — proved by sending "abc"
        and getting "must be a number" while "9516251" passed. A string
        matters because a rate like 1538.4615384615386 should not round
        trip through a float.

     4. EXPIRY. How many seconds, really. It sizes the window between
        showing a user a rate and committing it.

   ── Safety ─────────────────────────────────────────────────────────────

   The rate endpoint moves no money, so it is called FOR REAL — that is
   what makes answering 1 to 4 free.

   The execute endpoint is kept inert: every attempt uses a rate_reference
   that cannot exist, so there is no rate to apply and nothing to convert.
   It still returns per-field validation, which is all that is wanted here.
   A real conversion belongs in its own script with a hard ceiling, the way
   the first payout was done at ₦100.
   ═══════════════════════════════════════════════════════════════════════ */

const RATES_PATH = '/api/v1/conversions/rates';
const CONVERSIONS_PATH = '/api/v1/conversions';

/**
 * USD into each payout currency. Kora's Payout API serves NGN bank, KES
 * mobile money, ZAR bank and GHS mobile money, so these four are exactly
 * the pairs the treasury plan needs.
 */
const DEFAULT_PAIRS = ['USD:NGN', 'USD:KES', 'USD:ZAR', 'USD:GHS'];

/**
 * The reverse direction, asked separately and for a different reason.
 *
 * Not needed to fund a payout, but it decides two things: whether a
 * stranded local balance can be unwound after a failed payout, and whether
 * inbound naira — which a virtual account business has plenty of — can be
 * swept into USD rather than sitting as idle local float.
 */
const REVERSE_PAIRS = ['NGN:USD', 'KES:USD'];

interface RateFinding {
    pair: string;
    status: number;
    ms: number;
    rate: string | null;
    /**
     * What Kora says arrives. THE field that reveals the rate's basis.
     *
     * USD:NGN returned rate 1482.3981 and a real conversion of 1.00 USD
     * credited 1482.39 NGN, so there destination = source x rate.
     *
     * KES:USD returned rate 131.639185. If that were also
     * destination-per-source, 1000 KES would be $131,639. So the rate is
     * very likely quoted as LOCAL CURRENCY PER USD in both directions — the
     * ordinary FX convention — and anything that multiplies blindly is
     * wrong by four orders of magnitude on a reverse pair.
     *
     * converted_amount settles it, which is why it is printed.
     */
    converted: string | null;
    expiry: string | null;
    sentReference: string;
    returnedReference: string | null;
    echoed: boolean | null;
}

function pick(data: unknown, key: string): string | null {
    if (!data || typeof data !== 'object') return null;
    const v = (data as Record<string, unknown>)[key];
    if (v === null || v === undefined) return null;
    if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') return String(v);
    return JSON.stringify(v);
}

/**
 * One real rate call, timed. Non-mutating.
 *
 * Returns the Probe alongside the finding so per-field detail comes from
 * THIS call rather than a second one. An earlier version re-sent the
 * request to print the errors, which doubled the calls and — worse — read
 * the detail from a different response than the one it reported.
 */
async function probeRate(
    pair: string,
    amount: string | number,
): Promise<{ finding: RateFinding; probe: Probe }> {
    const [from, to] = pair.split(':');
    const sentReference = `vyre-probe-rate-${from}-${to}-${Date.now()}`;

    const started = Date.now();
    const p = await send(
        'POST',
        RATES_PATH,
        { from_currency: from, to_currency: to, amount, reference: sentReference },
        'secret',
    );
    const ms = Date.now() - started;

    const returnedReference = pick(p.data, 'reference');

    return {
        probe: p,
        finding: {
            pair,
            status: p.status,
            ms,
            rate: pick(p.data, 'rate'),
            converted: pick(p.data, 'converted_amount') ?? pick(p.data, 'amount_received'),
            expiry: pick(p.data, 'expiry_in_seconds'),
            sentReference,
            returnedReference,
            echoed: returnedReference === null ? null : returnedReference === sentReference,
        },
    };
}

async function stageConvert(pairs: string[]): Promise<void> {
    /**
     * Kora enforces a MINIMUM per source currency, and says so plainly:
     * "You can only convert an amount above USD 2", "...above NGN 2000".
     *
     * So the amount is a flag. Probing at $1 made four live corridors look
     * unsupported, which is a worse answer than no answer.
     */
    const amount = valueAfter('--convert-amount') ?? '3';
    rule();
    line('CONVERSION — rates for real, execute kept inert');
    rule();
    line('  The rate endpoint moves no money, so it is called for real.');
    line('  The execute endpoint is only ever sent a rate_reference that');
    line('  cannot exist, so nothing can be converted by this stage.');
    line();

    const findings: RateFinding[] = [];

    /* ── 1. Which pairs, and the amount's type ───────────────────────── */

    line('  ── WHICH PAIRS CONVERT, USD -> payout currency ──');
    line();

    for (const pair of pairs) {
        /**
         * A STRING amount first, against the documented `number`, because
         * that is the shape the adapter sends and the one worth confirming.
         * Disburse documented `number` and accepts a numeric string, so the
         * documentation is not decisive here.
         */
        const asString = await probeRate(pair, amount);
        const f = asString.finding;
        line(
            `    ${pair.padEnd(9)} amount:${amount.padEnd(5)} ${String(f.status).padEnd(4)} ` +
                `${String(f.ms).padStart(5)}ms  rate=${f.rate ?? '-'}  ` +
                `arrives=${f.converted ?? '-'}  expiry=${f.expiry ?? '-'}s`,
        );
        findings.push(f);

        if (f.status === 422 || f.status === 400) {
            // Detail from the call just made, not from a fresh one.
            showFieldErrors(asString.probe);

            /**
             * Only now try a numeric amount. If the string was refused,
             * this is the fallback shape — and the adapter then has to
             * accept the float precision risk and say so where it happens.
             */
            const asNumber = await probeRate(pair, Number(amount));
            const n = asNumber.finding;
            line(
                `    ${pair.padEnd(9)} numeric      ${String(n.status).padEnd(4)} ` +
                    `${String(n.ms).padStart(5)}ms  rate=${n.rate ?? '-'}  ` +
                    `arrives=${n.converted ?? '-'}`,
            );
            findings.push(n);
            if (n.status === 422 || n.status === 400) showFieldErrors(asNumber.probe);
        }
    }

    /* ── 2. The reverse direction ────────────────────────────────────── */

    line();
    line('  ── THE REVERSE DIRECTION, local -> USD ──');
    line();
    line('    Not needed to fund a payout. It decides whether a stranded local');
    line('    balance can be unwound, and whether inbound naira can be swept');
    line('    into USD instead of sitting as idle float.');
    line();

    for (const pair of REVERSE_PAIRS) {
        const r = await probeRate(pair, '1000');
        const f = r.finding;
        line(
            `    ${pair.padEnd(9)} ${String(f.status).padEnd(4)} ${String(f.ms).padStart(5)}ms  ` +
                `rate=${f.rate ?? '-'}  arrives=${f.converted ?? '-'}  expiry=${f.expiry ?? '-'}s`,
        );
        findings.push(f);
        if (f.status === 422 || f.status === 400) showFieldErrors(r.probe);
    }

    /* ── 3. Is the reference ours ────────────────────────────────────── */

    line();
    line('  ── THE REFERENCE: ours, or Kora\'s ──');
    line();

    const withRef = findings.filter((f) => f.returnedReference !== null);

    if (!withRef.length) {
        line('    No rate response carried a reference at all.');
        line();
        line('    If that holds, the execute call has NOTHING to key on that we');
        line('    chose, and a lost convert response cannot be matched to the');
        line('    request that caused it. That makes per-payout conversion');
        line('    materially riskier and argues for keeping a funded local');
        line('    buffer so conversion is never on a customer\'s path.');
    } else {
        for (const f of withRef) {
            line(`    ${f.pair.padEnd(9)} sent     ${f.sentReference}`);
            line(`    ${''.padEnd(9)} returned ${f.returnedReference}`);
            line(`    ${''.padEnd(9)} ${f.echoed ? 'ECHOED — the handle is OURS' : 'DIFFERENT — Kora minted it'}`);
            line();
        }

        const anyEchoed = withRef.some((f) => f.echoed);
        if (anyEchoed) {
            line('    Echoed, so the reference can be RECORDED BEFORE calling and a');
            line('    timed-out conversion resolved with one lookup. Write it to the');
            line('    ledger first, then call — in that order, or the property is');
            line('    worthless.');
        } else {
            line('    Minted by Kora, so it only exists once the response arrives —');
            line('    and a lost response means we never learned it. Reconciliation');
            line('    then means scanning history by amount and timestamp, which is');
            line('    not something to do on a customer\'s payout.');
        }
    }

    /* ── 4. Execute schema, inert ────────────────────────────────────── */

    line();
    line('  ── EXECUTE SCHEMA (inert: the rate_reference cannot exist) ──');
    line();

    /**
     * A rate_reference that was never issued. There is no rate to apply, so
     * no amount of permissiveness at the other end can turn this into a
     * conversion — which is what makes reading the validation safe.
     */
    const DEAD_REF = `vyre-probe-nonexistent-${Date.now()}`;

    const executeShapes: Array<[string, Record<string, unknown>]> = [
        ['empty body', {}],
        ['documented', {
            rate_reference: DEAD_REF,
            amount: '1',
            from_currency: 'USD',
            to_currency: 'NGN',
            customer_name: 'Vyre Probe',
        }],
        ['without customer_name', {
            rate_reference: DEAD_REF,
            amount: '1',
            from_currency: 'USD',
            to_currency: 'NGN',
        }],
        ['with our own reference', {
            rate_reference: DEAD_REF,
            amount: '1',
            from_currency: 'USD',
            to_currency: 'NGN',
            customer_name: 'Vyre Probe',
            // Not documented on this call. If it is ACCEPTED rather than
            // rejected as "not allowed", the idempotency problem has a
            // straightforward answer and should be used.
            reference: `vyre-convert-${Date.now()}`,
        }],
    ];

    for (const [label, body] of executeShapes) {
        const p = await send('POST', `${CONVERSIONS_PATH}/`, body, 'secret');
        line(`    ${label.padEnd(24)} ${String(p.status).padEnd(4)} ${p.message.slice(0, 80)}`);
        if (p.status === 422 || p.status === 400) showFieldErrors(p);
        if (p.status >= 200 && p.status < 300) {
            line('      ⚠ A NON-EXISTENT rate_reference was ACCEPTED. Stop and read');
            line('        the body before converting anything for real.');
            line(`      ${JSON.stringify(p.data).slice(0, 500)}`);
        }
        line();
    }

    line('    Read the "with our own reference" line specifically. If `reference`');
    line('    is accepted there, we get an idempotency key we control on the only');
    line('    call in this integration that moves money without one.');

    /* ── 5. Lookup and history ───────────────────────────────────────── */

    line();
    line('  ── LOOKUP AND HISTORY ──');
    line();

    const lookupRef = findings.find((f) => f.returnedReference)?.returnedReference;

    if (lookupRef) {
        const p = await send('GET', `${CONVERSIONS_PATH}/${encodeURIComponent(lookupRef)}`, undefined, 'secret');
        show(`GET ${CONVERSIONS_PATH}/{rate reference}`, p);
        if (p.data) line(`      ${JSON.stringify(p.data).slice(0, 600)}`);
        line();
        line('      A 404 here is the useful answer, not a failure: it means this');
        line('      path takes a CONVERSION reference and not a RATE one, so a');
        line('      quote that was never executed is correctly unknown. The payout');
        line('      side got this backwards once — a status path was declared to');
        line('      take Kora\'s id on the strength of a single 404 seen before any');
        line('      transfer existed, when the 404 was simply correct.');
    } else {
        line('      Skipped: no reference came back from any rate call.');
    }

    line();
    const hist = await send('GET', `${CONVERSIONS_PATH}/?page=1&limit=5`, undefined, 'secret');
    show(`GET ${CONVERSIONS_PATH}/?page=1&limit=5`, hist);
    if (hist.data) line(`      ${JSON.stringify(hist.data).slice(0, 900)}`);
    line();
    line('      This is the reconciliation surface for a lost convert response, so');
    line('      what each record carries decides whether that is a lookup or a');
    line('      guess. Check for OUR reference on the records — if it is there,');
    line('      matching is exact; if only amount and timestamp are, it is not.');

    /* ── What to do with it ──────────────────────────────────────────── */

    line();
    rule();
    line('WHAT THIS SETTLES');
    rule();

    const ok = findings.filter((f) => f.status >= 200 && f.status < 300);
    const failed = findings.filter((f) => f.status < 200 || f.status >= 300);

    if (ok.length) {
        line('  Pairs that quoted:');
        for (const f of ok) line(`    ${f.pair.padEnd(9)} rate ${f.rate ?? '?'}  expiry ${f.expiry ?? '?'}s  ${f.ms}ms`);
    }
    if (failed.length) {
        line('  Pairs that did NOT quote:');
        for (const f of failed) line(`    ${f.pair.padEnd(9)} ${f.status}`);
        line();
        /**
         * ── Do not read a 400 as an unsupported corridor ──────────────
         *
         * This block used to say a failed pair "cannot be funded from the
         * USD balance". Four pairs then failed at $1 and the real reason
         * was a $2 minimum — so the summary declared three live corridors
         * dead while the message on screen said otherwise.
         */
        line('    READ THE MESSAGE on each, printed above. They mean different');
        line('    things and only one of them is bad news:');
        line();
        line('      "only convert an amount above X"  → a MINIMUM. The pair works.');
        line(`                                          Re-run with --convert-amount`);
        line('                                          above it.');
        line('      "not a valid option" / unsupported → the pair really is absent,');
        line('                                          and that corridor needs a');
        line('                                          different funding route.');
        line();
        line(`    This run used --convert-amount ${amount}.`);
    }

    const expiries = [...new Set(ok.map((f) => f.expiry).filter(Boolean))];
    if (expiries.length) {
        line();
        line(`  Expiry window: ${expiries.join(', ')} seconds.`);
        line('    This is the budget between showing a user a rate and committing');
        line('    it. If it is short, the app has to quote at confirmation rather');
        line('    than on the amount screen.');
    }

    if (ok.length) {
        const slowest = Math.max(...ok.map((f) => f.ms));
        line();
        line(`  Slowest rate call: ${slowest}ms.`);
        line('    Conversion settles instantly, but a quote plus a convert is still');
        line('    two round trips on a customer\'s path. That is the number the');
        line('    local buffer exists to avoid paying on every payout.');
    }

    line();
    line('  NOT answered here, and it needs a real conversion with a ceiling:');
    line('    · what Kora returns when a pot has insufficient funds — the');
    line('      INSUFFICIENT_FLOAT code exists in errors.ts and nothing has ever');
    line('      produced it, so it looks handled and cannot fire');
    line('    · whether re-posting a USED rate_reference is refused, which is');
    line('      what would make the quote itself an idempotency key');
    line();
}

async function stageResolve(account: string, bank: string): Promise<void> {
    rule();
    line('NAME ENQUIRY — resolving an account number to its holder');
    rule();
    line('  Non-mutating, and the single most valuable pre-send check there is:');
    line('  a payout to a wrong-but-valid account number is not recoverable.');
    line();

    /**
     * ── The field names are settled, and the status code is why ──────
     *
     * A live run against all three spellings gave:
     *
     *   { bank, account }                 400  "We couldn't find this bank
     *                                          account. Please check the
     *                                          details and try again."
     *   { bank_code, account_number }     422  one-or-more-fields-invalid
     *   { bankCode, accountNumber }       422  one-or-more-fields-invalid
     *
     * The 400 is the informative one. It is a BUSINESS failure — the payload
     * validated, the lookup ran, and that account simply does not exist. The
     * other two never got that far. So `bank` and `account` are the real
     * names, established without a single valid account number.
     *
     * Kept as a single call now rather than nine: the question is answered,
     * and re-asking it on every run is how output stops being read.
     */
    const p = await send('POST', RESOLVE_PATH, { bank, account }, 'public');
    show(`POST ${RESOLVE_PATH}  { bank, account }  [public]`, p);

    if (p.ok && p.data) {
        line(`      ${JSON.stringify(p.data).slice(0, 400)}`);
        line();
        line('      Store the resolved name against the beneficiary and show it back');
        line('      before sending. A payout to a wrong-but-valid account number is');
        line('      not recoverable, and this call is the only thing standing in');
        line('      front of that.');
    }

    if (p.status === 422) showFieldErrors(p);

    if (p.status === 400) {
        line('      400 = validated, looked up, no such account. The payload is right.');
    }

    if (p.status === 401) {
        line('      401 = this endpoint wants the PUBLIC key; check KORA_PUBLIC_KEY.');
    }
    line();
}

/**
 * An amount provably larger than anything Kora could fund, derived live.
 *
 * The second of the two guards on any disburse probe. Returns null when the
 * balance cannot be read, and callers must then send nothing at all: without
 * a known ceiling there is no guard, and the only safe move is to stop.
 *
 * A thousand times the largest pot covers both readings of `amount` — major
 * units or minor — with room over. Derived rather than hardcoded because a
 * literal is safe only until the float is funded past it, and then silently
 * is not.
 */
async function unfundableAmount(): Promise<number | null> {
    const pots = await send('GET', BALANCE_PATH);

    /**
     * ── Always SHOW the balance call ─────────────────────────────────
     *
     * This printed only "Could not read balances … run --balance first",
     * with no status and no message. Refusing to send was right; refusing
     * silently was not — a 401 (the IP moved), a 429 (too many probe calls)
     * and a transport failure are three different problems and that line
     * described none of them.
     *
     * The cost was a round trip to work out what a single status code would
     * have said.
     */
    show(`GET ${BALANCE_PATH}  [guard]`, pots);

    let ceiling = 0;

    if (pots.ok && pots.data && typeof pots.data === 'object') {
        for (const pot of Object.values(pots.data as Record<string, { available_balance?: unknown }>)) {
            const v = pot?.available_balance;
            if (typeof v === 'number' && Number.isFinite(v)) ceiling = Math.max(ceiling, v);
        }
    } else {
        line();
        line('  REFUSING TO SEND. The guard needs a known ceiling and there is none.');
        line();

        if (pots.status === 401) {
            line('  401 on BALANCES, which worked before — so this is the whitelist,');
            line('  not the key. A 102.89.x.x address is Nigerian consumer broadband');
            line('  and rotates; it has very likely changed since it was added.');
            line();
            line('      curl -s https://api.ipify.org');
            line();
            line('  Compare that with what is in the Kora dashboard.');
        } else if (pots.status === 429) {
            line('  429 — rate limited by the probing itself. Wait and re-run.');
        } else if (pots.status === 0) {
            line('  No HTTP response at all: network, DNS or TLS, not Kora.');
        } else {
            line(`  HTTP ${pots.status}. The message above is Kora's own.`);
        }

        line();
        return null;
    }

    if (ceiling <= 0) {
        line();
        line('  Balances read, but every available_balance is zero or missing.');
        line('  A ceiling of zero makes the guard meaningless rather than safe,');
        line('  so nothing is sent.');
        line();
        return null;
    }

    const amount = Math.floor(ceiling * 1000) + 1;
    line(`      largest available pot   ${ceiling}`);
    line(`      amount being sent       ${amount}  (unfundable by design)`);
    line();
    return amount;
}

/**
 * The disbursement contract, per currency — the three questions left.
 *
 * ── Why the earlier run could not answer them ────────────────────────
 *
 * It sent `currency: 'XXX'`, and disburse gates its bank_account sub-schema
 * on a valid currency exactly as beneficiaries do: both `bank` and `account`
 * came back "is not allowed" rather than "is required". So the run proved
 * the gating exists and learned nothing about any real corridor.
 *
 * With a valid currency and an empty bank_account, Kora has to enumerate
 * what that corridor needs. Three things fall out:
 *
 *   1. The NGN disburse field set — which may differ from the NGN
 *      BENEFICIARY field set. A saved beneficiary and an inline payout are
 *      different endpoints and there is no reason to assume one contract.
 *
 *   2. Whether `amount` is a number or a string. Their table says number,
 *      their own example sends "100". The control case below sends a
 *      non-numeric string: if that is rejected while a numeric string is
 *      accepted, strings are coerced and the adapter can keep sending the
 *      decimal string it uses everywhere else.
 *
 *   3. WHETHER FX EXISTS. If no from_currency, source_currency or quote
 *      field is ever named, and `currency` is the destination's alone, then
 *      paying out naira requires holding naira — a treasury change, not an
 *      adapter change. That is the finding that decides the architecture.
 *
 * Both guards still apply: an empty bank_account cannot validate, and the
 * amount is unfundable if it somehow did.
 */
async function stageDisburseSchema(currencies: string[]): Promise<void> {
    rule();
    line(`DISBURSE SCHEMA PER CURRENCY — ${currencies.join(', ')}`);
    rule();

    const unfundable = await unfundableAmount();
    if (unfundable === null) return;

    for (const currency of currencies) {
        line(`  ── ${currency} ──`);

        const base = {
            reference: `vyre-disburse-probe-${currency.toLowerCase()}-${Date.now()}`,
            destination: {
                type: 'bank_account',
                currency,
                narration: 'schema probe',
                customer: { name: 'Probe Probe', email: 'probe@example.com' },
                bank_account: {},
            },
        };

        const cases: Array<[string, unknown]> = [
            ['amount as NUMBER', { ...base, destination: { ...base.destination, amount: unfundable } }],
            ['amount as STRING', { ...base, destination: { ...base.destination, amount: String(unfundable) } }],
            // The control. If this is NOT rejected, `amount` is not being
            // validated at all here and cases 1 and 2 prove nothing.
            ['amount as "abc" (control)', { ...base, destination: { ...base.destination, amount: 'abc' } }],
        ];

        for (const [label, body] of cases) {
            const p = await send('POST', DISBURSE_PATH, body);
            show(`${label.padEnd(28)} currency=${currency}`, p);
            if (p.status === 422 || p.status === 400) showFieldErrors(p);
            line();
        }
    }

    line('  Compare the three amount cases for each currency:');
    line();
    line('    · "abc" rejected, number and numeric-string accepted  -> send a string');
    line('    · "abc" rejected, only number accepted                -> convert at the');
    line('      adapter boundary, and NOWHERE above it');
    line('    · "abc" NOT rejected  -> amount is unvalidated here and these cases');
    line('      say nothing; the answer has to come from a real payout');
    line();
    line('  And scan every field name printed for from_currency / source_currency /');
    line('  fx / quote. If none appears for any currency, there is no FX leg.');
    line();
}

/**
 * Which `destination.type` values exist.
 *
 * The enum probe told us `not_a_real_type is not a valid option` WITHOUT
 * listing the options, which is the one unhelpful 422 Kora produces. So the
 * set has to be found by elimination: a type that is accepted produces
 * complaints about OTHER fields, while a rejected one produces
 * "is not a valid option" against `destination.type` itself.
 *
 * `bank_account` and `crypto` are already known good. Mobile money is the
 * open question — the misc/mobile-money endpoint lists GH and KE operators,
 * so a rail exists, but nothing says what the destination type is called.
 */
async function stageTypes(): Promise<void> {
    rule();
    line('DESTINATION TYPES — found by elimination, since Kora will not list them');
    rule();

    const unfundable = await unfundableAmount();
    if (unfundable === null) return;

    const candidates = [
        'bank_account',
        'crypto',
        'mobile_money',
        'momo',
        'mobile-money',
        'mobilemoney',
        'wallet',
    ];

    for (const type of candidates) {
        const p = await send('POST', DISBURSE_PATH, {
            reference: `vyre-type-probe-${type}-${Date.now()}`,
            destination: {
                type,
                currency: 'GHS',
                amount: unfundable,
                narration: 'type probe',
                customer: { name: 'Probe Probe', email: 'probe@example.com' },
            },
        });

        /**
         * ── Only a 422 is evidence either way ────────────────────────
         *
         * The first version asked "is `destination.type` among the field
         * errors?" and called everything else ACCEPTED. A 409 carries no
         * per-field data at all, so `wallet` — which answered 409 — was
         * reported as a valid type on no evidence whatsoever.
         *
         * Three outcomes now, and the third is honest about not knowing:
         *   422 naming destination.type   -> rejected
         *   422 not naming it             -> accepted, and the other
         *                                    complaints describe its shape
         *   anything else                 -> UNKNOWN. Says nothing.
         */
        const data = p.data as Record<string, unknown> | undefined;
        const isValidation = p.status === 422 || p.status === 400;
        const hasFields = !!data && typeof data === 'object';

        if (!isValidation) {
            line(`  ${type.padEnd(16)} UNKNOWN — HTTP ${p.status} carries no field detail`);
            if (p.message) line(`      message: ${p.message}`);

            if (p.status === 409) {
                line('      409 is Kora\'s "already carried out" — the idempotency');
                line('      collision signal. On a disburse that means a request with');
                line('      this reference reached them. The reference was unique and');
                line('      the destination was empty, so nothing should have been');
                line('      created — but CHECK THE DASHBOARD for this reference');
                line('      rather than take that on trust.');
            }
            line();
            continue;
        }

        const typeRejected = hasFields && 'destination.type' in data;
        line(`  ${type.padEnd(16)} ${typeRejected ? 'NOT a valid type' : 'ACCEPTED as a type'}  (HTTP ${p.status})`);

        // When the type is accepted, what it complains about instead IS the
        // shape of that destination.
        if (!typeRejected) showFieldErrors(p);
    }

    line();
    line('  A type reported ACCEPTED is one Kora recognises — the remaining');
    line('  complaints describe what that destination needs.');
    line();
}

/**
 * What `mobile_money` and `crypto` destinations contain.
 *
 * `--types` established that both are valid and that each wants a block of
 * its own — `destination.mobile_money is required`, `destination.crypto is
 * required` — without saying what goes inside. Sending the block empty makes
 * Kora enumerate it, the same trick that worked on bank_account.
 *
 * Currency matters per type and is not interchangeable: `crypto` refused GHS
 * outright, so a crypto destination takes a crypto currency. Each case below
 * pairs a type with a currency that type plausibly accepts, and a rejected
 * currency is itself a result.
 */
async function stageDestinationShapes(): Promise<void> {
    rule();
    line('DESTINATION SHAPES — what goes inside mobile_money and crypto');
    rule();

    const unfundable = await unfundableAmount();
    if (unfundable === null) return;

    const cases: Array<{ label: string; type: string; currency: string; block: string }> = [
        { label: 'mobile money, Ghana', type: 'mobile_money', currency: 'GHS', block: 'mobile_money' },
        { label: 'mobile money, Kenya', type: 'mobile_money', currency: 'KES', block: 'mobile_money' },
        { label: 'crypto, USDT', type: 'crypto', currency: 'USDT', block: 'crypto' },
        { label: 'crypto, USDC', type: 'crypto', currency: 'USDC', block: 'crypto' },
    ];

    for (const c of cases) {
        const p = await send('POST', DISBURSE_PATH, {
            reference: `vyre-shape-probe-${c.type}-${c.currency}-${Date.now()}`,
            destination: {
                type: c.type,
                currency: c.currency,
                amount: unfundable,
                narration: 'shape probe',
                customer: { name: 'Probe Probe', email: 'probe@example.com' },
                // Empty, so Kora has to list what belongs in it.
                [c.block]: {},
            },
        });

        show(`${c.label.padEnd(22)} type=${c.type} currency=${c.currency}`, p);
        if (p.status === 422 || p.status === 400) showFieldErrors(p);
        line();
    }

    line('  A currency rejected as "not a valid option" for a type tells you that');
    line('  pairing does not exist, which is as useful as a field list.');
    line();
}

/**
 * The stage that pays for the whole script.
 *
 * Sends a payload designed to be rejected and reads the schema out of the
 * refusal. On the card side one call like this produced the real name of a
 * required field their table had wrong, four undocumented minimums and three
 * enum rejections — none of which were in the documentation.
 */
async function stageSchema(): Promise<void> {
    rule();
    line('SCHEMA — harvesting the real disbursement contract from a 422');
    rule();

    /**
     * ── Two independent guards, so a live key is fine ────────────────
     *
     * An earlier version refused outright on a live key, reasoning that
     * "built to be rejected" is only a belief about an API whose docs have
     * been wrong six times. That reasoning was right and the conclusion was
     * wrong: the KEY TYPE was never the guard. The payload is.
     *
     *   1. The destination is deliberately malformed — empty bank, empty
     *      account, a nonsense currency. This is what makes the 422 happen
     *      and name the fields.
     *
     *   2. The amount is derived from the LIVE BALANCE and set far above
     *      it. So in the one case guard 1 fails to hold — Kora accepting a
     *      payload this script believed it would refuse — the transfer
     *      cannot be funded and no money moves.
     *
     * Guard 2 exists precisely because guard 1 is an assumption. Deriving
     * the amount rather than hardcoding one matters: a hardcoded 999999999
     * is safe until somebody funds the float past it, and then it silently
     * is not.
     */
    const unfundable = await unfundableAmount();
    if (unfundable === null) return;

    /**
     * Deliberately invalid, in every way at once.
     *
     * One field of a type they cannot accept, one empty, one absent, and a
     * nonsense enum — so a single response names as many constraints as it
     * is willing to. The amount is 0 because a zero-amount transfer cannot
     * succeed by accident even if everything else somehow validated.
     */
    /**
     * Built from their documented shape, then broken on purpose.
     *
     * Using their structure rather than a guess matters: a nonsense top-level
     * shape gets one "destination is required" and tells you nothing about
     * what is INSIDE destination. Keeping the envelope right and poisoning
     * the leaves is what makes the response enumerate the leaves.
     *
     * Both destination types, because `bank_account` and `crypto` are
     * different branches and only the crypto one is documented in what we
     * have. The bank branch is the one replacing Nuvion.
     */
    const cases: Array<{ label: string; body: unknown }> = [
        {
            label: 'destination.type = bank_account',
            body: {
                reference: '',
                destination: {
                    type: 'bank_account',
                    amount: unfundable,
                    currency: 'XXX',
                    narration: '',
                    bank_account: { bank: '', account: '' },
                    customer: { name: '', email: 'not-an-email' },
                },
            },
        },
        {
            label: 'destination.type = crypto',
            body: {
                reference: '',
                destination: {
                    type: 'crypto',
                    amount: unfundable,
                    currency: 'XXX',
                    narration: '',
                    crypto: { network: 'NOPE', destination_address: '' },
                    customer: { name: '', email: 'not-an-email' },
                },
            },
        },
        {
            label: 'destination.type = not_a_real_type (enum probe)',
            body: {
                reference: 'probe-enum',
                destination: {
                    type: 'not_a_real_type',
                    amount: unfundable,
                    currency: 'XXX',
                    customer: { email: 'not-an-email' },
                },
            },
        },
    ];

    for (const c of cases) {
        line(`  ── ${c.label} ──`);
        const p = await send('POST', DISBURSE_PATH, c.body);
        show(`POST ${DISBURSE_PATH}`, p);

        if (p.status === 422 || p.status === 400) {
            showFieldErrors(p);
            line();
        }

        if (p.status === 403) {
            line('      403 is ENTITLEMENT, not credentials — the same answer card');
            line('      issuing gives. Disbursement needs enabling separately.');
            line();
        }

        if (p.status === 404) {
            line('      404 means the PATH is wrong, not the payload.');
            line();
        }
    }

    line('  Two things to read out of the above:');
    line();
    line('    1. `destination.amount` is documented as a number and their own');
    line('       example sends it as a STRING. Whichever the 422 complains about');
    line('       is the answer; if it accepts both, the adapter sends a string,');
    line('       because Money.amount is a decimal string everywhere else.');
    line();
    line('    2. The valid values for `destination.type`, from the enum probe.');
    line();
    line('    3. WHETHER FX EXISTS. This is the one that decides the architecture.');
    line('       Nuvion had createFxQuote, so a USD float could pay out NGN. Kora');
    line('       holds separate NGN and USD pots, and if disburse has no FX leg');
    line('       then paying NGN requires HOLDING NGN — which is a treasury');
    line('       change, not an adapter change. Look for any from_currency,');
    line('       source_currency or quote field in the 422, and for whether');
    line('       `currency` is accepted as the destination currency alone.');
    line();
    line('  Anything the adapter hardcodes should come from here, not their docs.');
    line();
}

/* ═══════════════════════════════════════════════════════════════════════
   Main
   ═══════════════════════════════════════════════════════════════════════ */

async function main(): Promise<void> {
    line();
    rule();
    line('KORA PAYOUT PROBE');
    rule();
    line(`  base       ${BASE}`);
    line(`  secret     ${KEY ? `${KEY.slice(0, 7)}… (${KEY.length} chars)` : 'NOT SET'}`);
    line(`  public     ${PUBLIC_KEY ? `${PUBLIC_KEY.slice(0, 7)}… (${PUBLIC_KEY.length} chars)` : 'NOT SET — misc/* will 401'}`);
    line(`  mode       ${IS_LIVE ? 'LIVE KEY — schema stage disabled' : 'test key'}`);
    line();

    if (!KEY) {
        line('  KORA_SECRET_KEY is not set.');
        line();
        line('  If it is in .env, check this script kept `import \'dotenv/config\'` as');
        line('  its FIRST import — a standalone script loads no .env on its own, and');
        line('  that exact omission cost an hour on the card probe.');
        line();
        process.exit(1);
    }

    /**
     * THUNKS, not promises.
     *
     * This was an array of `has('--x') && stageX()`, which CALLS stageX
     * immediately — so every stage started at once and their output
     * interleaved: headers from four stages appeared before any results, and
     * one stage's findings printed in the middle of another's. The `for
     * (… ) await` below only awaited them in order; it never serialised
     * them, while a comment claimed it did.
     *
     * Wrapping each in a function defers the call to the loop, which is what
     * makes the output readable.
     */
    const ran: Array<() => Promise<void>> = [];

    if (has('--auth')) ran.push(() => stageAuth());
    if (has('--balance')) ran.push(() => stageBalance());
    if (has('--banks')) ran.push(() => stageBanks(valueAfter('--banks') ?? 'NG'));
    if (has('--countries')) ran.push(() => stageCountries(allValuesAfter('--countries', 'USD')));
    if (has('--codes')) ran.push(() => stageCodes(valueAfter('--codes') ?? 'NG'));
    if (has('--currency-schema')) {
        ran.push(() => stageCurrencySchema(allValuesAfter('--currency-schema', 'NGN')));
    }
    if (has('--mmo')) ran.push(() => stageMmo(allValuesAfter('--mmo', 'GH')));
    if (has('--disburse-schema')) {
        ran.push(() => stageDisburseSchema(allValuesAfter('--disburse-schema', 'NGN')));
    }
    if (has('--types')) ran.push(() => stageTypes());
    if (has('--shapes')) ran.push(() => stageDestinationShapes());
    if (has('--beneficiary')) ran.push(() => stageBeneficiarySchema());
    if (has('--convert')) {
        const given = allValuesAfter('--convert', '').flatMap((v) => v.split(',')).filter(Boolean);
        ran.push(() => stageConvert(given.length ? given : DEFAULT_PAIRS));
    }
    if (has('--schema')) ran.push(() => stageSchema());

    if (has('--bank-column')) {
        const [country, account] = positionalsAfter('--bank-column', 2);
        if (!account) {
            ran.push(async () => {
                line('  --bank-column needs a country and AN ACCOUNT NUMBER YOU OWN:');
                line();
                line('      --bank-column NG 0123456789');
                line();
                line('  It will not invent one. An earlier version did, and the number');
                line('  it guessed turned out to belong to a real person.');
                line();
            });
        } else {
            ran.push(() => stageBankColumn(country || 'NG', account));
        }
    }

    if (has('--resolve')) {
        const [account, bank] = positionalsAfter('--resolve', 2);
        if (!account || !bank) {
            ran.push(async () => {
                line('  --resolve needs an account number and a bank code:');
                line('      --resolve 0123456789 058');
                line();
            });
        } else {
            ran.push(() => stageResolve(account, bank));
        }
    }

    if (!ran.length) {
        line('  Pick a stage:');
        line();
        line('    --auth               both keys, against the endpoint each one owns');
        line('    --balance            which currency pots exist, is a float funded');
        line('    --banks [NG]         the bank list beneficiaries are built against');
        line('    --countries [USD]    destination countries supported for a currency');
        line('    --codes [NG]         how far Kora codes differ from NIP codes');
        line('    --disburse-schema X  the disburse contract for THAT currency (repeatable)');
        line('    --types              which destination.type values Kora accepts');
        line('    --shapes             what goes inside mobile_money and crypto');
        line('    --currency-schema X  what a BENEFICIARY needs for THAT currency');
        line('                         (repeatable: --currency-schema NGN --currency-schema USD)');
        line('    --bank-column NG ACCT  whether `bank` means the Kora or NIP code');
        line('                           (needs an account number YOU own)');
        line('    --mmo [GH]           mobile-money operators (GH=GHS, KE=KES)');
        line('    --resolve ACCT BANK  name enquiry on one account');
        line('    --schema             harvest the disbursement contract from a 422');
        line('    --beneficiary        harvest the beneficiary contract from a 422');
        line();
        line('  Nothing here moves money.');
        line();
        line('  KORA_SECRET_KEY  money movement and balances');
        line('  KORA_PUBLIC_KEY  everything under /api/v1/misc/* — a secret key gets');
        line('                   401 "Invalid authentication token" from those');
        line();
        return;
    }

    // Genuinely sequential now: each thunk is called only when the previous
    // one has finished.
    for (const stage of ran) await stage();

    rule();
    line('Done. Everything above came from the API, not from a document.');
    rule();
    line();
}

main().catch((e: unknown) => {
    // Message only. The error object carries request headers.
    console.error(`probe failed: ${String((e as Error)?.message ?? e)}`);
    process.exit(1);
});
