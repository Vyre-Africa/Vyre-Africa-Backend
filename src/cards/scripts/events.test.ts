/* eslint-disable no-console */
// src/cards/scripts/events.test.ts
//
// The webhook normaliser, against every documented Payshiga payload. No
// network, no database, no key — runs in CI and in two seconds.
//
//   npx ts-node src/cards/scripts/events.test.ts
//
// Worth having because webhooks are the part that cannot be exercised on
// demand: you cannot make a merchant decline a card three times to see what
// happens. These payloads are copied verbatim from Payshiga's documentation,
// so the mapping is tested against what they say they send rather than
// against what we assumed they send.

import { parsePayshigaWebhook } from '../providers/payshiga/events';
import { isBalanceChanging, TERMINAL } from '../core/events';
import type { NormalizedCardEvent } from '../core/events';

/** See the note in probe.ts — this project's tsconfig narrows `types`. */
declare const process: { exit(code?: number): never };

let failed = 0;
const pass = (s: string) => console.log(`  \x1b[32mPASS\x1b[0m  ${s}`);
const fail = (s: string) => {
    failed++;
    console.log(`  \x1b[31mFAIL\x1b[0m  ${s}`);
};

function check(name: string, cond: boolean, detail = '') {
    cond ? pass(name) : fail(`${name}${detail ? ` — ${detail}` : ''}`);
}

/** Verbatim from the documentation. */
const P = {
    created: {
        event: 'virtualcard.created.success',
        data: { id: 'msg_01j_a', cardId: 'card_001', reference: 'shg_card_abc123', businessId: 'biz_001', createdStatus: 'active' },
    },
    topupOk: {
        event: 'virtualcard.topup.success',
        data: { id: 'msg_01j_b', cardId: 'card_001', reference: 'shg_topup_abc123', businessId: 'biz_001', amount: 5000, status: 'success', narrative: 'Card top-up' },
    },
    topupFail: {
        event: 'virtualcard.topup.failed',
        data: { id: 'msg_01j_c', cardId: 'card_001', reference: 'shg_topup_abc124', businessId: 'biz_001', amount: 5000, status: 'failed', narrative: 'Card top-up' },
    },
    withdrawOk: {
        event: 'virtualcard.withdrawal.success',
        data: { id: 'msg_01j_d', cardId: 'card_001', reference: 'shg_wd_abc123', businessId: 'biz_001', amount: 2000, status: 'success', narrative: 'Card withdrawal', isTerminated: false },
    },
    debit: {
        event: 'virtualcard.transaction.debit',
        data: { id: 'msg_01j_e', cardId: 'card_001', reference: 'shg_txn_abc123', businessId: 'biz_001', amount: 1500, status: 'success', narrative: 'Purchase at Amazon', reason: null },
    },
    declined: {
        event: 'virtualcard.transaction.declined',
        data: { id: 'msg_01j_f', cardId: 'card_001', reference: 'shg_txn_abc124', businessId: 'biz_001', amount: 1500, status: 'declined', narrative: 'Purchase attempt', reason: 'Insufficient balance' },
    },
    terminated: {
        event: 'virtualcard.transaction.declined.terminated',
        data: { id: 'msg_01j_g', cardId: 'card_001', reference: 'shg_txn_abc125', businessId: 'biz_001', reason: 'Card terminated due to repeated declines', balanceBeforeTermination: 500 },
    },
    reversed: {
        event: 'virtualcard.transaction.reversed',
        data: { id: 'msg_01j_h', cardId: 'card_001', reference: 'shg_txn_abc126', businessId: 'biz_001', amount: 1500, status: 'reversed', narrative: 'Reversal from merchant', reason: 'Merchant refund' },
    },
    authFailed: {
        event: 'virtualcard.transaction.authorization.failed',
        data: { id: 'msg_01j_i', cardId: 'card_001', reference: 'shg_txn_abc127', businessId: 'biz_001', amount: 1500, status: 'failed', reason: '3DS authentication failed' },
    },
    crossborder: {
        event: 'virtualcard.transaction.crossborder',
        data: { id: 'msg_01j_j', cardId: 'card_001', businessId: 'biz_001', amount: 1500, chargedAmount: 1575, status: 'success', reason: null },
    },
};

console.log('\nPayshiga webhook normalisation\n');

// ── Every documented event maps to something ──────────────────────────
console.log('mapping');
const expected: Array<[keyof typeof P, string, string]> = [
    ['created', 'card.issued', 'SUCCESS'],
    ['topupOk', 'card.funded', 'SUCCESS'],
    ['topupFail', 'card.funded', 'FAILED'],
    ['withdrawOk', 'card.withdrawn', 'SUCCESS'],
    ['debit', 'card.charged', 'SUCCESS'],
    ['declined', 'card.declined', 'DECLINED'],
    ['terminated', 'card.terminated', 'FAILED'],
    ['reversed', 'card.refunded', 'REVERSED'],
    ['authFailed', 'card.auth_failed', 'FAILED'],
    ['crossborder', 'card.charged_crossborder', 'SUCCESS'],
];

const parsed: Record<string, NormalizedCardEvent> = {};
for (const [key, type, status] of expected) {
    const e = parsePayshigaWebhook(P[key]);
    if (!e) {
        fail(`${key} returned null`);
        continue;
    }
    parsed[key] = e;
    check(`${String(key).padEnd(12)} -> ${e.type} / ${e.status}`, e.type === type && e.status === status, `expected ${type} / ${status}`);
}

// ── Idempotency keys ──────────────────────────────────────────────────
console.log('\nidempotency');
const ids = Object.values(parsed).map((e) => e.eventId);
check('every event has an eventId', ids.every(Boolean));
check('eventIds are unique across deliveries', new Set(ids).size === ids.length);
check("eventId is Payshiga's message id", parsed.debit?.eventId === 'msg_01j_e');

// Determinism is the point. An eventId derived from Date.now() makes every
// retry look like a new delivery and defeats deduplication — the exact bug
// already fixed once in the Didit handler.
const twice = [parsePayshigaWebhook(P.debit), parsePayshigaWebhook(P.debit)];
check('same payload twice -> same eventId', twice[0]?.eventId === twice[1]?.eventId);

const noId = parsePayshigaWebhook({ ...P.debit, data: { ...P.debit.data, id: undefined } });
check('missing message id still yields a deterministic key', !!noId?.eventId && !/\d{13}/.test(noId.eventId), noId?.eventId);

// ── Amounts ───────────────────────────────────────────────────────────
console.log('\namounts');
check('debit amount is a decimal string', parsed.debit?.amount?.amount === '1500');
check('cross-border carries chargedAmount', parsed.crossborder?.chargedAmount?.amount === '1575');
check('cross-border amount and charged differ', parsed.crossborder?.amount?.amount !== parsed.crossborder?.chargedAmount?.amount);
check('terminated carries balanceBeforeTermination', parsed.terminated?.balanceBeforeTermination?.amount === '500');
check('created has no amount', parsed.created?.amount === undefined);

// ── Classification ────────────────────────────────────────────────────
console.log('\nclassification');
check('successful debit is balance-changing', isBalanceChanging(parsed.debit!));
check('decline is NOT balance-changing', !isBalanceChanging(parsed.declined!));
check('failed top-up is NOT balance-changing', !isBalanceChanging(parsed.topupFail!));
check('successful top-up IS balance-changing', isBalanceChanging(parsed.topupOk!));
check('auth failure is NOT balance-changing', !isBalanceChanging(parsed.authFailed!));
check('termination is terminal', TERMINAL.includes(parsed.terminated!.type));
check('decline is not terminal', !TERMINAL.includes(parsed.declined!.type));

// ── Reasons reach the user ────────────────────────────────────────────
console.log('\nreasons');
check('decline keeps its reason', parsed.declined?.reason === 'Insufficient balance');
check('termination keeps its reason', /repeated declines/i.test(parsed.terminated?.reason ?? ''));
check('successful debit has a null reason', parsed.debit?.reason === null);

// ── Rubbish in ────────────────────────────────────────────────────────
console.log('\nmalformed input');
check('null body', parsePayshigaWebhook(null) === null);
check('empty object', parsePayshigaWebhook({}) === null);
check('no cardId', parsePayshigaWebhook({ event: 'virtualcard.transaction.debit', data: { id: 'x' } }) === null);
check('unknown event name', parsePayshigaWebhook({ event: 'virtualcard.something.new', data: { id: 'x', cardId: 'c' } }) === null);
check('a string', parsePayshigaWebhook('nope' as unknown) === null);
check('raw payload is preserved', parsed.debit?.raw === P.debit);

console.log(`\n${failed === 0 ? '\x1b[32mall passed\x1b[0m' : `\x1b[31m${failed} failed\x1b[0m`}\n`);
process.exit(failed ? 1 : 0);