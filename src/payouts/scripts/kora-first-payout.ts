// Side-effect import, first — a standalone script loads no .env on its own.
import 'dotenv/config';

/* eslint-disable no-console */
// src/payouts/scripts/kora-first-payout.ts
//
// ⚠ THIS SCRIPT MOVES REAL MONEY. ⚠
//
// One live payout through the real adapter, before any of it is wired into
// the service layer. It uses `disburse()` and the mapper rather than its own
// request code, so what passes here is the code that will run in production.
//
//   DRY RUN (default — sends nothing):
//     npx ts-node src/payouts/scripts/kora-first-payout.ts \
//       --bank 044 --account 0123456789 --amount 100
//
//   LIVE:
//     … --expect-name "ADA OBI" --confirm
//
//   CHECK A REFERENCE AFTERWARDS (never re-send):
//     … --fetch vyre-payout-1764...
//
// ── The four guards, and why each one exists ────────────────────────
//
// 1. DRY RUN BY DEFAULT. Nothing leaves without --confirm. The dry run
//    prints the exact payload, so what you approve is what goes.
//
// 2. --expect-name IS REQUIRED to go live. The script resolves the account
//    through Kora and refuses to send unless the holder's name matches what
//    you passed. A transfer to a wrong-but-VALID account number is the one
//    unrecoverable error in payouts: the money arrives, at a stranger, and
//    no API call brings it back. A mistyped digit usually still resolves —
//    to somebody else. Requiring the name means you have read it.
//
// 3. A HARD AMOUNT CEILING. Not a default — a ceiling the flags cannot
//    raise. This script exists to prove a rail works, and nothing about
//    that needs a large number.
//
// 4. IT NEVER RETRIES. On a timeout or a 5xx the transfer may well have
//    been accepted. The script prints the reference and tells you to use
//    --fetch, because re-running with a new reference is how one payout
//    becomes two.

import { PayoutError, isRetryable } from '../core/errors';
import type { PayoutRequest } from '../core/types';
import {
    disburse,
    koraRequest,
    listBalances,
    resolveAccount,
} from '../providers/kora/client';
import { toDisbursePayload } from '../providers/kora/mapper';

declare const process: {
    argv: string[];
    env: Record<string, string | undefined>;
    exit(code?: number): never;
};
declare const console: { log(...a: unknown[]): void; error(...a: unknown[]): void };

/* ═══════════════════════════════════════════════════════════════════════
   The ceiling
   ═══════════════════════════════════════════════════════════════════════ */

/**
 * Per currency, in major units. A limit, not a default.
 *
 * Deliberately low enough that a mistake is an annoyance rather than an
 * incident. Raising these is a code change someone has to justify, which is
 * the point — a flag that can lift its own ceiling is not a ceiling.
 */
const MAX_TEST_AMOUNT: Record<string, number> = {
    NGN: 2000,
    GHS: 20,
    KES: 200,
    USD: 2,
    USDT: 2,
    USDC: 2,
};

/* ═══════════════════════════════════════════════════════════════════════
   Arguments
   ═══════════════════════════════════════════════════════════════════════ */

const argv = process.argv.slice(2);
const has = (f: string) => argv.includes(f);

function arg(flag: string): string | undefined {
    const i = argv.indexOf(flag);
    if (i === -1) return undefined;
    const next = argv[i + 1];
    return next && !next.startsWith('--') ? next : undefined;
}

const line = (s = '') => console.log(s);
const rule = () => line('─'.repeat(72));

/**
 * Loose enough to survive how banks write names, strict enough to catch a
 * different person.
 *
 * Case, punctuation and spacing all vary between the resolve response and
 * whatever anyone types, and rejecting on those would make the guard so
 * annoying it gets bypassed. A guard that gets bypassed protects nothing.
 * Word ORDER is ignored too — banks return "OKORO ADEYEMI" as readily as
 * "ADEYEMI OKORO".
 */
function normaliseName(raw: string): string {
    return raw
        .toUpperCase()
        .replace(/[^A-Z0-9 ]/g, ' ')
        .split(/\s+/)
        .filter(Boolean)
        .sort()
        .join(' ');
}

/**
 * CBN NUBAN check digit: 3-digit bank code + 9-digit serial + 1 check digit,
 * weighted 3,7,3 repeating. The same arithmetic as recipientParse.service.
 *
 * ── Diagnosis, not enforcement ───────────────────────────────────────
 *
 * Kora's resolve is the authority and has already refused by the time this
 * runs. What this adds is WHY: "we couldn't find this bank account" is true
 * of a wrong account number, a wrong bank, and a closed account, and those
 * need different things done about them.
 *
 * It is deliberately not a pre-flight block. Fintech wallets — Opay, Kuda,
 * Moniepoint — commonly issue the holder's phone number without its leading
 * zero, and those do not satisfy NUBAN against the wallet's own code. A hard
 * block would refuse accounts that genuinely work.
 */
function nubanCheckDigitValid(bankCode: string, accountNumber: string): boolean {
    if (!/^\d{3}$/.test(bankCode) || !/^\d{10}$/.test(accountNumber)) return false;
    const digits = (bankCode + accountNumber.slice(0, 9)).split('').map(Number);
    const weights = [3, 7, 3, 3, 7, 3, 3, 7, 3, 3, 7, 3];
    const sum = digits.reduce((acc, d, i) => acc + d * weights[i], 0);
    return (10 - (sum % 10)) % 10 === Number(accountNumber[9]);
}

/** Every 3-digit code whose check digit matches this account number. */
function banksThatWouldValidate(accountNumber: string): string[] {
    const out: string[] = [];
    for (let i = 0; i < 1000; i++) {
        const code = String(i).padStart(3, '0');
        if (nubanCheckDigitValid(code, accountNumber)) out.push(code);
    }
    return out;
}

/**
 * Explains a resolve failure, where the arithmetic can explain it.
 *
 * Only speaks when it has something definite to say. A check digit that
 * matches tells you nothing — the account may still be closed or never have
 * existed — so it stays quiet in that case rather than adding noise to a
 * failure it cannot account for.
 */
function explainResolveFailure(bank: string, account: string): void {
    if (!/^\d{3}$/.test(bank) || !/^\d{10}$/.test(account)) return;
    if (nubanCheckDigitValid(bank, account)) return;

    const candidates = banksThatWouldValidate(account);

    line();
    line(`  WHY: ${account} fails the NUBAN check digit for bank ${bank}.`);
    line();
    line('  A Nigerian account number carries a check digit computed FROM its');
    line('  own bank code, so a valid number only validates against its own');
    line(`  bank. This pair cannot exist — the account is not at ${bank}.`);
    line();
    line(`  ${candidates.length} of 1000 three-digit codes would validate it, so the`);
    line('  account is at one of those. Get the right code from:');
    line();
    line('      npx ts-node src/payouts/scripts/kora-payout-probe.ts --banks NG');
    line();
    line('  Caveat: fintech wallets (Opay, Kuda, Moniepoint) often issue the');
    line('  holder\'s phone number without its leading zero, and those do not');
    line('  satisfy NUBAN. If this is a wallet rather than a bank, the check');
    line('  above proves nothing and the code is simply wrong.');
}

function fail(message: string): never {
    line();
    line(`  REFUSED: ${message}`);
    line();
    process.exit(1);
}

/* ═══════════════════════════════════════════════════════════════════════
   Status lookup
   ═══════════════════════════════════════════════════════════════════════ */

/**
 * Candidate paths, because this one has not been probed.
 *
 * The card work found `/api/v1/cards/<anything>` was read as a card
 * reference, so a wrong path here could answer "transaction not found"
 * rather than 404 — which looks exactly like a payout that never happened.
 * Trying several and reporting which responded is the honest way to find
 * out, and whichever wins belongs in the client afterwards.
 */
const TRANSACTION_PATHS = [
    (ref: string) => `/api/v1/transactions/${encodeURIComponent(ref)}`,
    (ref: string) => `/api/v1/transactions/reference/${encodeURIComponent(ref)}`,
    (ref: string) => `/api/v1/transactions?reference=${encodeURIComponent(ref)}`,
    (ref: string) => `/api/v1/payouts/${encodeURIComponent(ref)}`,
];

async function lookup(reference: string): Promise<void> {
    rule();
    line(`STATUS — ${reference}`);
    rule();

    for (const build of TRANSACTION_PATHS) {
        const path = build(reference);
        try {
            const data = await koraRequest<unknown>({
                method: 'GET',
                path,
                auth: 'secret',
                operation: 'fetchTransaction',
            });
            line(`  ${path}`);
            line(`      ANSWERED: ${JSON.stringify(data).slice(0, 600)}`);
            line();
            line('  This is the status path. Put it in the client.');
            line();
            return;
        } catch (e) {
            const err = e as PayoutError;
            line(`  ${path}`);
            line(`      ${err.code}: ${err.message}`);
        }
    }

    line();
    line('  None of the candidates answered. Two possibilities, and they are');
    line('  very different: the path is wrong, or the transfer does not exist.');
    line('  Check the Kora dashboard for the reference before concluding');
    line('  anything — and do NOT re-send on the strength of this output.');
    line();
}

/* ═══════════════════════════════════════════════════════════════════════
   Main
   ═══════════════════════════════════════════════════════════════════════ */

async function main(): Promise<void> {
    line();
    rule();
    line('KORA FIRST PAYOUT');
    rule();

    const fetchRef = arg('--fetch');
    if (fetchRef) {
        await lookup(fetchRef);
        return;
    }

    const bank = arg('--bank');
    const account = arg('--account');
    const amount = arg('--amount');
    const currency = (arg('--currency') ?? 'NGN').toUpperCase();
    const narration = arg('--narration') ?? 'Vyre payout test';
    const email = arg('--email') ?? 'payouts@vyre.africa';
    /**
     * Overridden by the RESOLVED name below unless --name is given.
     *
     * Kora calls customer.name "the full name of the beneficiary", so a
     * placeholder there is a wrong statement about a real person on a
     * payment record. The bank's answer is the authoritative one — the same
     * rule recipientParse.service already applies: "account names for NGN
     * are NOT taken from the paste, verifyBankAccount supplies them and the
     * bank's answer wins."
     *
     * So this is a fallback for the case where resolve says nothing, not a
     * default to send.
     */
    const customerNameOverride = arg('--name');
    const expectName = arg('--expect-name');
    const live = has('--confirm');

    if (!bank || !account || !amount) {
        line('  Required: --bank CODE --account NUMBER --amount VALUE');
        line();
        line('  Optional: --currency NGN   --narration "…"  --name "…"  --email "…"');
        line();
        line('  Dry run by default. To send for real you must ALSO pass:');
        line('      --expect-name "THE NAME KORA RESOLVES"   --confirm');
        line();
        line('  To check a reference afterwards:  --fetch REFERENCE');
        line();
        return;
    }

    /* ── Amount, checked before anything touches the network ────────── */

    if (!/^\d+(\.\d{1,2})?$/.test(amount)) {
        fail(`"${amount}" is not a valid amount.`);
    }

    const ceiling = MAX_TEST_AMOUNT[currency];
    if (ceiling === undefined) {
        fail(
            `No test ceiling is defined for ${currency}. Add one to MAX_TEST_AMOUNT ` +
                'deliberately rather than passing an unbounded amount.',
        );
    }
    if (Number(amount) > ceiling) {
        fail(
            `${amount} ${currency} is above this script's ceiling of ${ceiling} ${currency}. ` +
                'It exists to prove a rail works, which needs a small number.',
        );
    }

    /**
     * One reference, minted once.
     *
     * Printed before anything is sent, so it exists outside this process. If
     * the script dies mid-flight that reference is the only way to find out
     * whether the transfer happened.
     */
    const reference = `vyre-payout-${Date.now()}`;

    /* ── Resolve first: its answer decides customer.name ────────────── */

    line('  Resolving the account…');
    line();

    let resolvedName: string | null = null;
    try {
        const resolved = await resolveAccount(bank, account);
        resolvedName = resolved.account_name;

        line(`      bank      ${resolved.bank_name} (${resolved.bank_code})`);
        line(`      account   ${resolved.account_number}`);
        line(`      NAME      ${resolved.account_name}`);
        line();
    } catch (e) {
        const err = e as PayoutError;
        explainResolveFailure(bank, account);
        fail(
            `Could not resolve that account (${err.code}: ${err.message}). ` +
                'Nothing was sent. A destination that cannot be resolved must not be paid.',
        );
    }

    /**
     * Built AFTER resolve, so customer.name is the holder's real name.
     *
     * The earlier version built the request first and sent a placeholder,
     * which would have put "Vyre Test Recipient" on a payment record
     * belonging to a named individual.
     */
    const req: PayoutRequest = {
        reference,
        money: { amount, currency },
        destination: { kind: 'bank', bank, account },
        customer: {
            name: customerNameOverride ?? resolvedName ?? 'Vyre Payout Recipient',
            email,
        },
        narration,
    };

    if (customerNameOverride && resolvedName && customerNameOverride !== resolvedName) {
        line(`      ⚠ --name "${customerNameOverride}" overrides the resolved`);
        line(`        "${resolvedName}". The bank's answer is the authoritative one;`);
        line('        override it only if you know why.');
        line();
    }

    if (live) {
        if (!expectName) {
            fail(
                '--confirm requires --expect-name. Read the NAME above and pass it back. ' +
                    'A mistyped account number usually still resolves — to somebody else — ' +
                    'and that transfer cannot be undone.',
            );
        }

        if (normaliseName(expectName) !== normaliseName(resolvedName!)) {
            line(`      you expected   ${expectName}`);
            line(`      Kora resolved  ${resolvedName}`);
            fail('The resolved name does not match --expect-name. Nothing was sent.');
        }

        line('      ✓ name matches --expect-name');
        line();
    }

    /* ── Float check, for a better message than Kora's ──────────────── */

    try {
        const pots = await listBalances();
        const pot = pots[currency];
        const available = pot?.available_balance;

        line(`      float     ${available ?? 'unknown'} ${currency} available`);

        if (typeof available === 'number' && Number(amount) > available) {
            fail(
                `The ${currency} float holds ${available} and this payout is ${amount}. ` +
                    'Fund or convert into the pot first — a payout spends the pot in the '
                    + 'destination currency, so it can only pay out of ' +
                    `the ${currency} balance.`,
            );
        }

        if (pot && 'issuing_balance' in pot) {
            line(`      note      issuing_balance ${pot.issuing_balance} is the CARD float,`);
            line('                not spendable here');
        }
        line();
    } catch (e) {
        const err = e as PayoutError;
        fail(`Could not read the float (${err.code}: ${err.message}). Nothing was sent.`);
    }

    /* ── The payload, shown in full ─────────────────────────────────── */

    const payload = toDisbursePayload(req);

    rule();
    line('PAYLOAD');
    rule();
    line(JSON.stringify(payload, null, 2));
    line();

    if (!live) {
        rule();
        line('DRY RUN — nothing was sent.');
        rule();
        line();
        line('  To send this for real, re-run with BOTH:');
        line();
        line(`      --expect-name "${resolvedName}" --confirm`);
        line();
        line('  The reference will be new on that run, which is correct: this one');
        line('  was never used.');
        line();
        return;
    }

    /* ── Send ───────────────────────────────────────────────────────── */

    rule();
    line('SENDING — REAL MONEY');
    rule();
    line(`  reference   ${reference}`);
    line(`  amount      ${amount} ${currency}`);
    line(`  to          ${resolvedName}`);
    line();
    line('  If this process dies before printing a result, the transfer may');
    line('  still have gone through. Use --fetch with the reference above.');
    line('  Do NOT re-run with a new reference.');
    line();

    try {
        const result = await disburse(req);

        line('  ACCEPTED');
        line();
        line(`      status      ${result.status}`);
        line(`      fee         ${result.fee ?? 'not reported'}`);
        line(`      providerId  ${result.providerId ?? 'none'}`);
        line(`      reference   ${result.reference}`);
        line();

        if (result.status === 'PROCESSING') {
            line('  PROCESSING is the expected answer, and it is not "sent".');
            line('  Kora settles afterwards and reports the outcome by webhook.');
            line('  Nothing may tell a user the money has arrived on this alone.');
            line();
        }

        await lookup(reference);

        line('  Last thing: confirm in the Kora dashboard that exactly ONE');
        line('  transfer exists for this reference.');
        line();
    } catch (e) {
        const err = e as PayoutError;

        line('  FAILED');
        line();
        line(`      code        ${err.code}`);
        line(`      message     ${err.message}`);
        if (err.meta?.providerStatus) line(`      kora http   ${err.meta.providerStatus}`);
        if (err.meta?.detail) line(`      detail      ${err.meta.detail}`);
        line();

        if (err.code === 'DUPLICATE_REFERENCE') {
            line('  409 — Kora has seen this reference. That means a previous attempt');
            line('  REACHED THEM, so treat the transfer as possibly done and reconcile');
            line('  rather than resend.');
        } else if (isRetryable(err.code)) {
            line('  This code is retryable, but ONLY with the SAME reference:');
            line();
            line(`      --fetch ${reference}`);
            line();
            line('  Check first. A retryable error does not mean the first attempt');
            line('  failed — it means we do not know, and Kora answering 409 on the');
            line('  reference is the thing that stops a double payment.');
        } else {
            line('  Not retryable. Nothing was accepted, so nothing moved.');
        }

        line();
        await lookup(reference);
        process.exit(1);
    }
}

main().catch((e: unknown) => {
    // Message only — an axios error carries the request headers, and the key
    // with them.
    console.error(`\nfirst-payout failed: ${String((e as Error)?.message ?? e)}\n`);
    process.exit(1);
});
