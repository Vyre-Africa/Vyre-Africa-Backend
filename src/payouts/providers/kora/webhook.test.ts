// src/payouts/providers/kora/webhook.test.ts
//
// Run: npx ts-node src/payouts/providers/kora/webhook.test.ts
//
// What is actually being tested here, in order of how much it matters:
//
//   1. That the unsigned-`event` attack is REFUSED. Kora signs the `data`
//      object only, so a captured `transfer.failed` can be resent as
//      `transfer.success` with a signature that still verifies. If that
//      passed, anyone who had ever seen one webhook could make Vyre commit
//      a hold on a payout that failed.
//   2. That the signature is computed the way Kora computes it, verified
//      against an independently built HMAC rather than against this code's
//      own output.
//   3. That a malformed header is a quiet rejection, not a 500 — because a
//      500 is a non-200 and Kora retries those for 72 hours.
//   4. That the derived event id separates a reversal from the success it
//      follows.

declare const process: { exit(code: number): never; env: Record<string, string | undefined> };

import crypto from 'crypto';
import config from '../../../config/env.config';
import {
    KORA_SIGNATURE_HEADER,
    koraEventId,
    isPayoutEvent,
    parseKoraPayoutEvent,
    verifyKoraWebhook,
} from './webhook';

let passed = 0;
let failed = 0;

function check(name: string, fn: () => void): void {
    try {
        fn();
        passed++;
        console.log(`  ok   ${name}`);
    } catch (error) {
        failed++;
        console.log(`  FAIL ${name}`);
        console.log(`       ${(error as Error).message}`);
    }
}

function ok(cond: boolean, msg: string): void {
    if (!cond) throw new Error(msg);
}

function throws(fn: () => unknown, match: RegExp, msg: string): void {
    try {
        fn();
    } catch (error) {
        ok(match.test((error as Error).message), `${msg} — wrong message: ${(error as Error).message}`);
        return;
    }
    throw new Error(`${msg} — it did not throw`);
}

/**
 * The signing key for this run.
 *
 * ── Why this is set here and not assumed ─────────────────────────────
 *
 * It used to be the literal 'sk_test_harness_key', which only existed in my
 * own test harness. Run in the real repo with KORA_SECRET_KEY unset, the
 * module read '' and threw, and ten of these tests failed — a suite that
 * passed everywhere except the place that matters.
 *
 * So the key is injected into the config object the module actually reads,
 * and the module reads it per call rather than at import, which is what
 * makes that possible. A real KORA_SECRET_KEY in the environment is used as
 * it is, so this never overwrites a developer's working setup.
 */
const SECRET =
    (config.kora.KORA_WEBHOOK_SECRET || config.kora.KORA_SECRET_KEY || '').trim()
    || 'sk_test_harness_key';
config.kora.KORA_SECRET_KEY = SECRET;
config.kora.KORA_WEBHOOK_SECRET = SECRET;

/**
 * Kora's own algorithm, written out independently from the implementation.
 *
 * Deliberately NOT by calling anything in webhook.ts: a test that signs with
 * the same function it verifies with passes even if both are wrong together.
 * This is transcribed from Kora's documented sample:
 *     createHmac('sha256', secretKey).update(JSON.stringify(req.body.data))
 */
function sign(data: unknown): string {
    return crypto.createHmac('sha256', SECRET).update(JSON.stringify(data)).digest('hex');
}

const successData = {
    fee: 15,
    amount: 150.99,
    status: 'success',
    currency: 'NGN',
    reference: 'vyre-payout-01JTEST',
};

const failedData = { ...successData, status: 'failed' };

console.log('\nKora webhook\n');

/* ── Verification ───────────────────────────────────────────────────── */

check('a correctly signed body verifies', () => {
    const body = { event: 'transfer.success', data: successData };
    ok(verifyKoraWebhook(body, sign(successData)), 'a valid signature should verify');
});

check('the signature covers data only, NOT the whole body', () => {
    // Proving the scheme rather than assuming it: signing the entire body
    // must FAIL, which is what makes the attack below possible at all.
    const body = { event: 'transfer.success', data: successData };
    const wholeBody = crypto.createHmac('sha256', SECRET).update(JSON.stringify(body)).digest('hex');
    ok(!verifyKoraWebhook(body, wholeBody), 'a whole-body signature must not verify');
});

check('a tampered data object fails verification', () => {
    const body = { event: 'transfer.success', data: { ...successData, amount: 999999 } };
    ok(!verifyKoraWebhook(body, sign(successData)), 'changing data must invalidate the signature');
});

check('a missing signature header is false, not a throw', () => {
    ok(!verifyKoraWebhook({ event: 'transfer.success', data: successData }, undefined), 'no header, no pass');
});

check('a missing data object is false, not a throw', () => {
    ok(!verifyKoraWebhook({ event: 'transfer.success' }, sign(successData)), 'no data, no pass');
});

check('a short or truncated signature is rejected without throwing', () => {
    // timingSafeEqual THROWS on a length mismatch. Unguarded, a truncated
    // header would crash the handler into a 500 — which Kora reads as a
    // failed delivery and retries for 72 hours.
    for (const bad of ['', 'abc', sign(successData).slice(0, 40), `${sign(successData)}extra`]) {
        const body = { event: 'transfer.success', data: successData };
        ok(verifyKoraWebhook(body, bad) === false, `"${bad.slice(0, 12)}…" should be a quiet false`);
    }
});

check('whitespace around the header is tolerated', () => {
    const body = { event: 'transfer.success', data: successData };
    ok(verifyKoraWebhook(body, `  ${sign(successData)}  `), 'a padded header should still verify');
});

check('the header name is the one Kora documents', () => {
    ok(KORA_SIGNATURE_HEADER === 'x-korapay-signature', `got ${KORA_SIGNATURE_HEADER}`);
});

/* ── The attack ─────────────────────────────────────────────────────── */

check('THE ATTACK: a failed payout resent as a success is refused', () => {
    /**
     * The whole reason parseKoraPayoutEvent exists in the shape it does.
     *
     * An attacker captures a real `transfer.failed` delivery. Its signature
     * covers `data` only, so they change `event` to `transfer.success` and
     * leave `data` — and its signature — untouched.
     *
     * The signature MUST still verify: that is the flaw in the scheme, and
     * pretending otherwise would be testing a fantasy. What must not happen
     * is the payout settling as a success.
     */
    const forged = { event: 'transfer.success', data: failedData };

    ok(
        verifyKoraWebhook(forged, sign(failedData)),
        'the forgery verifies — this is the flaw, and the next assertion is the defence',
    );

    throws(
        () => parseKoraPayoutEvent(forged),
        /contradicted itself|disagrees/i,
        'a forged event with signed failure data must be refused',
    );
});

check('the mirror attack — success data relabelled as failed — is also refused', () => {
    // The same hole in the other direction. Less profitable for an attacker
    // and equally wrong: it would refund a customer whose recipient was paid.
    const forged = { event: 'transfer.failed', data: successData };
    ok(verifyKoraWebhook(forged, sign(successData)), 'still verifies, same flaw');
    throws(() => parseKoraPayoutEvent(forged), /contradicted itself|disagrees/i, 'must be refused');
});

check('the outcome comes from data.status, not from event', () => {
    const s = parseKoraPayoutEvent({ event: 'transfer.success', data: successData });
    ok(s?.outcome === 'SUCCESS', 'success data should read SUCCESS');
    const f = parseKoraPayoutEvent({ event: 'transfer.failed', data: failedData });
    ok(f?.outcome === 'FAILED', 'failed data should read FAILED');
});

/* ── Parsing ────────────────────────────────────────────────────────── */

check('an unknown data.status is refused rather than mapped', () => {
    // Their table says success or failed and nothing else. Mapping a third
    // value onto failure would release funds on a status nobody understands.
    throws(
        () => parseKoraPayoutEvent({ event: 'transfer.success', data: { ...successData, status: 'pending' } }),
        /unknown status/i,
        'a third status value must be refused',
    );
});

check('a payout event with no reference is refused', () => {
    throws(
        () => parseKoraPayoutEvent({ event: 'transfer.success', data: { ...successData, reference: '   ' } }),
        /no reference/i,
        'a blank reference leaves nothing to match on',
    );
});

check('charge and refund events are not payout events', () => {
    ok(!isPayoutEvent('charge.success'), 'charge.success is a pay-in');
    ok(!isPayoutEvent('refund.success'), 'refund.success is a refund');
    ok(!isPayoutEvent(undefined), 'undefined is not an event');
    ok(isPayoutEvent('transfer.success'), 'transfer.success is a payout');
    ok(isPayoutEvent('transfer.failed'), 'transfer.failed is a payout');

    ok(parseKoraPayoutEvent({ event: 'charge.success', data: successData }) === null, 'charge returns null');
});

check('a fee of exactly zero survives as "0", not null', () => {
    // Confirmed real elsewhere in this codebase: a book transfer measured at
    // exactly 0. A truthy check would turn it into null and the rail would be
    // recorded as never having been priced.
    const e = parseKoraPayoutEvent({ event: 'transfer.success', data: { ...successData, fee: 0 } });
    ok(e?.fee === '0', `expected "0", got ${JSON.stringify(e?.fee)}`);
});

check('an absent fee is null rather than "undefined" or NaN', () => {
    const { fee, ...noFee } = successData;
    void fee;
    const e = parseKoraPayoutEvent({ event: 'transfer.success', data: noFee });
    ok(e?.fee === null, `expected null, got ${JSON.stringify(e?.fee)}`);
});

check('amounts keep their decimals as strings', () => {
    const e = parseKoraPayoutEvent({ event: 'transfer.success', data: successData });
    ok(e?.amount === '150.99', `expected "150.99", got ${JSON.stringify(e?.amount)}`);
    ok(e?.fee === '15', `expected "15", got ${JSON.stringify(e?.fee)}`);
});

check('webhook amounts are MAJOR units, unlike Nuvion', () => {
    // Worth pinning as an expectation rather than a hope. Kora's sample shows
    // 150.99 NGN; Nuvion sent minor units everywhere and every amount had to
    // be divided by 100. Reading a Kora figure the Nuvion way would record a
    // fee of ₦0.15 against a real ₦15.
    const e = parseKoraPayoutEvent({ event: 'transfer.success', data: successData });
    ok(e?.amount === '150.99', 'the amount is taken as given, not divided');
});

check('currency is upper-cased and batch_reference is carried', () => {
    const e = parseKoraPayoutEvent({
        event: 'transfer.success',
        data: { ...successData, currency: 'ngn', batch_reference: 'batch-20230105' },
    });
    ok(e?.currency === 'NGN', `expected NGN, got ${e?.currency}`);
    ok(e?.batchReference === 'batch-20230105', 'a batch reference should be kept');
});

/* ── Re-serialization, the fragility Kora's own docs flag ───────────── */

check('JSON numbers round-trip exactly in Node', () => {
    /**
     * The scheme signs re-serialized JSON, not the bytes received. So
     * verification depends on `JSON.stringify(JSON.parse(x))` reproducing
     * what Kora signed.
     *
     * This is a known fragility on their side, not a theoretical one: their
     * PHP sample sets `serialize_precision = -1` specifically to "ensure
     * that the precision for the amount field is maintained". Node is safe
     * because V8 emits the shortest round-tripping form — but it is worth a
     * test, because the failure mode is every webhook silently rejected.
     */
    for (const n of [150.99, 0.1, 1e21, 53.75, 1482.3981, 0, -0.0]) {
        const wire = JSON.stringify({ amount: n });
        ok(
            JSON.stringify(JSON.parse(wire)) === wire,
            `${n} did not round-trip: ${wire} -> ${JSON.stringify(JSON.parse(wire))}`,
        );
    }
});

check('a real payload survives a parse and re-sign', () => {
    // End to end over the actual path a delivery takes: Kora signs, express
    // parses, this verifies.
    const data = { fee: 15, amount: 150.99, status: 'success', currency: 'NGN', reference: 'Z78EYMAUBQ5' };
    const signature = sign(data);
    const reparsed = JSON.parse(JSON.stringify({ event: 'transfer.success', data }));
    ok(verifyKoraWebhook(reparsed, signature), 'a parsed body must verify against the original signature');
});

/* ── The derived event id ───────────────────────────────────────────── */

check('the event id separates a reversal from the success before it', () => {
    // One transfer can legitimately succeed and later fail. Keyed on the
    // reference alone, the second delivery would be dropped as a duplicate
    // and the customer would see the payout succeed and never see it return.
    const a = koraEventId('SUCCESS', 'vyre-payout-X');
    const b = koraEventId('FAILED', 'vyre-payout-X');
    ok(a !== b, 'success and failure on one reference must be different ids');
});

check('the event id is stable across retries', () => {
    // The point of the whole dedupe table. An id that changed between
    // deliveries — a clock, say — would let a retry commit a hold twice.
    ok(
        koraEventId('SUCCESS', 'vyre-payout-Y') === koraEventId('SUCCESS', 'vyre-payout-Y'),
        'the same delivery must produce the same id',
    );
});

check('the event id contains no timestamp', () => {
    // Asserted structurally, because this exact bug has shipped here before
    // (the Didit handler) and the schema warns about it twice.
    const id = koraEventId('SUCCESS', 'vyre-payout-Z');
    ok(id === 'transfer.success:vyre-payout-Z', `unexpected shape: ${id}`);
    ok(!/\d{10,}/.test(id), 'the id must not contain anything clock-like');
});

console.log(`\n${passed} passed, ${failed} failed\n`);
if (failed > 0) process.exit(1);
