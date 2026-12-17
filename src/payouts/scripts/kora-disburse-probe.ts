import 'dotenv/config';

/* eslint-disable no-console */
// src/payouts/scripts/kora-disburse-probe.ts
//
// What Kora actually accepts in a disburse, without a deploy between
// attempts.
//
//   # Show the exact body we would send. Sends nothing. The default.
//   npx ts-node src/payouts/scripts/kora-disburse-probe.ts \
//     --momo KES +254712196245 safaricom-ke
//
//   # Same for a bank destination
//   npx ts-node src/payouts/scripts/kora-disburse-probe.ts \
//     --bank NGN 058 0123456789
//
//   # Actually call Kora. THIS MOVES REAL MONEY.
//   npx ts-node src/payouts/scripts/kora-disburse-probe.ts \
//     --momo KES +254712196245 safaricom-ke --amount 10 --send
//
// ── WHY THIS EXISTS ─────────────────────────────────────────────────
//
// Three KES disburses failed on three different fields, and each round of
// "fix one line, deploy, run the app, read the log" took most of an hour.
// Every one of those failures was a schema question that the provider
// would have answered in two seconds.
//
// ── ⚠️ A SUCCESSFUL --send MOVES REAL MONEY TO A REAL PERSON ─────────
//
// This is not the resolve probe. Resolve reads; disburse PAYS. There is no
// undo, mobile money especially — the money lands in a stranger's wallet
// and stays there.
//
//   · --dry-run is the default and never touches the network.
//   · --send must be typed deliberately and prints what it is about to do.
//   · The amount defaults to the operator MINIMUM, so a mistake costs
//     pennies rather than the amount you were testing with.
//   · The number must be passed in. Nothing is hardcoded, so this cannot
//     quietly pay whoever it was last pointed at.
//
// Use a number you control. The bank equivalent of this once resolved a
// stranger's real account from an invented number, and that was only a
// read.
//
// ── IT USES THE REAL BUILDERS ───────────────────────────────────────
//
// toDisbursePayload is the same function the payout service calls. A probe
// that built its own payload would prove the probe works and tell you
// nothing about the thing that is failing.

import { disburse } from '../providers/kora/client';
import { toDisbursePayload } from '../providers/kora/mapper';
import type { PayoutDestination, PayoutRequest } from '../core/types';

const args = process.argv.slice(2);
const has = (f: string) => args.includes(f);
const after = (f: string, n: number) => {
    const i = args.indexOf(f);
    return i === -1 ? [] : args.slice(i + 1, i + 1 + n);
};

/** Smallest the operator will take, so a mistake is cheap. */
const FLOOR: Record<string, string> = { KES: '10', GHS: '1', NGN: '100', ZAR: '10' };

function destinationFrom(): { dest: PayoutDestination; currency: string } {
    if (has('--momo')) {
        const [currency, number, operator] = after('--momo', 3);
        if (!currency || !number || !operator) {
            throw new Error(
                '--momo needs <CURRENCY> <NUMBER> <OPERATOR_SLUG>\n'
                + '  slugs: safaricom-ke airtel-ke equitel-ke t-kash-ke telcom-ke\n'
                + '         mtn-gh vodafone-gh airtel-gh tigo-gh',
            );
        }
        return {
            currency: currency.toUpperCase(),
            // EXACTLY what payout.service does: strip the leading plus and
            // change nothing else. Measured 17 Dec — Kora wants 12
            // characters, digits only, and + makes it 13.
            dest: {
                kind: 'mobileMoney',
                mobileNumber: number.replace(/^\+/, ''),
                // REQUIRED on disburse. Kora: "you need to input the mobile
                // money operator slug ... in the mobile_money.operator field".
                operator,
            },
        };
    }
    if (has('--bank')) {
        const [currency, bankCode, accountNumber] = after('--bank', 3);
        if (!currency || !bankCode || !accountNumber) {
            throw new Error('--bank needs <CURRENCY> <BANK_CODE> <ACCOUNT_NUMBER>');
        }
        return {
            currency: currency.toUpperCase(),
            dest: { kind: 'bank', bank: bankCode, account: accountNumber },
        };
    }
    throw new Error('Give --momo <CUR> <NUMBER> or --bank <CUR> <CODE> <ACCOUNT>');
}

/** Digits hidden, length kept — the only part that matters to a schema. */
const mask = (s: string) => `«${s.length} chars, ending ${s.slice(-3)}»`;

async function main() {
    if (!args.length || has('--help')) {
        console.log(
            [
                'kora-disburse-probe   — dry run by default, sends nothing',
                '',
                '  --momo <CUR> <NUMBER> <SLUG>       e.g. --momo KES +254712196245 safaricom-ke',
                '  --bank <CUR> <CODE> <ACCOUNT>      e.g. --bank NGN 058 0123456789',
                '  --amount <N>                       default: the operator minimum',
                '  --send                             ⚠️  ACTUALLY PAYS. Real money.',
                '',
                'A successful --send cannot be undone. Use a number you control.',
            ].join('\n'),
        );
        return;
    }

    const { dest, currency } = destinationFrom();
    const amount = after('--amount', 1)[0] ?? FLOOR[currency] ?? '10';
    const reference = `vyre-probe-${Date.now()}`;

    const req: PayoutRequest = {
        reference,
        money: { amount, currency },
        destination: dest,
        customer: {
            name: 'Vyre Probe',
            email: process.env.VYRE_PLACEHOLDER_EMAIL?.replace('{id}', 'probe')
                ?? 'payouts+probe@vyre.africa',
        },
    } as PayoutRequest;

    // Built by the real mapper, so a rejection here is a rejection the
    // payout service would have hit too.
    let payload: Record<string, unknown>;
    try {
        payload = toDisbursePayload(req);
    } catch (e) {
        console.log('\n✗ Our own mapper refused this before Kora saw it:');
        console.log(`  ${(e as Error).message}`);
        process.exitCode = 1;
        return;
    }

    console.log('\n── the exact body ────────────────────────────────────');
    console.log(JSON.stringify(payload, null, 2));

    const shown = dest.kind === 'mobileMoney' ? dest.mobileNumber
        : dest.kind === 'bank' ? dest.account
        : '';
    console.log('\n── what that means ───────────────────────────────────');
    console.log(`  currency        ${currency}`);
    console.log(`  amount          ${amount}`);
    console.log(`  destination     ${dest.kind}`);
    console.log(`  identifier      ${mask(shown)}`);
    console.log(`  referenceLength ${reference.length}`);

    if (!has('--send')) {
        console.log('\nDry run. Nothing was sent. Add --send to call Kora for real.');
        return;
    }

    console.log(`\n⚠️  SENDING ${amount} ${currency} to ${mask(shown)} — this is real money.`);

    try {
        const result = await disburse(req);
        console.log('\n✓ accepted');
        console.log(JSON.stringify(result, null, 2));
    } catch (error) {
        const e = error as { code?: string; message?: string; meta?: unknown };
        console.log('\n✗ refused');
        console.log(`  code    ${e.code}`);
        console.log(`  message ${e.message}`);
        console.log(`  meta    ${JSON.stringify(e.meta)}`);
        console.log(
            '\nThe `detail` above is Kora naming the field. If it is empty, the\n'
            + 'refusal was structural rather than about a value.',
        );
        process.exitCode = 1;
    }
}

void main().catch((e) => {
    console.error(`\n${(e as Error).message}`);
    process.exitCode = 1;
});
