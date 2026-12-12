// src/payouts/scripts/kora-webhook-test.ts
//
// Send a CORRECTLY SIGNED payout webhook to our own endpoint, to prove the
// handler works before a real payout depends on it.
//
// Run:
//   npx ts-node src/payouts/scripts/kora-webhook-test.ts \
//     --url https://api-dev.vyre.africa/api/v1/webhook/kora
//
// ── What this proves, and what it deliberately does not touch ────────
//
// With the default reference it exercises: signature verification, the
// event/data.status agreement check, the KoraWebhookEvent claim, and the
// queue hand-off. `apply()` then finds no matching transfer, logs
// "No payout matches this webhook reference" and returns without touching a
// ledger. Everything upstream of the money, nothing downstream.
//
// That is the test worth running first, because it fails in the four ways
// that are actually likely:
//
//   401/404        the route is not deployed, or sits behind auth it must not
//   REJECTED       the signing key here differs from the server's
//   FAILED         the KoraWebhookEvent migration has not run
//   200 + IGNORED  everything works
//
// ⚠️ IT CAN SETTLE A REAL PAYOUT. Pointed at the reference of a transfer
// that is actually PROCESSING, a success delivery commits the hold — Vyre's
// ledger records a completed payout that Kora never made. So a real
// reference needs --reference AND --i-understand, and the default is a
// reference that cannot match anything.

import crypto from 'crypto';
import config from '../../config/env.config';

/* ── arguments ───────────────────────────────────────────────────────── */

const argv = process.argv.slice(2);
const flag = (name: string): string | undefined => {
    const i = argv.indexOf(`--${name}`);
    return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : undefined;
};
const has = (name: string) => argv.includes(`--${name}`);

const url = flag('url');
const outcome = (flag('outcome') ?? 'success').toLowerCase();
const currency = (flag('currency') ?? 'NGN').toUpperCase();
const amount = flag('amount') ?? '150.99';
const fee = flag('fee') ?? '53.75';
const givenReference = flag('reference');
const dryRun = !has('send');

if (!url) {
    console.error('Give --url, e.g. --url https://api-dev.vyre.africa/api/v1/webhook/kora');
    process.exit(1);
}
if (outcome !== 'success' && outcome !== 'failed') {
    console.error('--outcome must be success or failed');
    process.exit(1);
}

/**
 * A reference that matches nothing, unless one is given explicitly.
 *
 * `apply()` looks the transfer up by our idempotencyKey and then by the
 * provider reference column. This prefix belongs to neither, so the handler
 * runs end to end and stops short of the ledger.
 */
const reference = givenReference ?? `webhook-selftest-${Date.now()}`;

if (givenReference && !has('i-understand')) {
    console.error(
        '\n--reference names a transfer that may be real.\n\n'
        + 'A success delivery against a PROCESSING payout COMMITS ITS HOLD: Vyre records a\n'
        + 'completed payout that Kora never made, and the customer is debited for it.\n\n'
        + 'If that is genuinely what you want, add --i-understand.\n',
    );
    process.exit(1);
}

/* ── the signature, computed the way the verifier computes it ─────────── */

/**
 * KORA_WEBHOOK_SECRET falling back to KORA_SECRET_KEY, matching webhook.ts
 * and cards/providers/kora/events.ts. If those two disagree with the
 * server's environment, this script gets a REJECTED — which is the point of
 * running it.
 */
const secret = (config.kora.KORA_WEBHOOK_SECRET || config.kora.KORA_SECRET_KEY || '').trim();
if (!secret) {
    console.error('KORA_SECRET_KEY is not set in this environment, so nothing can be signed.');
    process.exit(1);
}

// Kora's documented scheme: HMAC-SHA256 over JSON.stringify of the DATA
// object only — not the whole body, and not the raw bytes.
const data = {
    fee: Number(fee),
    amount: Number(amount),
    status: outcome,
    currency,
    reference,
};
const body = { event: `transfer.${outcome}`, data };
const signature = crypto.createHmac('sha256', secret).update(JSON.stringify(data)).digest('hex');

/* ── report, then send ───────────────────────────────────────────────── */

console.log('\n── what will be sent ─────────────────────────────────────');
console.log('url       ', url);
console.log('event     ', body.event);
console.log('reference ', reference, givenReference ? '(GIVEN — may be a real transfer)' : '(self-test, matches nothing)');
console.log('data      ', JSON.stringify(data));
// The signature itself is printed only as a fingerprint. It is derived from
// the secret key, and a full HMAC in a terminal scrollback is one more place
// the key's output lives.
console.log('signature  sha256 …' + signature.slice(-8), `(${signature.length} chars)`);
console.log('secret     from', config.kora.KORA_WEBHOOK_SECRET ? 'KORA_WEBHOOK_SECRET' : 'KORA_SECRET_KEY');

if (dryRun) {
    console.log('\nDRY RUN. Nothing was sent. Add --send to post it.\n');
    process.exit(0);
}

void (async () => {
    const started = Date.now();
    try {
        const res = await fetch(url, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'x-korapay-signature': signature },
            body: JSON.stringify(body),
        });
        const text = await res.text();
        const ms = Date.now() - started;

        console.log(`\n── response ──────────────────────────────────────────────`);
        console.log(`HTTP ${res.status} in ${ms}ms`);
        console.log(text.slice(0, 500));

        console.log('\n── reading it ────────────────────────────────────────────');
        if (res.status === 404) {
            console.log('404 — the route is not there. Is the branch deployed?');
        } else if (res.status === 401 || res.status === 403) {
            console.log('Auth refused the request. This route MUST be unauthenticated:');
            console.log('Kora requires it, and a 401 means they retry for 72 hours while every');
            console.log('payout sits PROCESSING with the customer\'s funds held.');
        } else if (res.status !== 200) {
            console.log(`${res.status} — anything but 200 makes Kora retry for 72 hours.`);
        } else if (/REJECTED/.test(text)) {
            console.log('Verified as NOT from Kora. The signing key here differs from the server\'s —');
            console.log('check KORA_WEBHOOK_SECRET and KORA_SECRET_KEY on both sides.');
        } else if (/FAILED/.test(text)) {
            /**
             * FAILED has FOUR sources, and this used to name only one of
             * them — "the migration has not run" — which is a guess
             * presented as a diagnosis. A live run returned FAILED from the
             * fourth and the stated cause was wrong, so the next several
             * hours went into Prisma, which was never involved.
             *
             * Each one logs a distinct line. Print them all and let the log
             * say which.
             */
            console.log('Signature passed. Something after it failed — FAILED has four sources,');
            console.log('each with its own log line. Grep the server log for these, in order:');
            console.log('');
            console.log('  [KORA WEBHOOK — HANDLER THREW]        the handler threw: cause is on that line');
            console.log('  Cannot verify Kora webhooks           no signing key in the SERVER process');
            console.log('  Could not record a Kora webhook       Prisma refused the insert (code is on the line)');
            console.log('  [KORA WEBHOOK — MANUAL REPLAY NEEDED] recorded, but the queue add failed');
            console.log('');
            console.log('  tail -40 logs/error.log');
            console.log('  grep -nE "KORA WEBHOOK|Cannot verify Kora|Could not record a Kora" \\');
            console.log('    ~/.pm2/logs/vyre-backend-out.log | tail');
            console.log('');
            console.log('NOTE: config/logger prints message and stack only, so anything logged as a');
            console.log('second argument is dropped. If a line appears with no reason on it, that is');
            console.log('the logger, not the absence of a cause.');
        } else if (/IGNORED/.test(text)) {
            console.log('✓ Signature verified, delivery claimed, no transfer matched — which is');
            console.log('  exactly right for a self-test reference. The handler works.');
        } else if (/QUEUED/.test(text)) {
            console.log('✓ Verified and queued. With a real reference this is the settlement path;');
            console.log('  check the worker log for Kora_Payout_Settle.');
        } else if (/DUPLICATE/.test(text)) {
            console.log('Already handled — this exact event id was seen before. Run again; the');
            console.log('default reference carries a timestamp so each run is a new delivery.');
        }
        console.log();
    } catch (error) {
        console.log(`\nThe request itself failed: ${(error as Error).message}`);
        console.log('DNS, TLS or the host being unreachable — nothing to do with the handler.\n');
    }
})();
