import 'dotenv/config';
/* eslint-disable no-console */
/**
 * Offline checks on classification, retryability and redaction.
 * No API key, no network, no SDK.
 */
import {
    classify,
    CUSTOMER_MESSAGE,
    detailOf,
    isRetryable,
    mayHaveExecuted,
    redact,
    safeMeta,
    SmartWalletError,
    wrap,
    type SmartWalletErrorCode,
} from '../core/errors';

declare const console: { log(...a: unknown[]): void };
declare const process: { exit(c?: number): never };

let pass = 0, fail = 0;
const t = (name: string, got: unknown, want: unknown) => {
    const ok = JSON.stringify(got) === JSON.stringify(want);
    ok ? pass++ : fail++;
    console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${ok ? '' : `  got=${JSON.stringify(got)} want=${JSON.stringify(want)}`}`);
};

/** The shape the SDK throws: an Error with status/body/headers hung off it. */
const apiError = (status: number, message: string, body?: unknown) =>
    Object.assign(new Error(message), { name: 'WalletsApiError', status, body });

// ── statuses ─────────────────────────────────────────────────────────
t('401 is unauthorized', classify(apiError(401, 'Wallets API request failed with status 401')), 'PROVIDER_UNAUTHORIZED');
t('403 is unauthorized too', classify(apiError(403, 'forbidden')), 'PROVIDER_UNAUTHORIZED');
t('404 is no wallet', classify(apiError(404, 'Client not found')), 'NO_WALLET');
t('429 is rate limit', classify(apiError(429, 'too many')), 'PROVIDER_RATE_LIMIT');
t('500 is unavailable', classify(apiError(500, 'boom')), 'PROVIDER_UNAVAILABLE');
t('503 is unavailable', classify(apiError(503, 'nope')), 'PROVIDER_UNAVAILABLE');
t('418 is invalid', classify(apiError(418, 'teapot')), 'INVALID_REQUEST');

// ── 422, which means four different things ───────────────────────────
// The SDK's own error page lists these as distinct causes behind one code,
// distinguished only in prose.
t('422 insufficient funds', classify(apiError(422, 'Insufficient funds for transfer plus gas')), 'INSUFFICIENT_FUNDS');
t('422 missing share is ours', classify(apiError(422, 'Missing signing share')), 'INVALID_REQUEST');
t('422 unsupported chain', classify(apiError(422, 'Unsupported chain')), 'CHAIN_UNSUPPORTED');
t('422 feature disabled', classify(apiError(422, 'Wallet feature disabled for this environment')), 'PROVIDER_NOT_ENTITLED');
t('422 bare is invalid', classify(apiError(422, 'validation failed')), 'INVALID_REQUEST');

// Ordering matters: a sponsorship failure mentions funds, and would be
// read as the user's problem if the looser rule won.
t('sponsorship beats funds', classify(apiError(422, 'Gas sponsor has insufficient funds')), 'SPONSORSHIP_EXHAUSTED');
t('allowance is sponsorship', classify(apiError(422, 'gas allowance exceeded for period')), 'SPONSORSHIP_EXHAUSTED');

// ── detail read out of the body, not just the message ────────────────
t('detail from body.message', classify(apiError(422, 'request failed', { message: 'Insufficient funds' })), 'INSUFFICIENT_FUNDS');
t('detail from nested data', classify(apiError(422, 'failed', { data: { detail: 'Unsupported chain' } })), 'CHAIN_UNSUPPORTED');
t('detailOf string body', detailOf('plain text'), 'plain text');
t('detailOf object', detailOf({ detail: 'x' }), 'x');
t('detailOf empty', detailOf(null), '');
t('detailOf unknown shape', detailOf({ weird: 1 }), '');

// ── the pre-flight throws ────────────────────────────────────────────
// These never reach the network, so nothing executed.
t('end of life chain', classify(Object.assign(new Error('Lisk is EOL'), { name: 'WalletChainEndOfLifeError', chain: 'eip155:1135' })), 'CHAIN_UNSUPPORTED');
t('missing api key', classify(new Error('apiKey is required for custodian / sdk.api operations')), 'INVALID_REQUEST');
t('missing client token', classify(new Error('Client token is required')), 'INVALID_REQUEST');
t('missing path param', classify(new Error('Missing path parameter "clientId" for /v1/clients/{clientId}')), 'INVALID_REQUEST');

// ── the TypeError that is not a bug ──────────────────────────────────
// The SDK throws a plain TypeError when fetch itself fails. Reading it as
// a programming error would hide every network outage.
t('bare TypeError is a network failure', classify(new TypeError('fetch failed')), 'PROVIDER_UNAVAILABLE');
// But a TypeError carrying a status came from the API layer, not fetch.
t('TypeError with a status is not', classify(Object.assign(new TypeError('x'), { status: 404 })), 'NO_WALLET');

// ── defaults ─────────────────────────────────────────────────────────
t('unknown throws are unavailable', classify(new Error('???')), 'PROVIDER_UNAVAILABLE');
t('a string throw', classify('something'), 'PROVIDER_UNAVAILABLE');
t('null', classify(null), 'PROVIDER_UNAVAILABLE');
t('undefined', classify(undefined), 'PROVIDER_UNAVAILABLE');
t('our own error passes through', classify(new SmartWalletError('SHARE_MISSING', 'x')), 'SHARE_MISSING');

// ── retryability ─────────────────────────────────────────────────────
// "Retryable" means: with the SAME reference. Never a fresh one.
t('unavailable retryable', isRetryable('PROVIDER_UNAVAILABLE'), true);
t('rate limit retryable', isRetryable('PROVIDER_RATE_LIMIT'), true);
t('duplicate NOT retryable', isRetryable('DUPLICATE_REFERENCE'), false);
t('insufficient funds not retryable', isRetryable('INSUFFICIENT_FUNDS'), false);
t('unauthorized not retryable', isRetryable('PROVIDER_UNAUTHORIZED'), false);
t('not entitled not retryable', isRetryable('PROVIDER_NOT_ENTITLED'), false);
t('share missing not retryable', isRetryable('SHARE_MISSING'), false);
t('backup missing not retryable', isRetryable('BACKUP_MISSING'), false);
t('sponsorship not retryable', isRetryable('SPONSORSHIP_EXHAUSTED'), false);

// ── may have executed ────────────────────────────────────────────────
// Different question from retryability, and the one that decides whether
// a human must reconcile against the chain.
t('unavailable may have executed', mayHaveExecuted('PROVIDER_UNAVAILABLE'), true);
t('duplicate may have executed', mayHaveExecuted('DUPLICATE_REFERENCE'), true);
t('invalid request did not', mayHaveExecuted('INVALID_REQUEST'), false);
t('insufficient funds did not', mayHaveExecuted('INSUFFICIENT_FUNDS'), false);
t('chain unsupported did not', mayHaveExecuted('CHAIN_UNSUPPORTED'), false);

// ── redaction ────────────────────────────────────────────────────────
// The RPC URL carries the API key in its PATH, and the SDK hands that URL
// to Tatum's signing service — so an echoed request body contains a key.
t('gateway url loses its key',
  redact('failed calling https://base-mainnet.gateway.tatum.io/t-abc123secret/'),
  'failed calling https://base-mainnet.gateway.tatum.io/«key»/');
t('any gateway host',
  redact('https://solana-mainnet.gateway.tatum.io/KEY'),
  'https://solana-mainnet.gateway.tatum.io/«key»');
t('query param keys',
  redact('GET /x?apiKey=abc123&y=1'), 'GET /x?apiKey=«redacted»&y=1');
t('token param',
  redact('?token=eyJhbGciOi&z'), '?token=«redacted»&z');
t('long opaque strings become a length',
  redact('share=' + 'A'.repeat(64)), 'share=«64 chars»');
t('short strings survive', redact('status 422 on BASE'), 'status 422 on BASE');
t('empty survives', redact(''), '');
// Guard: a real key must not appear anywhere in the output.
const leak = redact('url https://base-mainnet.gateway.tatum.io/t-live-SECRET-KEY-9');
t('no key fragment survives', leak.includes('SECRET'), false);

// ── safeMeta ─────────────────────────────────────────────────────────
// Forbidden keys are DROPPED, not redacted — a redacted share is still a
// signal that a share was involved, and nothing needs that.
t('share key dropped', safeMeta({ share: 'x', chain: 'BASE' }), { chain: 'BASE' });
t('rpcUrl dropped', safeMeta({ rpcUrl: 'https://x/key' }), {});
t('mnemonic dropped', safeMeta({ mnemonic: 'a b c' }), {});
t('clientApiKey dropped', safeMeta({ clientApiKey: 'k' }), {});
t('case insensitive', safeMeta({ ShArE: 'x' }), {});
t('other strings redacted', safeMeta({ note: 'see https://base-mainnet.gateway.tatum.io/KEY' }),
  { note: 'see https://base-mainnet.gateway.tatum.io/«key»' });
t('non-strings pass', safeMeta({ attempt: 3, ok: false }), { attempt: 3, ok: false });

// ── wrap ─────────────────────────────────────────────────────────────
const wrapped = wrap(apiError(422, 'Insufficient funds'), { chain: 'BASE', share: 'LEAK' });
t('wrap classifies', wrapped.code, 'INSUFFICIENT_FUNDS');
t('wrap keeps safe context', wrapped.meta.chain, 'BASE');
t('wrap drops the share', 'share' in wrapped.meta, false);
t('wrap records the status', wrapped.meta.providerStatus, 422);
t('wrap is an Error', wrapped instanceof Error, true);
t('wrap is a SmartWalletError', wrapped instanceof SmartWalletError, true);
t('wrap does not double-wrap', wrap(wrapped) === wrapped, true);
// The customer sentence is ours, never the provider's text.
t('wrap message is ours', wrapped.message, CUSTOMER_MESSAGE.INSUFFICIENT_FUNDS);
const unauth = wrap(apiError(401, 'You are not authorized'));
t('401 does not blame the user', unauth.message.includes('not authorized'), false);
// A wrapped RPC URL must not survive into the detail.
const leaky = wrap(apiError(500, 'POST https://base-mainnet.gateway.tatum.io/t-SECRET9 failed'));
t('wrap redacts the detail', String(leaky.meta.detail).includes('SECRET9'), false);

// ── customer copy ────────────────────────────────────────────────────
const CODES: SmartWalletErrorCode[] = [
    'CHAIN_UNSUPPORTED', 'NO_WALLET', 'SHARE_MISSING', 'BACKUP_MISSING',
    'INSUFFICIENT_FUNDS', 'SPONSORSHIP_EXHAUSTED', 'PROVIDER_UNAUTHORIZED',
    'PROVIDER_NOT_ENTITLED', 'PROVIDER_UNAVAILABLE', 'PROVIDER_RATE_LIMIT',
    'DUPLICATE_REFERENCE', 'INVALID_REQUEST',
];
t('every code has copy', CODES.every((c) => !!CUSTOMER_MESSAGE[c]), true);
t('no copy names the provider', CODES.every((c) => !/tatum/i.test(CUSTOMER_MESSAGE[c])), true);
// Only a genuinely transient failure promises a retry. This is the bug
// that shipped on the Kora side: every PROVIDER_* code said "try again
// shortly", including the entitlement one, which cannot succeed until
// somebody sends an email.
const PROMISES_RETRY = CODES.filter((c) => /try again shortly/i.test(CUSTOMER_MESSAGE[c]));
t('only unavailable promises a retry', PROMISES_RETRY, ['PROVIDER_UNAVAILABLE']);
// Anything where we hold funds says so, so nobody thinks money vanished.
const HOLDS_FUNDS: SmartWalletErrorCode[] = [
    'SHARE_MISSING', 'BACKUP_MISSING', 'SPONSORSHIP_EXHAUSTED',
    'PROVIDER_UNAUTHORIZED', 'PROVIDER_NOT_ENTITLED', 'PROVIDER_UNAVAILABLE',
    'INVALID_REQUEST',
];
t('balance reassurance where we failed',
  HOLDS_FUNDS.every((c) => /nothing has been taken/i.test(CUSTOMER_MESSAGE[c])), true);

console.log(`\n${pass} passed, ${fail} failed`);
if (fail) process.exit(1);
