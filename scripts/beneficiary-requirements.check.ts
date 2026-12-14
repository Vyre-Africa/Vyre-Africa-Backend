// scripts/beneficiary-requirements.check.ts
//
//   npx ts-node --transpile-only scripts/beneficiary-requirements.check.ts
//
// What POST /beneficiaries refuses, by rail.
//
// This matrix decides who can be paid at all, so it is pinned rather than
// reasoned about. The bug it exists to prevent is not a crash: it is the
// guard silently answering the wrong question and refusing good recipients,
// which looks exactly like a validation rule working correctly.

import {
    addressCollectedFromUser,
    emailCollectedFromUser,
    railCurrencyFor,
} from '../src/services/recipientparse.service';

let pass = 0;
let fail = 0;

function check(label: string, got: unknown, want: unknown) {
    const ok = JSON.stringify(got) === JSON.stringify(want);
    ok ? pass++ : fail++;
    console.log(`${ok ? 'ok  ' : 'FAIL'}  ${label}`);
    if (!ok) console.log(`        got ${JSON.stringify(got)}  want ${JSON.stringify(want)}`);
}

/** What the controller computes from the ISO a client sends. */
const demands = (iso: string) => {
    const rail = railCurrencyFor(iso);
    return { rail, email: emailCollectedFromUser(rail), address: addressCollectedFromUser(rail) };
};

/* ── the resolver ─────────────────────────────────────────────────────── */

check('NG resolves to NGN', railCurrencyFor('NG'), 'NGN');
check('GH resolves to GHS', railCurrencyFor('GH'), 'GHS');
check('KE resolves to KES', railCurrencyFor('KE'), 'KES');
check('UG resolves to UGX', railCurrencyFor('UG'), 'UGX');
check('TZ resolves to TZS', railCurrencyFor('TZ'), 'TZS');
check('ZA resolves to ZAR', railCurrencyFor('ZA'), 'ZAR');
check('a currency passes through unchanged', railCurrencyFor('NGN'), 'NGN');
check('lowercase is accepted', railCurrencyFor('ng'), 'NGN');
check('an unmapped country passes through', railCurrencyFor('FR'), 'FR');
check('undefined does not throw', railCurrencyFor(undefined), '');

/* ── the placeholder rails: Vyre fills these, so do not demand them ───── */

for (const iso of ['NG', 'GH', 'KE', 'UG', 'TZ', 'ZA']) {
    const d = demands(iso);
    check(`${iso}: no email demanded`, d.email, false);
    check(`${iso}: no address demanded`, d.address, false);
}

// The bug, stated as a test. Before the fix every one of these was true.
check(
    'a country code can no longer demand an email on a placeholder rail',
    ['NG', 'GH', 'KE', 'UG', 'TZ', 'ZA'].filter((c) => demands(c).email),
    [],
);

/* ── everywhere else still collects a real address ────────────────────── */

for (const iso of ['US', 'GB', 'FR', 'DE', 'CA']) {
    const d = demands(iso);
    check(`${iso}: email still demanded`, d.email, true);
    check(`${iso}: address still demanded`, d.address, true);
}

// Passing a currency directly must give the same answer as its country.
check('NGN and NG agree', demands('NGN').email, demands('NG').email);
check('USD stays strict', demands('USD').email, true);

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
