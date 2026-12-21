import 'dotenv/config';
/* eslint-disable no-console */
// Offline checks on the client's two judgement calls.
import { classify, isFailure } from '../providers/kora/client';
import { isRetryable, PayoutError } from '../core/errors';

declare const console: { log(...a: unknown[]): void };
declare const process: { exit(c?: number): never };

let pass = 0, fail = 0;
const t = (name: string, got: unknown, want: unknown) => {
    const ok = JSON.stringify(got) === JSON.stringify(want);
    ok ? pass++ : fail++;
    console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${ok ? '' : `  got=${got} want=${want}`}`);
};

// The envelope that lies.
t('boolean false is failure',   isFailure(false), true);
t('boolean true is success',    isFailure(true), false);
t('"false" is failure',         isFailure('false'), true);
t('"failed" is failure',        isFailure('failed'), true);
t('"error" is failure',         isFailure('error'), true);
t('"FALSE" is failure',         isFailure('FALSE'), true);
t('" false " is failure',       isFailure(' false '), true);
t('"success" is success',       isFailure('success'), false);
t('"true" is success',          isFailure('true'), false);
t('absent is success',          isFailure(undefined), false);
t('null is success',            isFailure(null), false);

// What may be retried with the SAME reference.
t('PROVIDER_UNAVAILABLE retry', isRetryable('PROVIDER_UNAVAILABLE'), true);
t('PROVIDER_RATE_LIMIT retry',  isRetryable('PROVIDER_RATE_LIMIT'), true);
t('DUPLICATE_REFERENCE NEVER',  isRetryable('DUPLICATE_REFERENCE'), false);
t('INVALID_REQUEST no retry',   isRetryable('INVALID_REQUEST'), false);
t('NOT_ENTITLED no retry',      isRetryable('PROVIDER_NOT_ENTITLED'), false);
t('CREDENTIALS no retry',       isRetryable('PROVIDER_CREDENTIALS'), false);
t('INSUFFICIENT_FLOAT no retry',isRetryable('INSUFFICIENT_FLOAT'), false);
t('UNAUTHORIZED no retry',      isRetryable('PROVIDER_UNAUTHORIZED'), false);

// httpStatus is OUR status, and forcing one is legitimate for a code that is
// not in the PROVIDER_* family.
const e = new PayoutError('INVALID_REQUEST', 'nope', { httpStatus: 422, detail: 'amount: required' });
t('error carries code',   e.code, 'INVALID_REQUEST');
t('error carries our status', e.meta.httpStatus, 422);
t('error is an Error',    e instanceof Error, true);

/**
 * providerStatus is the provider's status and must stay separate from ours.
 *
 * The Kora client used to put Kora's status in httpStatus, and the controller
 * honours httpStatus over the STATUS[] table — so a Kora 401 was answered to
 * the app as HTTP 401, which the mobile client reads as a dead session. The
 * user was told to sign in again because our egress IP was not whitelisted.
 * These two fields staying distinct is what prevents that.
 */
const p = new PayoutError('PROVIDER_UNAUTHORIZED', 'temporarily unavailable', {
    providerStatus: 401,
    detail: 'IP not whitelisted, or account not entitled',
});
t('provider status recorded',      p.meta.providerStatus, 401);
t('provider status is NOT ours',   p.meta.httpStatus, undefined);
t('provider code not retryable',   isRetryable('PROVIDER_UNAUTHORIZED'), false);

// ── 409 is two different refusals (measured 17 Dec) ──────────────────
// "You are not authorized for payout in KES" arrived as 409 and landed as
// DUPLICATE_REFERENCE, which tells an operator money may already have gone.
t('409 entitlement is not a collision',
  classify(409, 'You are not authorized for payout in KES', undefined), 'PROVIDER_NOT_ENTITLED');
t('409 collision still reads as one',
  classify(409, 'Transaction already carried out', undefined), 'DUPLICATE_REFERENCE');
t('409 entitlement never retried',
  isRetryable('PROVIDER_NOT_ENTITLED'), false);

console.log(`\n${pass} passed, ${fail} failed`);
if (fail) process.exit(1);
