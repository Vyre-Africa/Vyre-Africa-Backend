/* eslint-disable no-console */
// src/cards/scripts/transitions.test.ts
//
// Every status against every event. No network, no key, no database.
//
//   npx ts-node src/cards/scripts/transitions.test.ts
//
// Worth having because the status machine is the part that cannot be
// exercised on demand and is wrong in ways nobody notices until a card
// behaves oddly in somebody's hands. There is no way to make a card expire,
// or to get a provider to terminate one after repeated declines, in order to
// watch what our row does.
//
// The sweep at the top is the one that matters. It asserts the invariant in
// full rather than at the cases somebody thought of: once a card is dead,
// NOTHING brings it back. Kora's documentation contains a bare `card.active`
// in a transaction example, which the adapter honestly reads as an
// activation — and a late delivery of one for a terminated card would, with
// the guard missing, put a dead card back on somebody's home screen.

import type { CardEventStatus, CardEventType } from '../core/events';
import type { CardStatus } from '../core/types';
import {
    directionOf,
    isLedgered,
    isTerminalEvent,
    ledgerStatus,
    nextStatus,
} from '../service/transitions';

declare const process: { exit(code?: number): never };

let bad = 0;
const check = (label: string, pass: boolean, detail = '') => {
    if (!pass) bad++;
    console.log(`${pass ? 'PASS' : 'FAIL'}  ${label}${detail ? `  ${detail}` : ''}`);
};

const STATUSES: CardStatus[] = ['PENDING', 'ACTIVE', 'FROZEN', 'TERMINATED', 'EXPIRED'];

const EVENTS: CardEventType[] = [
    'card.issued',
    'card.funded',
    'card.withdrawn',
    'card.charged',
    'card.declined',
    'card.refunded',
    'card.auth_failed',
    'card.charged_crossborder',
    'card.frozen',
    'card.unfrozen',
    'card.expired',
    'card.chargeback',
    'card.terminated',
];

const EVENT_STATUSES: CardEventStatus[] = ['SUCCESS', 'FAILED', 'DECLINED', 'REVERSED'];

/* ── 1. The invariant, exhaustively ───────────────────────────────── */

{
    let violations: string[] = [];
    let cases = 0;

    for (const type of EVENTS) {
        for (const status of EVENT_STATUSES) {
            for (const dead of ['TERMINATED', 'EXPIRED'] as CardStatus[]) {
                cases++;
                const got = nextStatus(dead, { type, status });
                if (got !== null) violations.push(`${dead} + ${type}/${status} -> ${got}`);
            }
        }
    }

    check(
        `a dead card stays dead across all ${cases} combinations`,
        violations.length === 0,
        violations.length ? violations.slice(0, 5).join('; ') : '',
    );
}

/* ── 2. Nothing is accidentally a transition ──────────────────────── */

{
    // Money events must never touch usability. The failure this catches is a
    // transition function that returns ACTIVE for everything, which quietly
    // un-freezes a frozen card on the next purchase attempt.
    const money: CardEventType[] = [
        'card.funded',
        'card.withdrawn',
        'card.charged',
        'card.charged_crossborder',
        'card.declined',
        'card.refunded',
        'card.auth_failed',
        'card.chargeback',
    ];

    const offenders: string[] = [];
    for (const type of money) {
        for (const from of ['PENDING', 'ACTIVE', 'FROZEN'] as CardStatus[]) {
            for (const status of EVENT_STATUSES) {
                const got = nextStatus(from, { type, status });
                if (got !== null) offenders.push(`${from} + ${type}/${status} -> ${got}`);
            }
        }
    }

    check(
        'money events never change status',
        offenders.length === 0,
        offenders.slice(0, 5).join('; '),
    );
}

/* ── 3. The lifecycle pairs, one at a time ────────────────────────── */

const cases: Array<[CardStatus, CardEventType, CardEventStatus, CardStatus | null, string]> = [
    ['PENDING', 'card.issued', 'SUCCESS', 'ACTIVE', 'issuance promotes a pending card'],
    ['ACTIVE', 'card.issued', 'SUCCESS', null, 'a duplicate issuance leaves an active card alone'],
    ['FROZEN', 'card.issued', 'SUCCESS', null, 'issuance must not unfreeze a frozen card'],
    ['PENDING', 'card.issued', 'FAILED', 'TERMINATED', 'a failed issuance frees the slot'],

    ['ACTIVE', 'card.frozen', 'SUCCESS', 'FROZEN', 'freeze'],
    ['ACTIVE', 'card.frozen', 'FAILED', null, 'a failed freeze changes nothing'],
    ['FROZEN', 'card.unfrozen', 'SUCCESS', 'ACTIVE', 'unfreeze'],
    ['FROZEN', 'card.unfrozen', 'FAILED', null, 'a failed unfreeze changes nothing'],
    ['PENDING', 'card.unfrozen', 'SUCCESS', 'ACTIVE', 'an activation is proof a pending card provisioned'],
    ['ACTIVE', 'card.unfrozen', 'SUCCESS', null, 'unfreezing an active card is a no-op'],

    ['ACTIVE', 'card.terminated', 'SUCCESS', 'TERMINATED', 'termination'],
    ['ACTIVE', 'card.terminated', 'FAILED', null, 'a failed termination changes nothing'],
    ['FROZEN', 'card.terminated', 'SUCCESS', 'TERMINATED', 'a frozen card can still be terminated'],
    ['ACTIVE', 'card.expired', 'SUCCESS', 'EXPIRED', 'expiry'],
    ['PENDING', 'card.terminated', 'SUCCESS', 'TERMINATED', 'a pending card can be terminated'],

    // The documented hazard, stated as its own case so a regression names itself.
    ['TERMINATED', 'card.unfrozen', 'SUCCESS', null, "Kora's bare card.active cannot revive a dead card"],
];

for (const [from, type, status, want, label] of cases) {
    const got = nextStatus(from, { type, status });
    check(label.padEnd(56), got === want, `${from} + ${type}/${status} -> ${got ?? 'null'}`);
}

/* ── 4. Ledger shape ──────────────────────────────────────────────── */

{
    // Lifecycle events are not money and must not appear in a statement.
    const notLedgered: CardEventType[] = ['card.issued', 'card.frozen', 'card.unfrozen'];
    check(
        'lifecycle events are not ledgered',
        notLedgered.every((t) => !isLedgered(t)),
        notLedgered.filter(isLedgered).join(', '),
    );

    const ledgered: CardEventType[] = [
        'card.funded',
        'card.withdrawn',
        'card.charged',
        'card.charged_crossborder',
        'card.refunded',
        'card.chargeback',
        'card.declined',
        'card.auth_failed',
        'card.expired',
        'card.terminated',
    ];
    check(
        'money and attempts are ledgered',
        ledgered.every(isLedgered),
        ledgered.filter((t) => !isLedgered(t)).join(', '),
    );

    // From the CARDHOLDER's side. A chargeback is a credit here even though
    // the merchant loses it, because the statement line has to agree with the
    // balance the user can see.
    const credits: CardEventType[] = ['card.funded', 'card.refunded', 'card.chargeback'];
    check(
        'credits are funded, refunded, chargeback',
        credits.every((t) => directionOf(t) === 'CREDIT'),
        credits.filter((t) => directionOf(t) !== 'CREDIT').join(', '),
    );

    const debits: CardEventType[] = [
        'card.charged',
        'card.withdrawn',
        'card.charged_crossborder',
        'card.declined',
        'card.auth_failed',
        'card.expired',
        'card.terminated',
    ];
    check(
        'everything else is a debit',
        debits.every((t) => directionOf(t) === 'DEBIT'),
        debits.filter((t) => directionOf(t) !== 'DEBIT').join(', '),
    );

    check('declines keep their own ledger status', ledgerStatus('DECLINED') === 'DECLINED');
    check('reversals keep theirs', ledgerStatus('REVERSED') === 'REVERSED');
    check('a failed event is FAILED, not SUCCESS', ledgerStatus('FAILED') === 'FAILED');

    check(
        'both terminal events return the balance to the float',
        isTerminalEvent('card.terminated') && isTerminalEvent('card.expired'),
    );
    check(
        'a freeze is not terminal',
        !isTerminalEvent('card.frozen') && !isTerminalEvent('card.charged'),
    );
}

/* ── 5. Coverage ──────────────────────────────────────────────────── */

{
    // Guards against the test rotting: if CardEventType gains a member, the
    // compiler catches it in transitions.ts and this catches it here.
    const missing = EVENTS.filter((t) => {
        const touched = STATUSES.some((s) =>
            EVENT_STATUSES.some((es) => nextStatus(s, { type: t, status: es }) !== null),
        );
        // Every type is either a transition somewhere or ledgered. One that is
        // neither is an event nothing in the system reacts to at all.
        return !touched && !isLedgered(t);
    });

    check(
        'every event type either transitions or is ledgered',
        missing.length === 0,
        missing.join(', '),
    );
}

console.log(bad === 0 ? '\nall transitions hold' : `\n${bad} failed`);
process.exit(bad ? 1 : 0);