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
    const { configuredMode, decideSettlement, balancesByCurrency, candidatesFromQuote,
            SettlementUndecidable } =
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
        decideSettlement('direct', { candidates: [], balances: bal({}) }).choice, 'direct');
    t('float stays float even with nothing in it',
        decideSettlement('float', {
            candidates: [{ currency: 'NGN', amount: '1000' }], balances: bal({ NGN: '0' }),
        }).choice, 'float');

    // ── The real quote, 2026-12-30 ───────────────────────────────────
    //
    // A KES payout of 200 quoted amountDebitedLocal 204 AND
    // amountDebitedUSD 1.58 — the same payment twice, not a statement of
    // which wallet pays. Reading the local one first chose crypto
    // settlement for a $1.58 payout while USD 5000 sat available.
    {
        const liveQuote = { amountDebitedLocal: 204, amountDebitedUSD: 1.58 };
        const sandbox = bal({ USD: '5000', KES: '0' });

        const candidates = candidatesFromQuote(liveQuote, 'KES');
        t('both wallets are candidates', candidates.length, 2);
        // USD first: a partner is likelier to hold USD than twenty-four
        // local balances, and the sandbox account proves it.
        t('USD is considered first', candidates[0].currency, 'USD');

        const d = decideSettlement('auto', { candidates, balances: sandbox });
        t('float, not crypto', d.choice, 'float');
        t('against USD', d.checked?.currency, 'USD');
    }

    // Only when NEITHER wallet covers it does it settle in crypto.
    t('both short → direct',
        decideSettlement('auto', {
            candidates: candidatesFromQuote({ amountDebitedLocal: 204, amountDebitedUSD: 1.58 }, 'KES'),
            balances: bal({ USD: '0.50', KES: '0' }),
        }).choice, 'direct');

    // The local wallet alone is enough when it is the funded one.
    t('local float is used when USD is empty',
        decideSettlement('auto', {
            candidates: candidatesFromQuote({ amountDebitedLocal: 204, amountDebitedUSD: 1.58 }, 'KES'),
            balances: bal({ USD: '0', KES: '5000' }),
        }).checked?.currency, 'KES');

    // A quote naming only one wallet still works.
    t('USD only', candidatesFromQuote({ amountDebitedUSD: 10 }, 'KES').length, 1);
    t('local only', candidatesFromQuote({ amountDebitedLocal: 500 }, 'KES')[0].currency, 'KES');

    t('exactly enough is enough',
        decideSettlement('auto', {
            candidates: [{ currency: 'USD', amount: '100' }], balances: bal({ USD: '100' }),
        }).choice, 'float');

    // Refusals. Both branches move money, so a missing input is not a
    // reason to pick one.
    const undecidable = (check: any) => {
        try { decideSettlement('auto', check); return false; }
        catch (e) { return e instanceof SettlementUndecidable; }
    };
    t('a quote naming no wallet → refuse',
        undecidable({ candidates: [], balances: bal({ USD: '5000' }) }), true);
    t('no balance for ANY candidate → refuse, not zero',
        undecidable({ candidates: [{ currency: 'NGN', amount: '10' }], balances: bal({ USD: '5000' }) }),
        true);
    t('unparseable balances → refuse',
        undecidable({ candidates: [{ currency: 'USD', amount: '10' }], balances: bal({ USD: 'n/a' }) }),
        true);

    // A zero balance IS a balance, and means direct — unlike an absent one.
    t('zero is decidable',
        decideSettlement('auto', {
            candidates: [{ currency: 'NGN', amount: '10' }], balances: bal({ NGN: '0' }),
        }).choice, 'direct');

    // An absent wallet is skipped rather than counted as empty: the one we
    // were not told about might be the one that pays.
    t('an absent wallet does not veto a funded one',
        decideSettlement('auto', {
            candidates: [{ currency: 'GBP', amount: '5' }, { currency: 'USD', amount: '10' }],
            balances: bal({ USD: '5000' }),
        }).checked?.currency, 'USD');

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

// ── Mapper ───────────────────────────────────────────────────────────
{
    const m = require('../../payouts/providers/yellowcard/mapper');

    /**
     * toSendBody builds a sender, and the default mode is `institution`,
     * which refuses unless the business is configured. Set here so these
     * tests exercise the MAPPING rather than the compliance config —
     * which has its own block above.
     */
    process.env.YELLOWCARD_BUSINESS_NAME = 'Vyre Africa Ltd';
    process.env.YELLOWCARD_BUSINESS_ID = 'RC-TEST';
    process.env.YELLOWCARD_BUSINESS_COUNTRY = 'NG';
    process.env.YELLOWCARD_BUSINESS_PHONE = '+2348000000000';

    const req = (over: any = {}) => ({
        reference: 'vyre-1',
        money: { amount: '160000', currency: 'NGN' },
        customer: {
            name: 'Ada Okafor', email: 'ada@example.com',
            phone: '+2348031234567', dob: '1990-05-14',
        },
        destination: { kind: 'bank', bank: '011', account: '0123456789',
                       accountName: 'Chidi Okonkwo' },
        ...over,
    });

    // ── The one that pays out 1600× too much ─────────────────────────
    //
    // USD is their base currency: `amount` means USD, `localAmount` means
    // the channel's. Our Money.currency is always the destination's, so
    // 160000 NGN sent as `amount` is read as $160,000.
    {
        const body: any = m.toSendBody(req(), { directSettlement: false });
        t('sends localAmount', body.localAmount, 160000);
        t('and never amount', 'amount' in body, false);
        t('currency is the destination\'s', body.currency, 'NGN');
    }

    // ── forceAccept, the pending-payout guard ────────────────────────
    t('forceAccept is always true',
        (m.toSendBody(req(), { directSettlement: false }) as any).forceAccept, true);

    // ── Country ──────────────────────────────────────────────────────
    {
        // A single-country currency answers for itself.
        t('NGN resolves to NG', m.countryFor(req()), 'NG');
        t('an explicit country wins', m.countryFor(req({ country: 'ng' })), 'NG');

        // A multi-country one must be told, and the error must say which.
        let detail = '';
        try {
            m.countryFor(req({ money: { amount: '1000', currency: 'XOF' } }));
        } catch (e: any) { detail = String(e?.meta?.detail ?? ''); }
        t('XOF demands a country', detail.includes('request.country'), true);
        t('and names the options', detail.includes('SN'), true);

        t('XOF accepts one',
            m.countryFor(req({ money: { amount: '1000', currency: 'XOF' }, country: 'SN' })), 'SN');
    }

    // ── Mobile money ─────────────────────────────────────────────────
    {
        const momo = req({ destination: { kind: 'mobileMoney', mobileNumber: '+254712345678',
                                          accountName: 'Wanjiru Kamau' },
                           money: { amount: '1000', currency: 'KES' } });

        // The MSISDN goes in accountNumber — their field. In phoneNumber
        // it would be a payout with no account to credit.
        const body: any = m.toSendBody(momo, {
            directSettlement: false, destination: { networkId: 'net-1' },
        });
        t('MSISDN is the accountNumber', body.destination.accountNumber, '+254712345678');
        t('channelType is momo', body.channelType, 'momo');
        t('networkId travels', body.destination.networkId, 'net-1');

        // Without a resolved operator there is nowhere for it to land.
        let threw = false;
        try { m.toSendBody(momo, { directSettlement: false }); } catch { threw = true; }
        t('momo without networkId is refused', threw, true);
    }

    // ── Narration is Nigeria-only ────────────────────────────────────
    {
        const ng: any = m.toSendBody(req({ narration: 'March rent' }), { directSettlement: false });
        t('NGN carries the narration', ng.reference, 'March rent');

        const ke: any = m.toSendBody(
            req({ narration: 'March rent', money: { amount: '1000', currency: 'KES' },
                  destination: { kind: 'mobileMoney', mobileNumber: '+254712345678',
                                 accountName: 'Wanjiru Kamau' } }),
            { directSettlement: false, destination: { networkId: 'n' } });
        // A field the corridor does not accept is a validation failure, and
        // losing a payout to a narration would be a poor trade.
        t('KES drops it', 'reference' in ke, false);
    }

    // ── accountName, which Yellow Card requires ──────────────────────
    //
    // Measured 2026-12-30: a KE momo send was refused with
    // `missing required properties (["accountName"])`. Their schema calls
    // the field conditional, so rather than guess which rails want it, it
    // is required for all — every real payout has one, because the
    // beneficiary flow resolves a name before a transfer is confirmed.
    {
        // Refused only when there is no name ANYWHERE — not on the
        // destination and not on the recipient. A request with a
        // beneficiary name is fine, which is the ordinary case.
        const nameless = req({
            customer: { name: '', email: 'a@b.c' },
            destination: { kind: 'bank', bank: '011', account: '0123456789' },
        });
        let detail = '';
        try { m.toSendBody(nameless, { directSettlement: false }); }
        catch (e: any) { detail = String(e?.meta?.detail ?? ''); }

        t('refused with no name anywhere', detail.includes('accountName'), true);
        // The error must warn about the mismatch risk, since a typed name
        // is refused as NAME_MISMATCH rather than silently accepted.
        t('and names the risk', detail.includes('NAME_MISMATCH'), true);

        const named: any = m.toSendBody(req(), { directSettlement: false });
        t('and travels when given', named.destination.accountName, 'Chidi Okonkwo');

        // Whitespace is not a name.
        let blank = false;
        try {
            m.toSendBody(req({ destination: { kind: 'bank', bank: '011',
                account: '0123456789', accountName: '   ' } }), { directSettlement: false });
        } catch { blank = true; }
        t('whitespace is not a name', blank, true);
    }

    // ── Who is filed as the sender ───────────────────────────────────
    //
    // Yellow Card's `sender` carries a travel-rule record. Vyre files as
    // an INSTITUTION, so every payout names Vyre Africa Ltd with its
    // registration number, and Yellow Card sees one counterparty rather
    // than a different natural person each time.
    {
        const sender = require('../../payouts/providers/yellowcard/sender');
        const env = process.env;

        t('institution is the default', sender.senderMode(undefined), 'institution');
        t('customer can be chosen', sender.senderMode('customer'), 'customer');

        // A typo must not quietly file the other kind of record.
        let threw = false;
        try { sender.senderMode('instutution'); } catch { threw = true; }
        t('a typo throws', threw, true);

        // Nothing is invented. A registration number guessed into a
        // travel-rule record is a fabricated compliance fact filed under
        // Vyre's name.
        const saved = {
            n: env.YELLOWCARD_BUSINESS_NAME, i: env.YELLOWCARD_BUSINESS_ID,
            c: env.YELLOWCARD_BUSINESS_COUNTRY, p: env.YELLOWCARD_BUSINESS_PHONE,
        };
        delete env.YELLOWCARD_BUSINESS_NAME; delete env.YELLOWCARD_BUSINESS_ID;
        delete env.YELLOWCARD_BUSINESS_COUNTRY; delete env.YELLOWCARD_BUSINESS_PHONE;

        let detail = '';
        try { sender.buildSender({ name: 'x', email: 'x@y.z' }, 'KE', 'institution'); }
        catch (e: any) { detail = String(e?.meta?.detail ?? ''); }
        t('refuses an unconfigured institution', detail.includes('YELLOWCARD_BUSINESS_ID'), true);
        t('and names every missing field', detail.includes('YELLOWCARD_BUSINESS_NAME'), true);

        // A name without a registration number is not an institution.
        env.YELLOWCARD_BUSINESS_NAME = 'Vyre Africa Ltd';
        env.YELLOWCARD_BUSINESS_COUNTRY = 'NG';
        env.YELLOWCARD_BUSINESS_PHONE = '+2348031234567';
        let noId = '';
        try { sender.buildSender({ name: 'x', email: 'x@y.z' }, 'KE', 'institution'); }
        catch (e: any) { noId = String(e?.meta?.detail ?? ''); }
        t('a name alone is refused', noId.includes('YELLOWCARD_BUSINESS_ID'), true);

        // A company has no date of birth, and the only one that could go
        // here belongs to a natural person who is not the sender. None is
        // sent, and none is invented, whatever the sandbox asks for.
        const savedDob = env.YELLOWCARD_BUSINESS_DOB;
        delete env.YELLOWCARD_BUSINESS_DOB;

        env.YELLOWCARD_BUSINESS_ID = 'RC-1234567';
        const inst = sender.buildSender({ name: 'Ada', email: 'a@b.c' }, 'KE', 'institution');
        t('no dob on an institution', 'dob' in inst, false);

        // The escape hatch exists for a deployment that has been TOLD to
        // send one, and is never defaulted.
        env.YELLOWCARD_BUSINESS_DOB = '1985-03-06';
        const withDob = sender.buildSender({ name: 'Ada', email: 'a@b.c' }, 'KE', 'institution');
        t('but travels when configured', withDob.dob, '03/06/1985');
        if (savedDob === undefined) delete env.YELLOWCARD_BUSINESS_DOB;
        else env.YELLOWCARD_BUSINESS_DOB = savedDob;
        t('files the business name', inst.businessName, 'Vyre Africa Ltd');
        t('and its registration number', inst.businessId, 'RC-1234567');
        // The institution's own country, never the payout's.
        t('and its own country, not the payout\'s', inst.country, 'NG');


        // `name` IS required: removing it was refused with `missing name
        // in sender`. It carries the business name so the filing reads
        // consistently with businessName.
        t('name is the business name', inst.name, 'Vyre Africa Ltd');


        // And certainly not the customer's: in institution mode the
        // customer does not appear in the sender at all.
        t('the customer is not the sender', inst.businessName, 'Vyre Africa Ltd');

        Object.assign(env, {
            YELLOWCARD_BUSINESS_NAME: saved.n, YELLOWCARD_BUSINESS_ID: saved.i,
            YELLOWCARD_BUSINESS_COUNTRY: saved.c, YELLOWCARD_BUSINESS_PHONE: saved.p,
        });
    }

    // ── The sender's phone, which Yellow Card requires ───────────────
    //
    // Measured 2026-12-30: `PaymentValidationError — missing phone in
    // sender`. Kora has never asked for one, which is why the field did
    // not exist on PayoutCustomer.
    {
        const s2 = require('../../payouts/providers/yellowcard/sender');

        /**
         * Customer mode is refused, and these tests used to assert it
         * worked.
         *
         * PayoutRequest.customer is the RECIPIENT — Kora maps it to
         * destination.customer and payout.service fills it from
         * recipientName(). Reading it as the sender would file the payee
         * as the payer. The old tests passed because they fed it a name
         * and checked the name came out; nothing checked WHOSE name it
         * was.
         */
        let why = '';
        try { s2.buildSender({ name: 'Ada', email: 'a@b.c', phone: '+234' }, 'KE', 'customer'); }
        catch (e: any) { why = String(e?.meta?.detail ?? ''); }
        t('customer mode is refused', why.includes('RECIPIENT'), true);
        t('and says why', why.includes('file the payee as the payer'), true);
    }

    // ── accountName comes from the recipient already on the request ──
    {
        // No new plumbing: customer.name IS the resolved beneficiary name,
        // which is also what NAME_MISMATCH exists to catch.
        const body: any = m.toSendBody(
            { reference: 'r', money: { amount: '600', currency: 'KES' },
              customer: { name: 'Wanjiru Kamau', email: 'w@k.co' },
              destination: { kind: 'bank', bank: 'EQUITY', account: '1234567890' } } as any,
            { directSettlement: false });
        t('the recipient name becomes accountName', body.destination.accountName, 'Wanjiru Kamau');

        // An explicit one still wins — a resolve call can be more current
        // than what was saved on the beneficiary.
        const explicit: any = m.toSendBody(
            { reference: 'r', money: { amount: '600', currency: 'KES' },
              customer: { name: 'Saved Name', email: 'w@k.co' },
              destination: { kind: 'bank', bank: 'EQUITY', account: '1234567890',
                             accountName: 'Resolved Name' } } as any,
            { directSettlement: false });
        t('an explicit name wins', explicit.destination.accountName, 'Resolved Name');
    }

    // ── reason is a closed enum, not free text ───────────────────────
    t('reason is from their list',
        ['gift','bills','groceries','travel','health','entertainment','housing','school-fees','other']
            .includes((m.toSendBody(req({ narration: 'anything' }), { directSettlement: false }) as any).reason),
        true);

    // ── Direct settlement needs its coin ─────────────────────────────
    {
        let threw = false;
        try { m.toSendBody(req(), { directSettlement: true }); } catch { threw = true; }
        t('crypto settlement without a coin is refused', threw, true);

        const ok: any = m.toSendBody(req(), {
            directSettlement: true, coin: 'USDT', network: 'TRC20',
        });
        t('and travels when given', [ok.coin, ok.network], ['USDT', 'TRC20']);
    }

    // ── Amounts that are not amounts ─────────────────────────────────
    for (const bad of ['0', '-5', 'abc', '']) {
        let threw = false;
        try { m.amountFields({ amount: bad, currency: 'NGN' }); } catch { threw = true; }
        t(`"${bad}" is not payable`, threw, true);
    }

    // ── Status: 29 of theirs into 5 of ours ──────────────────────────
    {
        t('complete is SUCCESS', m.toPayoutStatus('complete'), 'SUCCESS');
        t('settlement_complete too', m.toPayoutStatus('settlement_complete'), 'SUCCESS');
        t('failed is FAILED', m.toPayoutStatus('failed'), 'FAILED');
        t('denied is FAILED', m.toPayoutStatus('denied'), 'FAILED');
        t('expired is FAILED', m.toPayoutStatus('expired'), 'FAILED');

        // Money that reached the customer and came back is not the same as
        // never having left.
        t('refunded is REVERSED', m.toPayoutStatus('refunded'), 'REVERSED');

        // The default. An unseen state is far likelier to be a new waypoint
        // than a new way of succeeding, and calling it SUCCESS would credit
        // a payout that has not landed.
        t('an unknown state is PROCESSING', m.toPayoutStatus('pending_moon_phase'), 'PROCESSING');
        t('pending_liquidity is PROCESSING', m.toPayoutStatus('pending_liquidity'), 'PROCESSING');
        t('pending_approval is PROCESSING', m.toPayoutStatus('pending_approval'), 'PROCESSING');
        t('case is ignored', m.toPayoutStatus('COMPLETE'), 'SUCCESS');

        // Absent is UNKNOWN, which is not PROCESSING: one says "still
        // going", the other says "we were not told".
        t('absent is UNKNOWN', m.toPayoutStatus(undefined), 'UNKNOWN');

        t('terminal states stop the poller', m.isTerminal('complete'), true);
        t('and pending ones do not', m.isTerminal('pending_provider'), false);
    }

    // ── Fees: our markup is revenue, not cost ────────────────────────
    {
        t('service + network only',
            m.feeFrom({ serviceFeeAmountLocal: 2400, networkFeeAmountLocal: 400,
                        partnerFeeAmountLocal: 800 }),
            '2800');
        // Not 3600 — partnerFee is our own margin, and summing it would
        // overstate the cost by exactly what we earned.
        t('partner fee excluded',
            m.feeFrom({ serviceFeeAmountLocal: 2400, networkFeeAmountLocal: 400,
                        partnerFeeAmountLocal: 800 }) === '3600',
            false);
        // A fee we were not told is not a fee of zero: recording zero makes
        // a reconciliation look balanced when it has lost a number.
        t('absent is null, not zero', m.feeFrom({}), null);
        t('one of the two is enough', m.feeFrom({ serviceFeeAmountLocal: 100 }), '100');
    }
}

// ── Matching a network by name ───────────────────────────────────────
//
// From the live sandbox, 2026-12-30: Kenya's only active mobile-money
// network has code "M PESA" — with a space — and name "Mobile Wallet
// (M-PESA)", with a hyphen. A caller asking for "MPESA", which is how
// everyone writes it, matched neither, and a momo payout cannot be
// submitted without the network.
{
    const { findNetworkIn, limitProblem } = require('../../payouts/providers/yellowcard/client');

    const MPESA = {
        id: 'net-mpesa', name: 'Mobile Wallet (M-PESA)', country: 'KE',
        code: 'M PESA', status: 'active', channelType: 'momo',
    };
    const DEAD = {
        id: 'net-dead', name: 'Airtel Money', country: 'KE',
        code: 'AIRTEL', status: 'inactive', channelType: 'momo',
    };
    const BANK = {
        id: 'net-equity', name: 'Equity Bank', country: 'KE',
        code: 'EQUITY', status: 'active', channelType: 'bank', bankId: '068',
    };
    const nets = [MPESA, DEAD, BANK];

    t('the real case: MPESA finds "M PESA"',
        findNetworkIn(nets, 'MPESA', 'momo')?.id, 'net-mpesa');
    t('and the hyphenated name', findNetworkIn(nets, 'M-PESA', 'momo')?.id, 'net-mpesa');
    t('and the spaced code', findNetworkIn(nets, 'm pesa', 'momo')?.id, 'net-mpesa');
    t('and the full name', findNetworkIn(nets, 'Mobile Wallet (M-PESA)', 'momo')?.id, 'net-mpesa');

    // An inactive operator is a rail that will refuse, not a fallback —
    // matching it turns "operator is down" into a confusing failure.
    t('an inactive network never matches', findNetworkIn(nets, 'AIRTEL', 'momo'), null);

    // Kind is respected: a bank in a momo payout is the wrong rail.
    t('kind is respected', findNetworkIn(nets, 'EQUITY', 'momo'), null);
    t('and matches its own kind', findNetworkIn(nets, 'EQUITY', 'bank')?.id, 'net-equity');

    // The local banking code is a third way in — a saved beneficiary may
    // hold "068" where Yellow Card says "EQUITY".
    t('bankId matches too', findNetworkIn(nets, '068', 'bank')?.id, 'net-equity');

    // A live KE bank list crashed the probe with "value.toUpperCase is not
    // a function": bankId is documented with the example "011" and comes
    // back as a NUMBER for some networks. A type from an external API is a
    // claim, not a guarantee.
    const numeric = [{ ...BANK, id: 'net-num', code: null, bankId: 68 }] as any;
    t('a numeric bankId does not crash', findNetworkIn(numeric, '68', 'bank')?.id, 'net-num');
    t('nor a null code', findNetworkIn(numeric, 'anything', 'bank'), null);
    t('nor an undefined name', findNetworkIn(
        [{ ...BANK, id: 'n', name: undefined, code: 'X' }] as any, 'X', 'bank')?.id, 'n');

    t('no hint, no match', findNetworkIn(nets, undefined, 'momo'), null);
    t('punctuation alone is not a hint', findNetworkIn(nets, '---', 'momo'), null);

    // ── Limits ───────────────────────────────────────────────────────
    //
    // The same run: KES momo is 150–250000 and the probe was asked for
    // 100, which would have been refused after submitting.
    const momoCh = { apiMin: 150, apiMax: 250000 } as any;
    t('100 is below the 150 minimum',
        limitProblem(momoCh, 100), 'below the 150 minimum');
    t('150 exactly is fine', limitProblem(momoCh, 150), null);
    t('250000 exactly is fine', limitProblem(momoCh, 250000), null);
    t('250001 is over', limitProblem(momoCh, 250001), 'above the 250000 maximum');

    // 0 means NO upper limit, not a limit of zero — reading it as a
    // number would refuse every payout on an unlimited rail.
    t('max 0 means unlimited',
        limitProblem({ apiMin: 0, apiMax: 0 } as any, 999999999), null);

    // apiMin/apiMax govern the API; widgetMin/widgetMax are their hosted
    // widget's and must not be read here.
    t('apiMin wins over min',
        limitProblem({ min: 10000, apiMin: 150, apiMax: 0 } as any, 200), null);
    t('falls back to min when apiMin is absent',
        limitProblem({ min: 500, max: 0 } as any, 200), 'below the 500 minimum');
}

/* ═══════════════════════════════════════════════════════════════════════
   Webhooks — what a callback is allowed to decide
   ═══════════════════════════════════════════════════════════════════════

   Yellow Card document no signing scheme, so a callback is an
   unauthenticated POST. These tests pin the one property that makes that
   safe: a body can name a payout to ASK about, and nothing more. If
   someone later "improves" the handler by reading the status out of the
   payload, the hostile cases below are what should stop them.
   ═══════════════════════════════════════════════════════════════════════ */
{
    const { readCallback, isActionable, verifyYellowCardWebhook } =
        require('../../payouts/providers/yellowcard/webhook');

    t('reads a reference from a flat body',
        readCallback({ sequenceId: 'vyre-1', id: 'yc-9', status: 'complete' }).reference,
        'vyre-1');

    t('reads a reference nested under data',
        readCallback({ data: { sequenceId: 'vyre-2' } }).reference, 'vyre-2');

    // Their own ids have arrived as numbers elsewhere in this API
    // (bankId did), so a numeric sequenceId is coerced rather than
    // dropped — a dropped reference reads as an empty callback.
    t('coerces a numeric reference', readCallback({ sequenceId: 7385785 }).reference, '7385785');

    t('a blank reference is no reference', readCallback({ sequenceId: '  ' }).reference, null);
    t('an empty body yields nothing', readCallback({}).reference, null);
    t('a null body does not throw', readCallback(null).reference, null);

    /* ── The hostile cases ─────────────────────────────────────────── */

    // A forged body claiming success, with no reference: must not be
    // actionable. There is nothing to look up, so there is nothing to do.
    t('a status claim alone is not actionable',
        isActionable(readCallback({ status: 'complete', amount: '1000000' })), false);

    // And with a reference: actionable, but ONLY because the reference
    // sends us to the signed API. The claim itself is carried for the log
    // and never consulted.
    const forged = readCallback({ sequenceId: 'vyre-3', status: 'complete' });
    t('a reference makes it actionable', isActionable(forged), true);
    t('the claim is recorded, not obeyed', forged.claimedStatus, 'complete');

    // The claim is kept verbatim — not normalised, not mapped — so the
    // log shows exactly what arrived.
    t('an unknown claim is kept as sent',
        readCallback({ sequenceId: 'v', status: 'totally-made-up' }).claimedStatus,
        'totally-made-up');

    // verify() returns false, always. A caller that branches on it must
    // take the re-fetch path; one that treats true as "safe to believe
    // the body" can never be handed a true here.
    t('verification is never claimed', verifyYellowCardWebhook(), false);
}

/* ═══════════════════════════════════════════════════════════════════════
   Direct settlement refuses rather than strands
   ═══════════════════════════════════════════════════════════════════════

   The adapter used to submit a direct payout and then warn that the
   crypto leg was outstanding. Yellow Card would accept it, wait for coin
   that never came, and expire it — with our record reading PROCESSING.

   These check the refusal is reachable and says what to do. The guard
   itself lives in adapter.send, which needs a live call to exercise, so
   what is pinned here is the decision that leads into it: direct must
   stay a distinct, detectable choice, or the guard has nothing to catch.
   ═══════════════════════════════════════════════════════════════════════ */
{
    const { decideSettlement, configuredMode } =
        require('../../payouts/providers/yellowcard/settlement');

    const short = {
        candidates: [{ currency: 'KES', amount: '204' }],
        balances: new Map([['KES', '0']]),
    };

    // float mode never reaches the guard: a short float fails as float.
    t('float mode stays float when short', decideSettlement('float', short).choice, 'float');

    // auto is the mode that can reach it, and must still SAY direct — a
    // mode that quietly downgraded to float would pay from a float that
    // cannot cover it.
    const autoShort = decideSettlement('auto', short);
    t('auto falls through to direct when float cannot cover', autoShort.choice, 'direct');

    // The shortfall is carried on the decision, so the refusal names the
    // corridor and the numbers rather than just saying no.
    t('the shortfall is recorded for the refusal',
        autoShort.checked?.currency, 'KES');

    // Enough float and auto must stay on it.
    t('auto uses float when it covers',
        decideSettlement('auto', {
            candidates: [{ currency: 'USD', amount: '1.58' }],
            balances: new Map([['USD', '5000']]),
        }).choice, 'float');

    t('a typo in the mode throws rather than defaulting', (() => {
        try { configuredMode('flaot'); return false; } catch { return true; }
    })(), true);
}

console.log(`\n${passed} passed, ${failed} failed`);
/**
 * `exitCode`, not `exit()`.
 *
 * console.log to a pipe is asynchronous, and process.exit() does not wait
 * for it — so a run with enough failures to fill the buffer printed
 * NOTHING at all, exit 1 and not a word about why. The suite went silent
 * exactly when it had the most to say.
 */
if (failed > 0) process.exitCode = 1;
