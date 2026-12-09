/* eslint-disable no-console */
// src/cards/scripts/kora-events.test.ts
//
// Every documented Kora webhook sample, pushed through the normaliser. No
// network, no key, no database — runs in CI in under a second.
//
//   npx ts-node src/cards/scripts/kora-events.test.ts
//
// Worth having because webhooks are the part that cannot be exercised on
// demand: there is no way to make a merchant settle an authorisation, or to
// age a card until it expires, in order to see what arrives.
//
// Two of these samples are the inconsistent ones. Kora's own documentation
// emits `card.expired` and `card.active` without the `issuing.` prefix that
// every list uses, and `card.active` appears in no list at all — so those
// two rows are the regression test for the prefix-stripping in events.ts.

import { parseKoraWebhook, koraBalanceAfter } from '../providers/kora/events';

declare const process: { exit(code?: number): never };
const S = {
  created: { event:'issuing.card_creation.success', data:{ reference:'w1', card_reference:'c1', type:'virtual', currency:'USD', holder_name:'John Doe', brand:'visa', expiry_month:'09', expiry_year:'25', first_six:'111111', last_four:'6777', status:'active', date:'2000-11-11T10:00:00' } },
  funded:  { event:'issuing.card_funding.success', data:{ reference:'w2', card_reference:'c1', transaction_reference:'TX-1', amount:100, fee:0.005, currency:'USD', status:'success', type:'card_funding', card_balance:1005.23, date:'2000-11-11T10:00:00' } },
  withdrew:{ event:'issuing.card_withdrawal.success', data:{ reference:'w3', card_reference:'c1', transaction_reference:'TX-2', amount:9, fee:1, currency:'USD', status:'success', card_balance:996.23, date:'2000-11-11T10:00:00' } },
  settled: { event:'issuing.card_authorization.settled', data:{ reference:'w4', card_reference:'c1', transaction_reference:'TX-3', amount:89, currency:'USD', card_acceptor_name:'Viola stores', card_acceptor_country:'NG', card_balance:253, status:'settled', type:'card_transaction', date:'2000-11-11T10:00:00' } },
  suspended:{ event:'issuing.card_suspension.success', data:{ reference:'w5', card_reference:'c1', status:'suspended', date:'2000-11-11T10:00:00' } },
  activated:{ event:'issuing.card_activation.success', data:{ reference:'w6', card_reference:'c1', status:'active', date:'2000-11-11T10:00:00' } },
  terminated:{ event:'issuing.card_termination.success', data:{ reference:'w7', card_reference:'c1', status:'success', date:'2000-11-11T10:00:00' } },
  // the two inconsistent forms from their own samples
  expiredBare:{ event:'card.expired', data:{ reference:'w8', card_reference:'c1', status:'expired', date:'2000-11-11T10:00:00' } },
  activeBare:{ event:'card.active', data:{ reference:'w9', card_reference:'c1', transaction_reference:'TX-4', amount:89, currency:'USD', card_balance:253, status:'success', date:'2000-11-11T10:00:00' } },
  chargeback:{ event:'issuing.chargeback.success', data:{ reference:'w10', card_reference:'c1', amount:50, currency:'USD', status:'success', date:'2000-11-11T10:00:00' } },
};
let bad = 0;
const want: Array<[keyof typeof S, string]> = [
  ['created','card.issued'], ['funded','card.funded'], ['withdrew','card.withdrawn'],
  ['settled','card.charged'], ['suspended','card.frozen'], ['activated','card.unfrozen'],
  ['terminated','card.terminated'], ['expiredBare','card.expired'], ['activeBare','card.unfrozen'],
  ['chargeback','card.chargeback'],
];
for (const [k, t] of want) {
  const e = parseKoraWebhook(S[k]);
  const ok = e?.type === t;
  if (!ok) bad++;
  console.log(`${ok?'PASS':'FAIL'}  ${String(k).padEnd(12)} -> ${e?.type ?? 'null'}  (want ${t})`);
}
const f = parseKoraWebhook(S.funded)!;
console.log(`${f.amount?.amount==='100'?'PASS':'FAIL'}  amount is a decimal string: ${f.amount?.amount}`);
console.log(`${koraBalanceAfter(S.funded)==='1005.23'?'PASS':'FAIL'}  card_balance surfaced: ${koraBalanceAfter(S.funded)}`);
console.log(`${parseKoraWebhook(S.settled)?.description==='Viola stores'?'PASS':'FAIL'}  merchant name as description`);
console.log(`${parseKoraWebhook({event:'issuing.unknown.thing',data:{card_reference:'c1'}})===null?'PASS':'FAIL'}  unknown event -> null`);
console.log(`${parseKoraWebhook(null)===null?'PASS':'FAIL'}  null body -> null`);
console.log(bad===0 ? '\nall mapped' : `\n${bad} failed`);
process.exit(bad?1:0);