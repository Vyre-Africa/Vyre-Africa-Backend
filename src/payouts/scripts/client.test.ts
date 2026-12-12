import 'dotenv/config';
/* eslint-disable no-console */
// Offline checks on the client's two judgement calls.
import { isFailure } from '../providers/kora/client';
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

const e = new PayoutError('INVALID_REQUEST', 'nope', { httpStatus: 422, detail: 'amount: required' });
t('error carries code',   e.code, 'INVALID_REQUEST');
t('error carries status', e.meta.httpStatus, 422);
t('error is an Error',    e instanceof Error, true);

console.log(`\n${pass} passed, ${fail} failed`);
if (fail) process.exit(1);
