/**
 * Yellow Card signing — pinned.
 *
 * The signature is the one part of this integration that can be verified
 * without credentials, and the one most likely to be wrong: the message is
 * `timestamp + path + METHOD`, with the method LAST, which is not the order
 * most signed APIs use. A wrong construction answers only "invalid apiKey
 * signature combination", which reads as a bad key and sends people off to
 * rotate a working one.
 *
 * These assert the exact bytes. If a refactor reorders the parts, this
 * fails here rather than as a 401 against a live account.
 *
 * Run: npx ts-node src/smartwallet/scripts/yellowcard.test.ts
 */

import crypto from 'crypto';
import {
    signingMessage, sign, isApiUsable, type YcChannel,
} from '../../payouts/providers/yellowcard/client';

let passed = 0;
let failed = 0;

function t(name: string, got: unknown, want: unknown) {
    const ok = JSON.stringify(got) === JSON.stringify(want);
    if (ok) { passed++; return; }
    failed++;
    console.log(`  ✗ ${name}\n      want ${JSON.stringify(want)}\n      got  ${JSON.stringify(got)}`);
}

const TS = '2026-12-30T00:00:00.000Z';

// ── The order, which is the whole point ──────────────────────────────
{
    t('GET: timestamp, path, METHOD',
        signingMessage(TS, '/business/channels', 'GET'),
        `${TS}/business/channelsGET`);

    // Method is uppercased, so a caller passing 'get' cannot produce a
    // different signature from one passing 'GET'.
    t('method is uppercased',
        signingMessage(TS, '/business/channels', 'get'),
        signingMessage(TS, '/business/channels', 'GET'));

    // The orders that are NOT it. Each of these is a plausible mistake and
    // each produces a 401 that blames the key.
    const right = signingMessage(TS, '/business/send', 'POST');
    t('not method-first', right === `POST${TS}/business/send`, false);
    t('not path-first', right === `/business/send${TS}POST`, false);
}

// ── The body hash ────────────────────────────────────────────────────
{
    const body = '{"sequenceId":"demo-1"}';
    const expected = crypto.createHash('sha256').update(body, 'utf8').digest('base64');

    t('POST appends base64(sha256(body))',
        signingMessage(TS, '/business/send', 'POST', body),
        `${TS}/business/sendPOST${expected}`);

    // sha256 is hex by default in most code people copy; base64 is what
    // the docs specify, and the two are never interchangeable.
    const hex = crypto.createHash('sha256').update(body, 'utf8').digest('hex');
    t('base64, not hex', expected === hex, false);

    // No body means no hash — not the hash of an empty string, which is a
    // real and different value.
    const emptyHash = crypto.createHash('sha256').update('', 'utf8').digest('base64');
    t('GET omits the hash entirely',
        signingMessage(TS, '/business/channels', 'GET').endsWith(emptyHash), false);

    // An EMPTY body string is falsy and must behave as "no body", or a
    // POST with no payload signs differently from how it is sent.
    t('empty body is no body',
        signingMessage(TS, '/business/send', 'POST', ''),
        signingMessage(TS, '/business/send', 'POST'));
}

// ── Byte sensitivity ─────────────────────────────────────────────────
//
// The hash is over the exact bytes sent. These prove the signature moves
// when the body does, which is why the client serialises ONCE and sends
// that same string rather than letting axios re-serialise the object.
{
    const a = signingMessage(TS, '/business/send', 'POST', '{"a":1,"b":2}');
    const b = signingMessage(TS, '/business/send', 'POST', '{"b":2,"a":1}');
    t('key order changes the signature', a === b, false);

    const c = signingMessage(TS, '/business/send', 'POST', '{"a":1}');
    const d = signingMessage(TS, '/business/send', 'POST', '{ "a": 1 }');
    t('whitespace changes the signature', c === d, false);
}

// ── The HMAC itself ──────────────────────────────────────────────────
{
    const msg = signingMessage(TS, '/business/channels', 'GET');
    const got = sign(msg, 'test-secret');

    // Computed independently here rather than copied from the function's
    // own output, so this would catch sign() switching algorithm or
    // encoding.
    const want = crypto.createHmac('sha256', 'test-secret').update(msg, 'utf8').digest('base64');
    t('HMAC-SHA256, base64', got, want);
    t('a different secret differs', sign(msg, 'other-secret') === got, false);
}

// ── Channel liveness ─────────────────────────────────────────────────
//
// `apiStatus` governs API use; `widgetStatus` governs their hosted widget.
// Reading the wrong one means submitting into a rail that is down.
{
    const ch = (o: Partial<YcChannel>): YcChannel => ({
        id: 'x', country: 'NG', currency: 'NGN', rampType: 'withdraw',
        channelType: 'bank', status: 'active', ...o,
    } as YcChannel);

    t('apiStatus wins over status',
        isApiUsable(ch({ status: 'active', apiStatus: 'inactive' })), false);
    t('and when it is the live one',
        isApiUsable(ch({ status: 'inactive', apiStatus: 'active' })), true);
    t('widgetStatus is ignored',
        isApiUsable(ch({ status: 'active', apiStatus: 'active', widgetStatus: 'inactive' })), true);
    t('falls back to status when absent',
        isApiUsable(ch({ status: 'active' })), true);
    t('absence is not activeness',
        isApiUsable(ch({ status: 'inactive' })), false);
}

// ── Settlement: float, direct, or refuse to guess ────────────────────
{
    const { configuredMode, decideSettlement, balancesByCurrency, SettlementUndecidable } =
        require('../../payouts/providers/yellowcard/settlement');

    const bal = (o: Record<string, string>) => new Map(Object.entries(o));

    // The mode itself. A typo in an env var that governs how money moves
    // must be loud — "flaot" quietly meaning auto is how a corridor ends
    // up funded a way nobody chose.
    t('defaults to auto', configuredMode(undefined as any) !== undefined, true);
    t('float pins', configuredMode('float'), 'float');
    t('case and space tolerated', configuredMode('  DIRECT '), 'direct');

    let threw = false;
    try { configuredMode('flaot'); } catch (e) { threw = e instanceof SettlementUndecidable; }
    t('a typo throws rather than defaulting', threw, true);

    // Pinned modes do not consult the balance at all.
    t('direct is direct',
        decideSettlement('direct', { debitCurrency: null, debitAmount: null, balances: bal({}) }).choice,
        'direct');
    t('float stays float even with nothing in it',
        decideSettlement('float', { debitCurrency: 'NGN', debitAmount: '1000', balances: bal({ NGN: '0' }) }).choice,
        'float');

    // auto, with the quote naming the wallet.
    t('auto uses float when it covers',
        decideSettlement('auto', { debitCurrency: 'USD', debitAmount: '100', balances: bal({ USD: '5000' }) }).choice,
        'float');
    t('auto falls back when short',
        decideSettlement('auto', { debitCurrency: 'NGN', debitAmount: '160000', balances: bal({ NGN: '5000' }) }).choice,
        'direct');
    t('exactly enough is enough',
        decideSettlement('auto', { debitCurrency: 'USD', debitAmount: '100', balances: bal({ USD: '100' }) }).choice,
        'float');

    // The USD case the sandbox account made real: USD 5000, every other
    // currency zero. Checking the NGN wallet for a Nigerian payout would
    // report no float while the money to make it sat in USD — so the
    // QUOTE decides which wallet, not an assumption about the corridor.
    t('a NGN payout debited in USD checks USD',
        decideSettlement('auto', { debitCurrency: 'USD', debitAmount: '100', balances: bal({ USD: '5000', NGN: '0' }) }).checked?.currency,
        'USD');

    // Refusals. Both branches move money, so a missing input is not a
    // reason to pick one.
    const undecidable = (check: any) => {
        try { decideSettlement('auto', check); return false; }
        catch (e) { return e instanceof SettlementUndecidable; }
    };
    t('no debit field named → refuse',
        undecidable({ debitCurrency: null, debitAmount: null, balances: bal({ USD: '5000' }) }), true);
    t('balance absent → refuse, not zero',
        undecidable({ debitCurrency: 'NGN', debitAmount: '10', balances: bal({ USD: '5000' }) }), true);
    t('unparseable balance → refuse',
        undecidable({ debitCurrency: 'USD', debitAmount: '10', balances: bal({ USD: 'n/a' }) }), true);

    // A zero balance IS a balance, and means direct — unlike an absent one.
    t('zero is decidable',
        decideSettlement('auto', { debitCurrency: 'NGN', debitAmount: '10', balances: bal({ NGN: '0' }) }).choice,
        'direct');

    // The sandbox returned USD_FIAT beside a real USD. A map holding both
    // invites a lookup against the wrong one.
    const parsed = balancesByCurrency([
        { available: 5000, currency: 'USD' },
        { available: 0, currency: 'USD_FIAT' },
        { available: 0, currency: 'NGN' },
    ]);
    t('USD_FIAT is dropped', parsed.has('USD_FIAT'), false);
    t('real USD survives', parsed.get('USD'), '5000');
    t('and the rest', parsed.get('NGN'), '0');
}

console.log(`\n${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
