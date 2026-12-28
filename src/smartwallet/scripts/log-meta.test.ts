import 'dotenv/config';
/* eslint-disable no-console */
/**
 * The log metadata serializer.
 *
 * Tested because all three of its failure modes are silent. A log that drops
 * the cause looks the same as a log with no cause; a log that leaks an API
 * key looks fine until someone reads the file; and a serializer that throws
 * does so while recording a failure, replacing the diagnosis with its own.
 */
import { formatMeta } from '../../config/log-meta';
import { nodeProcess } from '../core/env';

declare const console: { log(...a: unknown[]): void };

let pass = 0, fail = 0;
const t = (name: string, got: unknown, want: unknown) => {
    const ok = JSON.stringify(got) === JSON.stringify(want);
    ok ? pass++ : fail++;
    console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${ok ? '' : `  got=${JSON.stringify(got)} want=${JSON.stringify(want)}`}`);
};

const KEY = 't-6894f0a2b1c3d4e5f60718293a4b5c6d7e8f9012';

/** An axios failure, with everything that makes one hard to log. */
function axiosError() {
    const err: any = new Error('Request failed with status code 403');
    err.code = 'ERR_BAD_REQUEST';
    err.config = {
        url: 'https://api.tatum.io/v3/offchain/account',
        method: 'post',
        headers: { 'x-api-key': KEY, 'content-type': 'application/json' },
    };
    err.response = {
        status: 403,
        statusText: 'Forbidden',
        data: { statusCode: 403, errorCode: 'subscription.limit', message: 'Subscription limit reached' },
    };
    err.response.config = err.config;   // circular
    err.request = { _header: `x-api-key: ${KEY}` };
    return err;
}

async function main() {
    {
        /**
         * The case that started this. JSON.stringify(new Error('boom')) is
         * '{}' because message and stack are non-enumerable, so the naive
         * version prints `{"error":{}}` — which LOOKS like it worked.
         */
        const out = formatMeta({ error: new Error('boom') });
        t('a plain Error keeps its message', out.includes('"message":"boom"'), true);
        t('a plain Error keeps a stack', out.includes('"stack"'), true);
        t('and is not the empty object', out.includes('"error":{}'), false);
    }
    {
        const out = formatMeta({ userId: 'u1', error: axiosError() });
        /**
         * response.data is the ONLY field that says what actually went
         * wrong. Losing it to a depth limit is how this file failed its own
         * first test run.
         */
        t('the provider message survives', out.includes('Subscription limit reached'), true);
        t('the provider error code survives', out.includes('subscription.limit'), true);
        t('the status survives', out.includes('"status":403'), true);
        t('plain fields are kept', out.includes('"userId":"u1"'), true);
        t('circular references do not throw', out.length > 0, true);
    }
    {
        /**
         * The one that would be found by reading a log file months later.
         * axios hangs the request headers off the error, so the key sent to
         * Tatum travels WITH the failure.
         */
        const out = formatMeta({ error: axiosError() });
        t('no api key anywhere in the output', out.includes(KEY), false);
        t('the headers object is dropped entirely', out.includes('content-type'), false);
        t('the raw request is dropped', out.includes('_header'), false);
    }
    {
        t('a gateway url has its key path scrubbed',
          formatMeta({ url: 'https://tron-mainnet.gateway.tatum.io/abc123def456' }).includes('abc123def456'),
          false);
        t('an api-key query param is scrubbed',
          formatMeta({ u: 'https://x.test/a?api_key=sekrit&b=1' }).includes('sekrit'), false);
        t('a share-shaped field is dropped by name',
          formatMeta({ share: 'anything' }).includes('anything'), false);
        t('card fields are dropped by name',
          formatMeta({ pan: '4111111111111111' }).includes('4111'), false);
    }
    {
        t('empty meta prints nothing', formatMeta({}), '');
        t('an all-forbidden meta prints nothing', formatMeta({ apiKey: KEY }), '');
        t('output is bounded', formatMeta({ big: 'x'.repeat(50_000) }).length < 2200, true);
    }
    {
        /**
         * `cause` is where the real failure hides once something re-wraps
         * it, which this codebase does in several places.
         */
        const outer: any = new Error('could not provision');
        outer.cause = new Error('KMS permission denied');
        t('a wrapped cause is unwrapped',
          formatMeta({ error: outer }).includes('KMS permission denied'), true);
    }
    {
        /**
         * The logger must never throw while logging. A getter that throws is
         * the realistic version of this — ORMs and proxies have them.
         */
        const nasty = { get boom(): never { throw new Error('getter exploded'); } };
        let threw = false;
        try { formatMeta({ nasty }); } catch { threw = true; }
        t('a throwing getter does not escape the logger', threw, false);
    }

    console.log(`\n${pass} passed, ${fail} failed`);
    if (fail) nodeProcess.exit(1);
}

void main();
