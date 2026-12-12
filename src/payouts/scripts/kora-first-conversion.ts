// src/payouts/scripts/kora-first-conversion.ts
//
// The first real currency conversion, deliberately tiny.
//
//   npx ts-node src/payouts/scripts/kora-first-conversion.ts --to NGN
//   npx ts-node src/payouts/scripts/kora-first-conversion.ts --to NGN \
//       --amount 1 --expect-rate 1500 --confirm
//
// ── What this answers ────────────────────────────────────────────────
//
// Whether "conversion is instant" is true in the sense that MATTERS, which
// is not how fast the HTTP call returns. It is: after execute responds, is
// the money in the destination pot immediately spendable by a payout?
//
// Those are different questions and only the second one decides the
// architecture. A 300ms response whose balance lands forty seconds later
// means every payout either waits or needs a pre-funded buffer. So this
// script reads balances before, executes, then polls until the destination
// pot actually moves, and reports both numbers separately.
//
// It also settles the question that has been the biggest unknown in this
// integration: whether Kora's rate response ECHOES the reference we send.
// If it does, the service layer can record the reference before calling and
// a timed-out execute is recoverable with one lookup. If it mints its own,
// a lost response means we never learned the handle.
//
// ── Guards, in the same shape as kora-first-payout.ts ────────────────
//
// 1. DRY RUN BY DEFAULT. Nothing moves without --confirm. And the dry run
//    here is genuinely complete rather than a simulation: the rate call is
//    non-mutating, so a dry run exercises the real endpoint with the real
//    key and shows the real rate. If the pair does not exist, the dry run
//    is where you find out, for free.
//
// 2. --expect-rate IS REQUIRED to go live. The dry run prints the rate; you
//    pass it back. A fresh quote is then fetched and refused if it has
//    moved more than the tolerance. This is the analogue of --expect-name
//    on the payout script: it stops a garbage rate executing silently,
//    which on a conversion is the equivalent of sending to the wrong
//    account.
//
// 3. A HARD CEILING ON THE SOURCE AMOUNT. Not a default — a ceiling no flag
//    can raise. Low enough that a mistake is an annoyance.
//
// 4. IT NEVER RETRIES. The execute call carries no idempotency key of ours,
//    so a request that times out may have converted. Retrying may convert
//    twice, and unlike a double payout there is no recipient to notice — it
//    surfaces weeks later as a balance nobody can explain. On any failure
//    this stops and tells you to reconcile.

import 'dotenv/config';

import { listBalances } from '../providers/kora/client';
import { executeConversion, fetchConversion, quoteConversion } from '../providers/kora/conversion';
import { PayoutError } from '../core/errors';

/* ═══════════════════════════════════════════════════════════════════════
   The ceiling
   ═══════════════════════════════════════════════════════════════════════ */

/**
 * The most this script will ever convert, in SOURCE currency major units.
 *
 * A limit, not a default. Raising it is a code change someone has to
 * justify, which is the point — a flag that can lift its own ceiling is not
 * a ceiling.
 */
const MAX_SOURCE_AMOUNT: Record<string, number> = {
    USD: 2,
    NGN: 2000,
    GHS: 20,
    KES: 200,
    ZAR: 30,
};

/** How far the fresh quote may have drifted from --expect-rate. */
const DEFAULT_TOLERANCE_BPS = 200; // 2%

/** How long to wait for the destination pot to actually move. */
const BALANCE_POLL_TIMEOUT_MS = 120_000;
const BALANCE_POLL_INTERVAL_MS = 500;

/* ═══════════════════════════════════════════════════════════════════════
   Arguments
   ═══════════════════════════════════════════════════════════════════════ */

const argv = process.argv.slice(2);
const has = (f: string) => argv.includes(f);

function arg(flag: string): string | undefined {
    const i = argv.indexOf(flag);
    if (i === -1) return undefined;
    const next = argv[i + 1];
    return next && !next.startsWith('--') ? next : undefined;
}

const line = (s = '') => console.log(s);
const rule = () => line('─'.repeat(72));

function fail(message: string): never {
    line();
    line(`  REFUSED: ${message}`);
    line();
    process.exit(1);
}

/** Decimal places in a numeric string. */
function decimalPlaces(value: string): number {
    const dot = value.indexOf('.');
    return dot === -1 ? 0 : value.length - dot - 1;
}

/** Half-up to `places`, as a string. For comparing, never for money. */
function round(value: string, places: number): string {
    const n = Number(value);
    if (!Number.isFinite(n)) return value;
    return n.toFixed(places);
}

function describe(e: unknown): string {
    if (e instanceof PayoutError) {
        const detail = e.meta.detail ? ` — ${e.meta.detail}` : '';
        return `[${e.code}] ${e.message}${detail}`;
    }
    return e instanceof Error ? e.message : String(e);
}

/* ═══════════════════════════════════════════════════════════════════════
   Balances
   ═══════════════════════════════════════════════════════════════════════ */

async function pots(): Promise<Record<string, number>> {
    const all = await listBalances();
    const out: Record<string, number> = {};
    for (const [currency, pot] of Object.entries(all)) {
        if (pot && typeof pot.available_balance === 'number') out[currency] = pot.available_balance;
    }
    return out;
}

/**
 * Wait for the destination pot to rise. THE measurement.
 *
 * Returns how long it took, or null on timeout. A timeout is not evidence
 * that the conversion failed — only that the balance has not moved yet,
 * which is itself the answer to whether the money is immediately spendable.
 */
async function waitForCredit(
    currency: string,
    before: number,
    startedAt: number,
): Promise<{ ms: number; after: number } | null> {
    while (Date.now() - startedAt < BALANCE_POLL_TIMEOUT_MS) {
        await new Promise((r) => setTimeout(r, BALANCE_POLL_INTERVAL_MS));

        let now: Record<string, number>;
        try {
            now = await pots();
        } catch {
            // A failed balance read is not a failed conversion. Keep polling.
            continue;
        }

        const after = now[currency];
        if (typeof after === 'number' && after > before) {
            return { ms: Date.now() - startedAt, after };
        }
    }
    return null;
}

/* ═══════════════════════════════════════════════════════════════════════
   Main
   ═══════════════════════════════════════════════════════════════════════ */

async function main(): Promise<void> {
    const from = (arg('--from') ?? 'USD').toUpperCase();
    const to = (arg('--to') ?? '').toUpperCase();
    const amount = arg('--amount') ?? '1';
    const expectRate = arg('--expect-rate');
    const toleranceBps = Number(arg('--tolerance-bps') ?? DEFAULT_TOLERANCE_BPS);
    const live = has('--confirm');

    rule();
    line('KORA — FIRST CONVERSION');
    rule();
    line(`  from        ${from}`);
    line(`  to          ${to || '(not given)'}`);
    line(`  amount      ${amount} ${from}`);
    line(`  mode        ${live ? 'LIVE — money will move' : 'DRY RUN — rate only, nothing moves'}`);
    line();

    if (!to) {
        line('  --to is required. The four corridors Kora serves for payouts:');
        line();
        line('    NGN   bank account        (proven: a real ₦100 payout settled)');
        line('    KES   mobile money');
        line('    ZAR   bank account');
        line('    GHS   mobile money');
        line();
        line('  Start with NGN. It is the only corridor where the payout leg is');
        line('  already proven, so a failure can only be the conversion.');
        line();
        fail('No destination currency.');
    }

    if (from === to) fail(`${from} to ${to} is not a conversion.`);

    /* ── The ceiling ─────────────────────────────────────────────────── */

    const ceiling = MAX_SOURCE_AMOUNT[from];
    if (ceiling === undefined) {
        fail(`No ceiling is defined for ${from}. Add one to MAX_SOURCE_AMOUNT before converting it.`);
    }

    const numeric = Number(amount);
    if (!Number.isFinite(numeric) || numeric <= 0) fail(`--amount must be positive, got "${amount}".`);
    if (numeric > ceiling) {
        fail(`${amount} ${from} is above this script's ceiling of ${ceiling} ${from}. It will not convert more.`);
    }

    /**
     * Checked here rather than after the quote, so an invocation that can
     * never succeed costs no network call and the guard is testable without
     * credentials.
     */
    if (live && !expectRate) {
        fail(
            '--confirm requires --expect-rate. Run the dry run first, read the rate, and pass it back. ' +
                'Without it this script would convert at whatever rate came down the wire, which on a ' +
                'money-moving call is not something to do blind.',
        );
    }

    /* ── Balances before ─────────────────────────────────────────────── */

    let before: Record<string, number>;
    try {
        before = await pots();
    } catch (e) {
        line(`  Could not read balances: ${describe(e)}`);
        line();
        line('  Worth resolving first — without a before reading there is nothing');
        line('  to measure the credit against, which is the point of this script.');
        line('  A 401 here is usually the IP whitelist rather than the key: that');
        line('  caused a wrong diagnosis once already.');
        line();
        fail('No balance reading.');
    }

    line('  Balances now:');
    for (const [currency, value] of Object.entries(before).sort()) {
        line(`    ${currency.padEnd(6)} ${value.toFixed(2)}`);
    }
    line();

    const sourceBefore = before[from];
    if (typeof sourceBefore !== 'number') {
        fail(`There is no ${from} pot on this account. Nothing to convert from.`);
    }
    if (sourceBefore < numeric) {
        fail(`The ${from} pot holds ${sourceBefore.toFixed(2)}, which is less than ${amount}.`);
    }

    const destBefore = before[to] ?? 0;
    if (before[to] === undefined) {
        line(`  Note: there is no ${to} pot yet. If the conversion works, one should`);
        line(`  appear — and whether it appears is itself worth watching.`);
        line();
    }

    /* ── Quote. Non-mutating, so this is the real dry run. ───────────── */

    const sentReference = `vyre-rate-${from}-${to}-${Date.now()}`;

    rule();
    line('QUOTE');
    rule();
    line(`  reference sent   ${sentReference}`);

    /**
     * ── Two unpinned things, settled here ────────────────────────────
     *
     * Which key this endpoint wants, and whether `amount` may be a decimal
     * string. Kora's docs type the amount `number` and their sample sends
     * one — but their sample also carries no Authorization header at all,
     * so it cannot be complete, and disburse is documented `number` while
     * accepting a numeric string.
     *
     * Rather than guess, try the combinations. The call is NON-MUTATING, so
     * every attempt is free and nothing moves. Whichever works gets
     * reported, and gets pinned in QuoteOptions afterwards.
     *
     * Ordered by what is most likely: secret key (this is not a /misc/
     * endpoint) and a string amount (disburse's precedent).
     */
    const attempts: Array<{ label: string; auth: 'secret' | 'public'; amountAsNumber: boolean }> = [
        { label: 'secret key, string amount', auth: 'secret', amountAsNumber: false },
        { label: 'secret key, number amount', auth: 'secret', amountAsNumber: true },
        { label: 'public key, string amount', auth: 'public', amountAsNumber: false },
        { label: 'public key, number amount', auth: 'public', amountAsNumber: true },
    ];

    const quoteStarted = Date.now();
    let quote;
    let worked: (typeof attempts)[number] | undefined;
    const rejections: string[] = [];

    for (const attempt of attempts) {
        try {
            quote = await quoteConversion({ amount, currency: from }, to, {
                reference: sentReference,
                auth: attempt.auth,
                amountAsNumber: attempt.amountAsNumber,
            });
            worked = attempt;
            break;
        } catch (e) {
            rejections.push(`${attempt.label.padEnd(28)} ${describe(e)}`);
        }
    }

    if (!quote || !worked) {
        line(`  Every combination failed after ${Date.now() - quoteStarted}ms:`);
        line();
        for (const r of rejections) line(`    ${r}`);
        line();
        /**
         * ── What the balances read rules out, and what it does NOT ────
         *
         * CERTAIN: the secret key is valid. A missing or wrong key fails
         * everywhere, and balances succeeded on it seconds ago.
         *
         * NOT ESTABLISHED: that the IP is whitelisted for THIS endpoint.
         *
         * An earlier version of this block claimed balances proved the IP
         * was fine. That only follows if /api/v1/balances is itself
         * IP-gated, which has never been verified here — what was measured
         * is that DISBURSE is IP-whitelisted. If Kora gates only
         * money-moving endpoints, a balances read says nothing about the
         * address, and conversion moves money.
         *
         * So the honest position is two candidates, not one, and the way to
         * separate them is a second run rather than an argument. Saying
         * "proven" about the weaker half is how an email went to Kora about
         * account permissions when the cause was a rotated laptop IP.
         */
        const unauthorized = rejections.some((r) => /not authorized to access|whitelist/i.test(r));

        line('  WHAT THIS RULES OUT, AND WHAT IT DOES NOT');
        line();
        line('    The balances read above succeeded on the SECRET key, so:');
        line();
        line('      · the secret key is valid            — CERTAIN. A bad key');
        line('                                             fails everywhere.');
        line('      · the path exists and is auth-gated  — CERTAIN. A wrong path');
        line('                                             404s; this was 401.');
        line();
        line('      · the IP is whitelisted              — SAYS NOTHING, and not');
        line('                                             for the reason first');
        line('                                             written here. See below.');
        line();
        line('    ── A retracted conclusion, kept because it cost half a day ──');
        line();
        line('    This block briefly claimed, as a measured fact, that');
        line('    /api/v1/balances is NOT IP-gated — on the strength of one run');
        line('    where balances returned 200 and disburse returned 401 seconds');
        line('    later. Balances later returned 401 with the same message, so');
        line('    that was false.');
        line();
        line('    The likelier explanation is that the CALLING ADDRESS IS NOT');
        line('    STABLE between consecutive requests. Carrier-grade NAT hands out');
        line('    a pool, so one call can leave from a whitelisted address and the');
        line('    next from a different one. That produces exactly this: a 200');
        line('    followed by a 401, and a whitelist entry that appears not to');
        line('    work.');
        line();
        line('    The consequence for diagnosis is the important part: from such a');
        line('    connection NOTHING can be established about which endpoints are');
        line('    IP-gated or whether a product is enabled, because the variable');
        line('    changes between measurements. Run from a host with a reserved');
        line('    address before concluding anything.');
        line();

        if (unauthorized) {
            line('  CHECK THE IP FIRST, AND CHECK IT WITH THIS:');
            line();
            line('    npx ts-node src/payouts/scripts/kora-payout-probe.ts --schema');
            line();
            line('    That sends a deliberately malformed DISBURSE payload. Disburse');
            line('    is IP-gated and its validation runs after auth, so:');
            line();
            line('      422 with field errors  → the IP is allowed on money-moving');
            line('                               endpoints, so this 401 is something');
            line('                               else — most likely entitlement');
            line('      401                    → the IP. Same cause as here.');
            line();
            line('    No money can move: the destination is malformed and the amount');
            line('    is derived far above the live balance.');
            line();
            line('    ── Why this is the first thing to check, every time ─────────');
            line();
            line('    This exact message has meant the IP three times on this');
            line('    project, and was twice diagnosed as an account permission');
            line('    problem instead — once far enough to draft an email to Kora.');
            line('    A laptop on Nigerian consumer broadband rotates its address,');
            line('    so chasing it is a treadmill. Run money-moving tests from the');
            line('    VM, whose address is reserved.');
            line();
            line('    Current public IP of this machine:');
            line('      curl -s https://api.ipify.org');
            line();
            line('    Only after --schema returns 422 is "this is not an IP problem"');
            line('    a claim worth making to Kora.');
            line();
        } else {
            line(`    If an error above names the pair or the currency, Kora does not`);
            line(`    convert ${from} into ${to} and that corridor cannot be funded`);
            line(`    from the ${from} balance at all — it needs another route.`);
            line();
        }

        line('  The public key returning "invalid authorization key" is expected:');
        line('  /conversions/ is not a /misc/ endpoint, so the secret key is the');
        line('  right class. That is one guess removed rather than a failure.');
        line();
        line('  The probe checks all four pairs at once and costs nothing:');
        line('    npx ts-node src/payouts/scripts/kora-payout-probe.ts --convert');
        line();
        fail('No quote — most likely an account entitlement, not this code.');
    }

    const quoteMs = Date.now() - quoteStarted;

    if (worked !== attempts[0]) {
        line(`  ⚠ The default combination was refused. What worked: ${worked.label}`);
        line();
        for (const r of rejections) line(`    rejected: ${r}`);
        line();
        line('    Pin this in QuoteOptions in providers/kora/conversion.ts —');
        line(`    auth: '${worked.auth}', amountAsNumber: ${worked.amountAsNumber} — and delete the`);
        line('    "UNPINNED" notes there. Leaving it to a runtime fallback would');
        line('    mean production discovering it on the first conversion.');
        line();
    } else {
        line(`  key/amount shape  ${worked.label} (the default — nothing to change)`);
    }

    line(`  responded in     ${quoteMs}ms`);
    line(`  rate             ${quote.rate}`);
    line(`  ${amount} ${from} buys   ${quote.to.amount} ${to}`);
    line(`  expires in       ${quote.expiresInSeconds}s  (at ${quote.expiresAt.toISOString()})`);
    line(`  rate reference   ${quote.rateReference}`);
    line();

    /* ── The reference question, answered ────────────────────────────── */

    const echoed = quote.rateReference === sentReference;
    line(`  REFERENCE: ${echoed ? 'ECHOED — the handle is OURS' : 'MINTED BY KORA'}`);
    line();
    if (echoed) {
        line('    Kora returned the reference we sent. So the service layer can');
        line('    write it to the ledger BEFORE calling execute, and a timed-out');
        line('    conversion is then recoverable with a single lookup. That is');
        line('    what makes per-payout conversion safe enough to put on a');
        line('    customer\'s path.');
    } else {
        line('    Kora minted its own, so it only exists once the response');
        line('    arrives — and a lost response means we never learn it.');
        line('    Reconciling a timed-out conversion would mean scanning history');
        line('    by amount and timestamp, which is not something to do while a');
        line('    customer waits. That argues for keeping a funded local buffer');
        line('    so conversion is never on the critical path.');
    }
    line();

    /* ── Dry run stops here ──────────────────────────────────────────── */

    if (!live) {
        rule();
        line('DRY RUN — nothing moved');
        rule();
        line('  The rate above is real: this endpoint is non-mutating, so the dry');
        line('  run used the live API and the live key. Only the execute call was');
        line('  skipped.');
        line();
        line('  To convert for real, pass the rate back:');
        line();
        line(`    npx ts-node src/payouts/scripts/kora-first-conversion.ts \\`);
        line(`        --from ${from} --to ${to} --amount ${amount} \\`);
        line(`        --expect-rate ${quote.rate} --confirm`);
        line();
        line('  A fresh quote is fetched then, and refused if the rate has moved');
        line(`  more than ${toleranceBps} bps from what you pass.`);
        line();
        return;
    }

    /* ── Going live ──────────────────────────────────────────────────── */

    // Presence was checked before any network call; this is the value check.
    const expected = Number(expectRate);
    const actual = Number(quote.rate);
    if (!Number.isFinite(expected) || expected <= 0) fail(`--expect-rate must be a positive number, got "${expectRate}".`);

    const driftBps = Math.abs((actual - expected) / expected) * 10_000;
    line(`  rate drift from --expect-rate: ${driftBps.toFixed(1)} bps (tolerance ${toleranceBps})`);

    if (driftBps > toleranceBps) {
        fail(
            `The rate has moved ${driftBps.toFixed(1)} bps from ${expectRate} to ${quote.rate}. ` +
                'Nothing was sent. Re-run the dry run and pass the new rate, or raise --tolerance-bps ' +
                'if the move is genuinely expected.',
        );
    }
    line('      ✓ rate within tolerance');

    if (quote.expiresAt.getTime() - Date.now() < 5_000) {
        fail('This quote has under 5 seconds left. Re-run — a quote that expires mid-call is not worth racing.');
    }
    line('      ✓ quote has headroom');
    line();

    /* ── Execute. One attempt, ever. ─────────────────────────────────── */

    rule();
    line('EXECUTE — converting now');
    rule();

    const executeStarted = Date.now();
    let result;
    try {
        // No key fallback here, deliberately: this call moves money, and
        // retrying a money-moving request with different credentials is how
        // one conversion becomes two.
        result = await executeConversion(
            quote,
            { name: arg('--customer-name') ?? 'Vyre Treasury' },
            'Vyre first conversion test',
        );
    } catch (e) {
        const ms = Date.now() - executeStarted;
        line(`  FAILED after ${ms}ms`);
        line(`  ${describe(e)}`);
        line();
        line('  ── DO NOT RE-RUN THIS BLIND ──');
        line();
        line('  The execute call carries no idempotency key of ours, so this may');
        line('  have converted before failing. Check before doing anything else:');
        line();
        line(`    rate reference   ${quote.rateReference}`);
        line();
        line('  Read the balances and the conversion history, and only convert');
        line('  again once you know this one did not land.');
        line();
        process.exit(1);
    }
    const executeMs = Date.now() - executeStarted;

    line(`  responded in     ${executeMs}ms`);
    line(`  status           ${result.status}`);
    line(`  converted        ${result.convertedAmount ?? '(not stated)'} ${to}`);
    line(`  rate applied     ${result.rate ?? '(not stated)'}`);
    line(`  reference        ${result.reference ?? '(none returned)'}`);
    if (result.message) line(`  message          ${result.message}`);
    line();

    if (result.rate && quote.rate) {
        /**
         * ── Compare at the SHORTER precision, not as strings ──────────
         *
         * An earlier version compared the two rates with !== and announced
         * that the quote was "indicative rather than binding" on the first
         * real conversion. It was wrong: quoted 1482.398062 and applied
         * 1482.3981 are the same rate, the second reported to four decimal
         * places.
         *
         * That false alarm pointed at a real design decision — whether the
         * margin has to absorb rate drift between quote and execution — so
         * getting it wrong would have led to building for a risk that is
         * not there.
         */
        const places = Math.min(decimalPlaces(result.rate), decimalPlaces(quote.rate));
        const same = round(result.rate, places) === round(quote.rate, places);

        if (same) {
            line(`  Rate honoured: quoted ${quote.rate}, applied ${result.rate}`);
            line(`  (identical at ${places} dp — the shorter of the two).`);
            line();
            line('    So the quote is BINDING. A customer can be shown a rate and');
            line('    held to it, and the margin covers Vyre\'s spread rather than');
            line('    rate drift between quote and execution.');
            line();
        } else {
            line(`  ⚠ The rate APPLIED (${result.rate}) genuinely differs from the`);
            line(`    rate QUOTED (${quote.rate}) — not a precision artefact; they`);
            line(`    disagree at ${places} dp.`);
            line();
            line('    That means the quote is indicative rather than binding, and a');
            line('    customer cannot be shown a rate and held to it without Vyre');
            line('    absorbing the difference in its margin.');
            line();
        }
    }

    /* ── The measurement that decides the architecture ───────────────── */

    rule();
    line('IS IT SPENDABLE YET?');
    rule();
    line(`  Polling the ${to} pot every ${BALANCE_POLL_INTERVAL_MS}ms...`);
    line();

    const creditStarted = Date.now();
    const credited = await waitForCredit(to, destBefore, creditStarted);

    if (!credited) {
        line(`  The ${to} pot has not risen after ${Math.round(BALANCE_POLL_TIMEOUT_MS / 1000)}s.`);
        line();
        line('  That does NOT mean the conversion failed — the response above says');
        line('  otherwise. It means the credit is not immediately visible, and');
        line('  therefore not immediately spendable.');
        line();
        line('  If that holds, conversion cannot sit on a customer\'s payout path:');
        line('  you need a pre-funded pot in each currency, topped up by a');
        line('  background worker. Check the balance again in a few minutes to see');
        line('  how long it actually takes.');
        line();
    } else {
        line(`  ${to} pot: ${destBefore.toFixed(2)} -> ${credited.after.toFixed(2)}`);
        line(`  Visible after ${credited.ms}ms.`);
        line();
        line(`  execute response   ${executeMs}ms`);
        line(`  balance visible    ${credited.ms}ms after execute returned`);
        line();

        if (credited.ms <= 2_000) {
            line('  So the money IS immediately spendable, and a payout can follow a');
            line('  conversion directly. The flow works as planned:');
            line();
            line(`    convert ${from} -> ${to}, then disburse from the ${to} pot.`);
            line();
            line('  A local buffer is then an optimisation for latency and for');
            line('  robustness — it keeps conversion off the critical path, where a');
            line('  lost response has no idempotency key to recover with — rather');
            line('  than something the design requires.');
        } else {
            line(`  ${credited.ms}ms is not instant for a user waiting on a payout.`);
            line('  Add it to the two API round trips and decide whether that fits');
            line('  inside the time you want a transfer to take. If not, pre-fund');
            line('  the pot and top it up in the background.');
        }
        line();
    }

    /* ── Source side and lookup ──────────────────────────────────────── */

    try {
        const after = await pots();
        line('  Balances after:');
        for (const [currency, value] of Object.entries(after).sort()) {
            const was = before[currency];
            const delta = typeof was === 'number' ? value - was : value;
            const mark = Math.abs(delta) > 0.004 ? ` (${delta > 0 ? '+' : ''}${delta.toFixed(2)})` : '';
            line(`    ${currency.padEnd(6)} ${value.toFixed(2)}${mark}`);
        }
        line();

        const sourceAfter = after[from];
        if (typeof sourceAfter === 'number') {
            const spent = sourceBefore - sourceAfter;
            line(`  ${from} actually spent: ${spent.toFixed(2)} against ${amount} requested.`);
            if (Math.abs(spent - numeric) > 0.01) {
                line('    These differ, which means there is a fee or a spread on top of');
                line('    the amount. Worth knowing exactly what, because it is a cost');
                line('    per payout that nothing in the quote mentioned.');
            }
            line();
        }
    } catch (e) {
        line(`  Could not read balances after: ${describe(e)}`);
        line();
    }

    const lookupRef = result.reference ?? quote.rateReference;
    rule();
    line(`LOOKUP — GET /conversions/${lookupRef}`);
    rule();

    try {
        const found = await fetchConversion(lookupRef);
        if (!found) {
            line('  Not found.');
            line();
            line('  If result.reference was returned and this still 404s, the lookup');
            line('  path takes something else again — and the reconciliation story');
            line('  for a lost response is weaker than it looks. Worth resolving');
            line('  before conversion goes anywhere near a customer.');
        } else {
            line(`  status        ${found.status}`);
            line(`  converted     ${found.convertedAmount ?? '(not stated)'}`);
            line(`  rate          ${found.rate ?? '(not stated)'}`);
            line(`  reference     ${found.reference ?? '(none)'}`);
            line();
            line('  This is the call that resolves a timed-out conversion, so it');
            line('  working on a reference we hold is what makes the retry story');
            line('  safe.');
        }
    } catch (e) {
        line(`  Failed: ${describe(e)}`);
    }

    line();
    rule();
    line('NEXT');
    rule();
    line(`  There is now ${to} in the pot. The payout leg is a separate script`);
    line('  with its own ceiling and its own name check:');
    line();
    line(`    npx ts-node src/payouts/scripts/kora-first-payout.ts --help`);
    line();
    line('  Two scripts rather than one on purpose: each moves money once, and');
    line('  a single script doing both would have two irreversible steps behind');
    line('  one --confirm.');
    line();
}

main().catch((e) => {
    line();
    line(`  UNHANDLED: ${describe(e)}`);
    line();
    line('  If this happened after the execute call, check whether the conversion');
    line('  landed before running anything again.');
    line();
    process.exit(1);
});
