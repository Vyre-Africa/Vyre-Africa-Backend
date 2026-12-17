import 'dotenv/config';
/* eslint-disable no-console */
// Offline. Every assertion below mirrors something the live API returned.
import { toDisbursePayload, toPayoutStatus, toFeeString } from '../providers/kora/mapper';
import { PayoutError } from '../core/errors';
import type { PayoutRequest } from '../core/types';

declare const console: { log(...a: unknown[]): void };
declare const process: { exit(c?: number): never };

let pass = 0, fail = 0;
const ok = (name: string, cond: boolean, extra = '') => {
    cond ? pass++ : fail++;
    console.log(`${cond ? 'ok  ' : 'FAIL'} ${name}${cond ? '' : `  ${extra}`}`);
};
const eq = (name: string, got: unknown, want: unknown) =>
    ok(name, JSON.stringify(got) === JSON.stringify(want), `got=${JSON.stringify(got)} want=${JSON.stringify(want)}`);
const throws = (name: string, fn: () => unknown, expectIn?: string) => {
    try { fn(); ok(name, false, 'did not throw'); }
    catch (e) {
        const m = (e as Error).message;
        ok(name, e instanceof PayoutError && (!expectIn || m.includes(expectIn)), `message=${m}`);
    }
};

const customer = { name: 'Ada Obi', email: 'ada@example.com' };
const ngn = (over: Partial<PayoutRequest> = {}): PayoutRequest => ({
    reference: 'vyre-1', money: { amount: '5000.50', currency: 'NGN' },
    destination: { kind: 'bank', bank: '044', account: '0123456789' },
    customer, ...over,
});

// ── NGN: two fields, and nothing else ──
const p = toDisbursePayload(ngn()) as any;
eq('NGN type', p.destination.type, 'bank_account');
eq('NGN currency uppercased', p.destination.currency, 'NGN');
eq('NGN amount stays a STRING', p.destination.amount, '5000.50');
ok('NGN amount is not a number', typeof p.destination.amount === 'string');
eq('NGN bank block is exactly {bank,account}', Object.keys(p.destination.bank_account).sort(), ['account','bank']);
eq('NGN bank', p.destination.bank_account.bank, '044');
eq('NGN account', p.destination.bank_account.account, '0123456789');
ok('no narration key when absent', !('narration' in p.destination));

// NGN must NOT carry USD fields even if the caller supplies them.
const withExtras = toDisbursePayload(ngn({
    destination: { kind: 'bank', bank: '044', account: '0123456789',
        accountName: 'Ada Obi', routingNumber: '091271660',
        address: { country:'NG', state:'Lagos', city:'Lagos', zipCode:'100001', street:'1 Main', fullAddress:'1 Main, Lagos' } },
})) as any;
eq('NGN drops USD-only fields Kora would reject', Object.keys(withExtras.destination.bank_account).sort(), ['account','bank']);

// ── NGN accepts the 6-digit NIBSS code too ──
const nibss = toDisbursePayload(ngn({
    destination: { kind: 'bank', bank: '000014', account: '0123456789' },
})) as any;
eq('NIBSS code passes through', nibss.destination.bank_account.bank, '000014');

// ── mobile money: one field, no operator ──
const mm = toDisbursePayload(ngn({
    money: { amount: '50', currency: 'GHS' },
    // operator is REQUIRED on disburse (measured 17 Dec); without it Kora
    // answers 400 naming no field at all.
    destination: { kind: 'mobileMoney', mobileNumber: '233501234567', operator: 'mtn-gh' },
})) as any;
eq('momo type', mm.destination.type, 'mobile_money');
// Both of these asserted the OPPOSITE until 17 Dec, from a reading of the
// docs rather than a disburse. Kora requires the operator slug, and the
// number must be 12 characters with no plus — the two facts that several
// failed KES payouts established.
eq('momo block carries the number AND the operator',
   Object.keys(mm.destination.mobile_money).sort(), ['mobile_number', 'operator']);
eq('momo number is digits only, no plus',
   mm.destination.mobile_money.mobile_number, '233501234567');
eq('momo number is 12 characters',
   String(mm.destination.mobile_money.mobile_number).length, 12);
eq('momo operator is the slug, not the numeric code',
   mm.destination.mobile_money.operator, 'mtn-gh');

// ── crypto ──
const cr = toDisbursePayload(ngn({
    money: { amount: '100', currency: 'USDT' },
    destination: { kind: 'crypto', network: 'ETH', destinationAddress: '0xabc' },
})) as any;
eq('crypto type', cr.destination.type, 'crypto');
eq('crypto block', Object.keys(cr.destination.crypto).sort(), ['destination_address','network']);

// ── USD: refuses a partial payload rather than letting Kora 422 ──
throws('USD without the extra fields is refused', () => toDisbursePayload(ngn({
    money: { amount: '100', currency: 'USD' },
    destination: { kind: 'bank', bank: '091271660', account: '1234567890' },
})), 'US dollar transfer needs');

throws('USD without an address is refused', () => toDisbursePayload(ngn({
    money: { amount: '100', currency: 'USD' },
    destination: { kind: 'bank', bank: '091271660', account: '1234567890',
        accountName: 'Jane Doe', bankName: 'CHASE', beneficiaryType: 'individual',
        accountType: 'savings', accountNumberType: 'account_number',
        paymentMethod: 'AbaRouting', routingNumber: '091271660' },
})), "recipient's address");

const usd = toDisbursePayload(ngn({
    money: { amount: '100', currency: 'USD' },
    destination: { kind: 'bank', bank: '091271660', account: '1234567890',
        accountName: 'Jane Doe', bankName: 'CHASE', beneficiaryType: 'individual',
        accountType: 'savings', accountNumberType: 'account_number',
        paymentMethod: 'AbaRouting', routingNumber: '091271660',
        address: { country:'US', state:'California', city:'Los Angeles', zipCode:'90001', street:'123 Main St', fullAddress:'123 Main St, Los Angeles, CA 90001' } },
})) as any;
ok('USD address nests INSIDE bank_account', 'address_information' in usd.destination.bank_account);
ok('USD address is NOT a sibling of bank_account', !('address_information' in usd.destination));
eq('USD zip_code is snake_case', usd.destination.bank_account.address_information.zip_code, '90001');
ok('intermediary omitted when not supplied', !('intermediary_routing_number' in usd.destination.bank_account));

// ── Guards that stop a bad request locally ──
throws('empty reference', () => toDisbursePayload(ngn({ reference: '  ' })), 'reference is required');
throws('amount "abc"', () => toDisbursePayload(ngn({ money: { amount: 'abc', currency: 'NGN' } })), 'not a valid amount');
throws('amount zero', () => toDisbursePayload(ngn({ money: { amount: '0', currency: 'NGN' } })), 'greater than zero');
throws('negative amount', () => toDisbursePayload(ngn({ money: { amount: '-5', currency: 'NGN' } })), 'not a valid amount');
throws('amount with a comma', () => toDisbursePayload(ngn({ money: { amount: '1,000', currency: 'NGN' } })), 'not a valid amount');
throws('bad email', () => toDisbursePayload(ngn({ customer: { name: 'A', email: 'nope' } })), 'not a valid email');
throws('empty account', () => toDisbursePayload(ngn({ destination: { kind: 'bank', bank: '044', account: '' } })), 'account number is required');

// ── Status mapping ──
eq('processing',  toPayoutStatus('processing'), 'PROCESSING');
eq('success',     toPayoutStatus('success'), 'SUCCESS');
eq('successful',  toPayoutStatus('successful'), 'SUCCESS');
eq('failed',      toPayoutStatus('failed'), 'FAILED');
eq('reversed',    toPayoutStatus('reversed'), 'REVERSED');
eq('unknown word',toPayoutStatus('something_new'), 'UNKNOWN');
eq('undefined',   toPayoutStatus(undefined), 'UNKNOWN');
eq('mixed case',  toPayoutStatus('SUCCESS'), 'SUCCESS');

// ── Fees: a real zero must survive ──
eq('fee 0 (number)', toFeeString(0), '0.00');
eq('fee "0"',        toFeeString('0'), '0');
eq('fee 12.5',       toFeeString(12.5), '12.50');
eq('fee null',       toFeeString(null), null);
eq('fee absent',     toFeeString(undefined), null);
eq('fee "abc"',      toFeeString('abc'), null);
eq('fee NaN',        toFeeString(NaN), null);

console.log(`\n${pass} passed, ${fail} failed`);
if (fail) process.exit(1);
