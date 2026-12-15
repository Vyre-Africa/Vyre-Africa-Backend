// Side-effect import, first — a standalone script loads no .env on its own.
import 'dotenv/config';

/* eslint-disable no-console */
// src/payouts/scripts/kora-momo-probe.ts
//
// What Kora's mobile money endpoints actually do, before any UI is built
// against what the documentation says they do.
//
//   npx ts-node src/payouts/scripts/kora-momo-probe.ts --operators GH
//   npx ts-node src/payouts/scripts/kora-momo-probe.ts --operators KE
//   npx ts-node src/payouts/scripts/kora-momo-probe.ts --resolve 0004 233548668726 GHS
//   npx ts-node src/payouts/scripts/kora-momo-probe.ts --formats 0004 233548668726 GHS
//   npx ts-node src/payouts/scripts/kora-momo-probe.ts --all
//
// ── WHAT THIS IS FOR ────────────────────────────────────────────────
//
// Two things block the mobile money flow, and both are answers this script
// gets in one run:
//
//   1. THE OPERATOR CODES. The app ships slugs it guessed — 'mtn',
//      'mpesa', 'airtel'. Kora's resolve wants a numeric mobileMoneyCode
//      ('0004' is MTN). Until the real list is read, the picker cannot send
//      a valid code and nothing resolves.
//
//   2. THE NUMBER FORMAT. The documented example is `233548668726` —
//      country code, national number, no `+`. Whether anything else is
//      accepted is unknown, and the format disburse wants for
//      `mobile_number` is a SEPARATE question this cannot answer.
//
// ⚠️ Resolving a wallet proves it exists and names its holder. It does not
// prove a payout body is right, and it does not mean the corridor is
// enabled — KES and GHS momo both reported NOT_ENABLED on disburse. Those
// are three independent facts and this script establishes only the first.
//
// ── ON USING A REAL NUMBER ──────────────────────────────────────────
//
// The number in Kora's own docs is used as the default because it is
// already published by them. Do NOT substitute a number belonging to
// someone who has not agreed to it: resolve returns a stranger's legal
// name, and a probe that harvests those is doing something other than
// testing. The bank equivalent of this once returned a real person's name
// against an invented account number.

import {
    listMobileMoneyOperators,
    resolveMobileMoney,
} from '../providers/kora/client';

const args = process.argv.slice(2);
const has = (flag: string) => args.includes(flag);
const after = (flag: string, n: number) => {
    const i = args.indexOf(flag);
    return i === -1 ? [] : args.slice(i + 1, i + 1 + n);
};

/** Kora's own documented example. Published by them, so safe to send. */
const DOC_CODE = '0004';
const DOC_NUMBER = '233548668726';
const DOC_CURRENCY = 'GHS';

function show(label: string, value: unknown) {
    console.log(`\n── ${label} ${'─'.repeat(Math.max(0, 58 - label.length))}`);
    console.log(JSON.stringify(value, null, 2));
}

async function attempt<T>(label: string, fn: () => Promise<T>) {
    try {
        const out = await fn();
        show(`${label}  ✓`, out);
        return out;
    } catch (error) {
        const e = error as { code?: string; message?: string; meta?: unknown };
        show(`${label}  ✗`, {
            code: e.code,
            message: e.message,
            meta: e.meta,
        });
        return null;
    }
}

async function operators(countryCode: string) {
    const out = await attempt(`operators ${countryCode}`, () =>
        listMobileMoneyOperators(countryCode),
    );
    // The shape is unmeasured, so pull out anything that looks like a code
    // table rather than assuming where it lives.
    const rows = (out as { data?: unknown })?.data ?? out;
    if (Array.isArray(rows)) {
        console.log(`\n  ${rows.length} operators. Paste this into vyreMomo.ts:`);
        for (const row of rows as Record<string, unknown>[]) {
            console.log(
                `    ${String(row.code ?? row.mobile_money_code ?? '?').padEnd(8)}` +
                    `${String(row.name ?? row.operator ?? row.mobile_money_operator ?? '?')}`,
            );
        }
    }
}

async function resolve(code: string, phone: string, currency: string) {
    await attempt(`resolve ${code} ${phone} ${currency}`, () =>
        resolveMobileMoney({ mobileMoneyCode: code, phoneNumber: phone, currency }),
    );
}

/**
 * Which number forms this endpoint accepts.
 *
 * The answer decides what the app stores. If only the documented form works,
 * E.164 has to be stripped at the call site — which the client already does —
 * and anything stored differently is a bug waiting for the first payout.
 */
async function formats(code: string, phone: string, currency: string) {
    const bare = phone.replace(/^\+/, '');
    const national = bare.replace(/^233|^254/, '');
    const forms: ReadonlyArray<readonly [string, string]> = [
        ['as documented (cc, no +)', bare],
        ['E.164 with +', `+${bare}`],
        ['national only, no cc', national],
        ['national with leading 0', `0${national}`],
        ['spaced', bare.replace(/(\d{3})(?=\d)/g, '$1 ')],
    ];

    for (const [label, value] of forms) {
        await attempt(`format: ${label}  →  ${JSON.stringify(value)}`, () =>
            resolveMobileMoney({ mobileMoneyCode: code, phoneNumber: value, currency }),
        );
    }

    console.log(
        '\n  Whichever forms came back ✓ are what the app may store.\n' +
            '  A ✗ on "E.164 with +" is expected and fine — the client strips it.\n' +
            '  This says nothing about disburse\'s mobile_number. Measure that separately.',
    );
}

async function main() {
    if (!args.length || has('--help')) {
        console.log(
            [
                'kora-momo-probe',
                '',
                '  --operators <GH|KE>                     the real mobileMoneyCode list',
                '  --resolve <code> <phone> <currency>     one name enquiry',
                '  --formats <code> <phone> <currency>     which number forms are accepted',
                '  --all                                   operators for GH and KE, then the',
                "                                          documented example end to end",
            ].join('\n'),
        );
        return;
    }

    if (has('--all')) {
        await operators('GH');
        await operators('KE');
        await resolve(DOC_CODE, DOC_NUMBER, DOC_CURRENCY);
        await formats(DOC_CODE, DOC_NUMBER, DOC_CURRENCY);
        return;
    }

    if (has('--operators')) {
        const [cc] = after('--operators', 1);
        await operators((cc ?? 'GH').toUpperCase());
    }

    if (has('--resolve')) {
        const [code, phone, currency] = after('--resolve', 3);
        await resolve(code ?? DOC_CODE, phone ?? DOC_NUMBER, (currency ?? DOC_CURRENCY).toUpperCase());
    }

    if (has('--formats')) {
        const [code, phone, currency] = after('--formats', 3);
        await formats(code ?? DOC_CODE, phone ?? DOC_NUMBER, (currency ?? DOC_CURRENCY).toUpperCase());
    }
}

void main().then(
    () => process.exit(0),
    (e) => {
        console.error(e);
        process.exit(1);
    },
);
