// Run: npx ts-node src/payouts/contract/payout.contract.check.ts
//
// ⚠️ DUPLICATED in the mobile repo at lib/vyre/contract/payout.contract.check.ts,
// with only the two import paths differing.
//
// Runs payout.vectors.json against THIS repo's copy of the contract. Both
// repos run the same vectors against their own copy, which is the only drift
// detection there is short of publishing a package: if someone edits the
// contract in one repo and not the other, the vectors fail on the side that
// did not change.

import { z } from 'zod';
import {
    ConfirmRequest,
    ConfirmResponse,
    QuoteRequest,
    QuoteResponse,
    ResolveMobileMoneyRequest,
    firstProblem,
} from './payout.contract';
import vectors from './payout.vectors.json';

declare const process: { exit(code: number): never };

const SCHEMAS: Record<string, z.ZodType> = {
    QuoteRequest,
    ConfirmRequest,
    QuoteResponse,
    ConfirmResponse,
};

interface Vector { why: string; value: unknown }
type Bucket = { accept?: Vector[]; reject?: Vector[] };

let passed = 0;
let failed = 0;

for (const [name, schema] of Object.entries(SCHEMAS)) {
    const bucket = (vectors as unknown as Record<string, Bucket>)[name];
    if (!bucket) {
        console.log(`  FAIL ${name} has no vectors`);
        failed++;
        continue;
    }
    console.log(`\n${name}`);

    for (const v of bucket.accept ?? []) {
        const r = schema.safeParse(v.value);
        if (r.success) {
            passed++;
            console.log(`  ok     accepts — ${v.why}`);
        } else {
            failed++;
            console.log(`  FAIL   should ACCEPT — ${v.why}`);
            console.log(`         ${firstProblem(r.error)}`);
        }
    }

    for (const v of bucket.reject ?? []) {
        const r = schema.safeParse(v.value);
        if (!r.success) {
            passed++;
            // The message is printed because it is what the customer sees.
            // A rejection with an unreadable reason is only half a check.
            console.log(`  ok     rejects — ${v.why}`);
            console.log(`         → "${firstProblem(r.error)}"`);
        } else {
            failed++;
            console.log(`  FAIL   should REJECT — ${v.why}`);
        }
    }
}


/* ── POST /payouts/resolve-mobile-money ───────────────────────────────── */

{
    const ok = (label: string, body: unknown) => {
        const r = ResolveMobileMoneyRequest.safeParse(body);
        if (r.success) { passed++; console.log(`  ok     ${label}`); }
        else { failed++; console.log(`  FAIL   should ACCEPT — ${label}: ${firstProblem(r.error)}`); }
    };
    const no = (label: string, body: unknown) => {
        const r = ResolveMobileMoneyRequest.safeParse(body);
        if (!r.success) { passed++; console.log(`  ok     ${label}`); }
        else { failed++; console.log(`  FAIL   should REJECT — ${label}`); }
    };

    const base = { operatorCode: '0004', phoneNumber: '233548668726', currency: 'GHS' };

    ok('the documented example', base);
    ok('a leading + is accepted and stripped downstream', { ...base, phoneNumber: '+233548668726' });
    ok('KES is the other documented currency', { ...base, operatorCode: '0001', currency: 'KES' });
    ok("Telkom's two-digit code", { ...base, operatorCode: '97', currency: 'KES' });
    ok("T-Kash's five-digit code", { ...base, operatorCode: '63907', currency: 'KES' });
    ok('surrounding whitespace is trimmed', { ...base, phoneNumber: '  233548668726  ' });

    // The leading zeros are the whole reason operatorCode is a string.
    no('a numeric operatorCode is refused', { ...base, operatorCode: 4 });
    no('an empty operatorCode is refused', { ...base, operatorCode: '' });
    no('a slug is not an operator code', { ...base, operatorCode: 'mtn-gh' });

    // Measured: a spaced number fails Kora's own /^[0-9]+$/ with 422, so it
    // is refused here instead of being sent to collect that answer.
    no('a spaced number is refused', { ...base, phoneNumber: '233 548 668 726' });
    no('letters in the number are refused', { ...base, phoneNumber: '233abc668726' });
    no('an empty number is refused', { ...base, phoneNumber: '' });
    no('a number too short to carry a country code', { ...base, phoneNumber: '12345' });

    // Kora documents GHS and KES only; refusing here is a clearer answer
    // than a provider error the user cannot act on.
    no('NGN has no mobile money', { ...base, currency: 'NGN' });
    no('UGX is not served', { ...base, currency: 'UGX' });
    no('lowercase currency is refused', { ...base, currency: 'ghs' });

    no('an unknown field is refused', { ...base, amount: '100' });
    no('a missing operatorCode is refused', { phoneNumber: '233548668726', currency: 'GHS' });
    no('a missing number is refused', { operatorCode: '0004', currency: 'GHS' });
}

console.log(`\n${passed} passed, ${failed} failed\n`);
if (failed > 0) process.exit(1);
