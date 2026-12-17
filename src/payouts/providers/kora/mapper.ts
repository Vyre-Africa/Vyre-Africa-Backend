// src/payouts/providers/kora/mapper.ts
//
// PayoutRequest -> Kora's disburse payload. Pure functions, no network.
//
// ── Every field here was measured, none was read off a document ─────
//
// Probed against the live API on 2 Dec 2026. The reason for the discipline:
// on the card integration their published field table was wrong about at
// least six things, and twice a green test suite of mine encoded the
// documentation while the live API refused the exact payload it asserted.
//
// The measurements, in full:
//
//   reference            non-empty, else "reference is not allowed to be
//                        empty". Also the idempotency key — 409 on reuse.
//
//   destination.amount   a number OR a numeric string. The control case
//                        proved it is validated: "abc" -> "must be a
//                        number", while "9516251" passed. So the decimal
//                        string goes to the wire unconverted.
//
//   destination.type     bank_account | crypto | mobile_money. snake_case
//                        only — momo, mobile-money and mobilemoney were all
//                        refused as "not a valid option".
//
//   destination.currency gates the destination sub-schema. With an invalid
//                        currency every conditional field reads "is not
//                        allowed", which is why the first probe learned
//                        nothing about any real corridor.
//
//   bank, NGN            { bank, account }. Nothing else. No address, no
//                        account_name, no names.
//   bank, USD            account, account_name, bank_name,
//                        beneficiary_type, account_type,
//                        account_number_type, routing_number,
//                        intermediary_routing_number, address_information,
//                        payment_method.
//   mobile_money         { mobile_number }. No operator field at all.
//   crypto               { network, destination_address }. Refuses GHS, so
//                        the currency must be a crypto one.
//
// ── No FX ───────────────────────────────────────────────────────────
//
// There is no from_currency, source_currency, fx or quote field on
// disburse. `currency` is the destination's, Kora debits the matching pot,
// so the payout spends the pot in the destination currency. Kora's
// conversion is a SEPARATE operation that refills that pot beforehand, and
// nothing in this file is involved in it.

import { PayoutError } from '../../core/errors';
import type {
    BankDestination,
    CryptoDestination,
    MobileMoneyDestination,
    PayoutRequest,
} from '../../core/types';

/* ═══════════════════════════════════════════════════════════════════════
   Validation
   ═══════════════════════════════════════════════════════════════════════ */

/** A decimal string with no sign, exponent or separators. */
const AMOUNT = /^\d+(\.\d{1,8})?$/;

/**
 * Deliberately simple.
 *
 * Kora validates the format itself and answers "must be a valid email", so
 * this is not the authority — it exists to turn a caller's mistake into a
 * local error instead of a round trip. A stricter regex would reject
 * addresses that are legal and that Kora accepts, which is a worse failure
 * than being slightly permissive.
 */
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function reject(message: string): never {
    throw new PayoutError('INVALID_REQUEST', message);
}

/**
 * The fields USD cannot go without.
 *
 * Checked here rather than discovered at the API, because the alternative
 * is sending a payload known to be incomplete and reading the refusal — and
 * each of those costs a round trip on a money endpoint to learn something
 * already knowable.
 *
 * `intermediaryRoutingNumber` is NOT in this list. Kora named it required
 * when the bank_account block was empty, but their docs scope it to
 * BicSwift and an empty block cannot evaluate that condition. Requiring it
 * for AbaRouting on that evidence would block payouts that should work. It
 * is sent when supplied and left out otherwise; the first real AbaRouting
 * payout settles the rule.
 */
const USD_BANK_FIELDS: Array<[keyof BankDestination, string]> = [
    ['accountName', 'the name on the account'],
    ['bankName', "the bank's name"],
    ['beneficiaryType', 'whether the recipient is an individual or a business'],
    ['accountType', 'whether the account is savings or checking'],
    ['accountNumberType', 'whether the number is an account number or an IBAN'],
    ['paymentMethod', 'the payment method (AbaRouting or BicSwift)'],
    ['routingNumber', 'the routing number'],
];

const ADDRESS_FIELDS: Array<[keyof NonNullable<BankDestination['address']>, string]> = [
    ['country', 'country'],
    ['state', 'state or region'],
    ['city', 'city'],
    ['zipCode', 'postal code'],
    ['street', 'street'],
    ['fullAddress', 'full address on one line'],
];

/* ═══════════════════════════════════════════════════════════════════════
   Destination blocks
   ═══════════════════════════════════════════════════════════════════════ */

function bankBlock(d: BankDestination, currency: string): Record<string, unknown> {
    if (!d.bank.trim()) reject('The bank code is required.');
    if (!d.account.trim()) reject('The account number is required.');

    /**
     * ── Branching on currency, not on what happens to be present ─────
     *
     * The NGN sub-schema has no place for account_name, routing_number or
     * an address, and Kora rejects them as "not allowed" rather than
     * ignoring them. So sending whatever the caller supplied would turn a
     * harmless extra field into a 422.
     *
     * The split is on currency because that is what Kora gates on. Any
     * currency other than USD is treated as a local rail until one is
     * measured to need more — which is the conservative direction: a local
     * rail refusing an unexpected field fails loudly at integration time,
     * where a missing field fails on a real transfer.
     */
    if (currency.toUpperCase() !== 'USD') {
        return { bank: d.bank.trim(), account: d.account.trim() };
    }

    const missing: string[] = [];
    for (const [field, label] of USD_BANK_FIELDS) {
        if (!d[field]) missing.push(label);
    }

    if (!d.address) {
        missing.push("the recipient's address");
    } else {
        for (const [field, label] of ADDRESS_FIELDS) {
            if (!d.address[field]?.trim()) missing.push(label);
        }
    }

    if (missing.length) {
        reject(`A US dollar transfer needs ${missing.join(', ')}.`);
    }

    const a = d.address!;

    return {
        bank: d.routingNumber,
        account: d.account.trim(),
        account_name: d.accountName,
        bank_name: d.bankName,
        beneficiary_type: d.beneficiaryType,
        account_type: d.accountType,
        account_number_type: d.accountNumberType,
        payment_method: d.paymentMethod,
        routing_number: d.routingNumber,
        // Nested INSIDE bank_account. Their field table lists it a level up
        // and their own sample nests it; the API agreed with the sample —
        // `destination.address_information` came back "is not allowed".
        address_information: {
            country: a.country,
            state: a.state,
            city: a.city,
            zip_code: a.zipCode,
            street: a.street,
            full_address: a.fullAddress,
        },
        // Only when supplied — see the note on USD_BANK_FIELDS.
        ...(d.intermediaryRoutingNumber
            ? { intermediary_routing_number: d.intermediaryRoutingNumber }
            : {}),
    };
}

function mobileMoneyBlock(d: MobileMoneyDestination): Record<string, unknown> {
    const number = d.mobileNumber.trim();
    if (!number) reject('The mobile number is required.');

    /**
     * MEASURED 17 Dec, on real KES disburses:
     *
     *   mobile_number — exactly 12 characters, digits only. Kora:
     *     "should only be 12 characters, no less, no more". The leading
     *     plus makes it 13 and is stripped by the caller.
     *
     *   operator — REQUIRED, and the one thing that was missing. Kora's
     *     payout documentation: "you need to input the mobile money
     *     operator slug of the transaction in the mobile_money.operator
     *     field." Omitting it gives 400 "One or more fields are invalid"
     *     naming NO field, which looks structural and is not.
     *
     * This is the opposite of Nuvion, which took E.164 WITH the plus. Two
     * providers, two formats, one stored value — each is given what it
     * asks for at the point of the call.
     */
    const operator = d.operator?.trim();
    if (!operator) {
        reject(
            'A mobile money operator is required. Kora needs the operator slug '
            + '(safaricom-ke, mtn-gh and so on) and refuses the payout without it.',
        );
    }

    return { mobile_number: number, operator };
}

function cryptoBlock(d: CryptoDestination): Record<string, unknown> {
    if (!d.network.trim()) reject('The crypto network is required.');
    if (!d.destinationAddress.trim()) reject('The destination address is required.');

    return {
        network: d.network.trim(),
        destination_address: d.destinationAddress.trim(),
    };
}

/* ═══════════════════════════════════════════════════════════════════════
   The payload
   ═══════════════════════════════════════════════════════════════════════ */

const TYPE_FOR = {
    bank: 'bank_account',
    mobileMoney: 'mobile_money',
    crypto: 'crypto',
} as const;

/**
 * Builds the disburse body. Throws PayoutError rather than returning a
 * partial payload: a request that cannot be satisfied should not reach the
 * network, and INVALID_REQUEST is not retryable.
 */
export function toDisbursePayload(req: PayoutRequest): Record<string, unknown> {
    if (!req.reference.trim()) {
        reject('A payout reference is required.');
    }

    if (!AMOUNT.test(req.money.amount)) {
        reject(`"${req.money.amount}" is not a valid amount.`);
    }

    if (Number(req.money.amount) <= 0) {
        reject('The amount must be greater than zero.');
    }

    if (!req.customer.name.trim()) reject("The recipient's name is required.");
    if (!EMAIL.test(req.customer.email)) {
        reject(`"${req.customer.email}" is not a valid email address.`);
    }

    const currency = req.money.currency.toUpperCase();
    const d = req.destination;

    let block: Record<string, unknown>;
    switch (d.kind) {
        case 'bank':
            block = bankBlock(d, currency);
            break;
        case 'mobileMoney':
            block = mobileMoneyBlock(d);
            break;
        case 'crypto':
            block = cryptoBlock(d);
            break;
    }

    /**
     * The amount goes out as the STRING it arrived as.
     *
     * Measured: a numeric string is accepted and "abc" is refused with
     * "must be a number", so Kora coerces. That keeps Money.amount a
     * decimal string from the database to the wire with no float anywhere in
     * this codebase — which is the whole point of it being a string.
     */
    return {
        reference: req.reference.trim(),
        destination: {
            type: TYPE_FOR[d.kind],
            currency,
            amount: req.money.amount,
            ...(req.narration ? { narration: req.narration } : {}),
            customer: {
                name: req.customer.name.trim(),
                email: req.customer.email.trim(),
            },
            [TYPE_FOR[d.kind]]: block,
        },
    };
}

/* ═══════════════════════════════════════════════════════════════════════
   Reading the answer back
   ═══════════════════════════════════════════════════════════════════════ */

/**
 * Kora's transaction statuses, mapped to ours.
 *
 * `processing` is the one that matters: their docs say a transfer is
 * processing on initiation and becomes success or failed later. So nothing
 * is settled at creation and a PROCESSING result must not be shown to a
 * user as sent.
 *
 * An unrecognised value maps to UNKNOWN rather than being forced into one
 * of the others. Guessing SUCCESS would be the worst available default and
 * guessing FAILED would release funds that may yet move.
 */
export function toPayoutStatus(raw: unknown): 'PROCESSING' | 'SUCCESS' | 'FAILED' | 'REVERSED' | 'UNKNOWN' {
    const v = String(raw ?? '').trim().toLowerCase();

    if (v === 'processing' || v === 'pending') return 'PROCESSING';
    if (v === 'success' || v === 'successful' || v === 'completed') return 'SUCCESS';
    if (v === 'failed' || v === 'declined' || v === 'cancelled') return 'FAILED';
    if (v === 'reversed' || v === 'refunded') return 'REVERSED';

    return 'UNKNOWN';
}

/** A fee as a decimal string, or null. Never NaN. */
export function toFeeString(raw: unknown): string | null {
    if (typeof raw === 'number' && Number.isFinite(raw)) return raw.toFixed(2);
    if (typeof raw === 'string' && raw.trim() !== '' && Number.isFinite(Number(raw))) {
        return raw.trim();
    }
    /**
     * A zero fee is real and must survive.
     *
     * The Nuvion client carried this exact bug: a truthy check turned a
     * genuine fee of 0 into undefined, and a book transfer measured on
     * 8 Oct charged exactly 0. The checks above test for finiteness, not
     * truthiness, so 0 and "0" both come through.
     */
    return null;
}
