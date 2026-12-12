// Run: npx ts-node src/payouts/contract/cards.contract.check.ts
//
// ⚠️ DUPLICATED in the mobile repo at lib/vyre/contract/cards.contract.check.ts.
//
// Runs cards.vectors.json against THIS repo's copy of the contract. Both
// repos run the same vectors against their own copy, which is the only drift
// detection there is short of publishing a package: if someone edits the
// contract in one repo and not the other, the vectors fail on the side that
// did not change.

import { z } from 'zod';
import {
    FundCardRequest,
    IssueCardRequest,
    RevealCardRequest,
    TerminateCardRequest,
    WithdrawCardRequest,
    firstProblem,
} from './cards.contract';
import vectors from './cards.vectors.json';

declare const process: { exit(code: number): never };

const SCHEMAS: Record<string, z.ZodType> = {
    IssueCardRequest,
    FundCardRequest,
    WithdrawCardRequest,
    TerminateCardRequest,
    RevealCardRequest,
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

console.log(`\n${passed} passed, ${failed} failed\n`);
if (failed > 0) process.exit(1);
