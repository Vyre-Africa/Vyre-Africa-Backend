// src/payouts/providers/yellowcard/sender.ts
//
// Who Yellow Card is told is sending the money.
//
// ── The decision, and why it is a decision ───────────────────────────
//
// Yellow Card's `sender` is the originating party of a transaction, and
// their schema carries a travel-rule record: name, country, phone,
// address, dob, idNumber, idType. Two refusals on 2026-12-30 — first
// `missing phone in sender`, then `missing dob in sender` — made clear
// they expect it filled.
//
// That left two coherent answers, and only one of them is ours to pick:
//
//   AS THE CUSTOMER — each payout files the end user's KYC. Yellow Card
//   sees a different natural person every time, and Vyre is a conduit.
//
//   AS THE INSTITUTION — every payout is filed as Vyre Africa Ltd, with
//   businessName and businessId, which their schema provides for exactly
//   this. Yellow Card sees one counterparty and Vyre carries the
//   obligation for the customers behind it.
//
// Vyre's MLRO chose institution, so that is the default and the customer
// path is kept only for a deployment that needs it.
//
// ── What this file will not do ───────────────────────────────────────
//
// It will not invent the institution's details. A registration number
// guessed into a travel-rule record is a fabricated compliance fact
// submitted to a regulated counterparty, and it would be filed under
// Vyre's name. Every field comes from configuration, and a missing one
// refuses the payout rather than being filled with something plausible.

import { PayoutError } from '../../core/errors';
import type { PayoutCustomer } from '../../core/types';
import { toYcDob } from './mapper';

export type SenderMode = 'institution' | 'customer';

/**
 * Defaults to `institution`. An unrecognised value throws rather than
 * falling back: the two modes file different records with a regulated
 * counterparty, and a typo quietly choosing one is not a thing to allow.
 */
export function senderMode(raw?: string): SenderMode {
    const value = (raw ?? process.env.YELLOWCARD_SENDER_MODE ?? 'institution')
        .trim().toLowerCase();
    if (value === 'institution' || value === 'customer') return value;
    throw new PayoutError(
        'INVALID_REQUEST',
        `YELLOWCARD_SENDER_MODE is "${value}" — expected institution or customer.`,
        { detail: 'The two file different travel-rule records; neither is a safe default here.' },
    );
}

export interface YcSender {
    name: string;
    country: string;
    phone: string;
    email?: string;
    address?: string;
    dob?: string;
    idNumber?: string;
    idType?: string;
    businessName?: string;
    businessId?: string;
}

/**
 * The institution, from configuration.
 *
 * `businessId` is the registration number — Vyre's RC number — and it is
 * required rather than optional. An institutional sender with no
 * registration number is not an institution; it is a name, and filing a
 * name alone is what the businessId field exists to prevent.
 */
function institutionSender(): YcSender {
    const name = (process.env.YELLOWCARD_BUSINESS_NAME ?? '').trim();
    const businessId = (process.env.YELLOWCARD_BUSINESS_ID ?? '').trim();
    const country = (process.env.YELLOWCARD_BUSINESS_COUNTRY ?? '').trim().toUpperCase();
    const phone = (process.env.YELLOWCARD_BUSINESS_PHONE ?? '').trim();

    const missing = [
        !name && 'YELLOWCARD_BUSINESS_NAME',
        !businessId && 'YELLOWCARD_BUSINESS_ID',
        !country && 'YELLOWCARD_BUSINESS_COUNTRY',
        !phone && 'YELLOWCARD_BUSINESS_PHONE',
    ].filter(Boolean);

    if (missing.length) {
        throw new PayoutError(
            'INVALID_REQUEST',
            'Yellow Card is set to send as an institution, but the institution is not configured.',
            {
                detail:
                    `Missing: ${missing.join(', ')}. These are filed with a regulated ` +
                    `counterparty under Vyre's name and are not guessable — set them, or ` +
                    `set YELLOWCARD_SENDER_MODE=customer.`,
            },
        );
    }

    /**
     * ── What Yellow Card actually requires, measured ─────────────────
     *
     * Two sends on 2026-12-30 settled this, each costing one round trip:
     *
     *   businessName + businessId + name  → `missing dob in sender`
     *   businessName + businessId, no name → `missing name in sender`
     *
     * So businessName and businessId are ADDITIVE, not a mode switch.
     * Their validator wants the retail set — name, phone, dob — whatever
     * business fields accompany it, and there is no combination of the
     * documented fields that makes it stop asking.
     *
     * Which leaves a question this file cannot answer: a company has no
     * date of birth, so whose goes in a corporate filing? Either Yellow
     * Card enables institutional sending at the account level, or a
     * named representative's details belong here. That is a conversation
     * with Yellow Card, not a field to guess at — so the dob is
     * configured, and absent configuration this refuses with the whole
     * story rather than inventing a date.
     */
    /**
     * ── On the date of birth, deliberately absent ────────────────────
     *
     * Sandbox refuses an institutional send with `missing dob in sender`,
     * and removing `name` is refused with `missing name in sender`. So on
     * that host there is no shape that satisfies the validator without a
     * retail field.
     *
     * It is not supplied anyway. A company has no date of birth, and the
     * only one that could go here belongs to a natural person who is not
     * the sender — filing that against a corporate payment is a
     * misstatement to a regulated counterparty, not a workaround. Vyre's
     * MLRO's position is that dob is a retail field and the sandbox is
     * likely inconsistent with the documented institutional shape.
     *
     * So this builds what the documentation describes and lets the
     * sandbox refuse. If Yellow Card confirm a dob is genuinely required
     * on a corporate sender, that is a compliance decision with an
     * answer — whose — and it can be configured then.
     *
     * YELLOWCARD_BUSINESS_DOB exists as an escape hatch for a deployment
     * that has been told to send one. It is never defaulted.
     */
    const dob = (process.env.YELLOWCARD_BUSINESS_DOB ?? '').trim();

    return {
        /**
         * Required — measured as `missing name in sender` when omitted.
         * Carries the business name, so the filing reads consistently
         * with businessName rather than naming a person the account
         * holder has not nominated.
         */
        name,
        businessName: name,
        businessId,
        country,
        phone,
        ...(dob ? { dob: toYcDob(dob) } : {}),
        ...(process.env.YELLOWCARD_BUSINESS_EMAIL
            ? { email: process.env.YELLOWCARD_BUSINESS_EMAIL.trim() } : {}),
        ...(process.env.YELLOWCARD_BUSINESS_ADDRESS
            ? { address: process.env.YELLOWCARD_BUSINESS_ADDRESS.trim() } : {}),
    };
}

/**
 * ── Why there is no customer-sender path ─────────────────────────────
 *
 * There was one, and it was wrong.
 *
 * `PayoutRequest.customer` is the RECIPIENT. Kora maps it to
 * `destination.customer`, and payout.service fills it from
 * `recipientName(beneficiary, paymentDetail)` — the name on the account
 * being paid. Reading it as the sender would have filed the person
 * RECEIVING the money as the person sending it, which is a travel-rule
 * misstatement in the worst available direction and would have looked
 * entirely plausible in the request body.
 *
 * It never ran: Vyre files as an institution, so the sender has always
 * come from configuration. But it compiled, it was tested, and the tests
 * asserted the wrong thing confidently.
 *
 * A per-customer filing is still a coherent thing to want. It needs the
 * SENDER's identity threaded through PayoutRequest — which nothing
 * carries today — rather than borrowing a field that means something
 * else. So this refuses instead of guessing which person it has.
 */
function customerSender(_customer: PayoutCustomer, _payoutCountry: string): YcSender {
    throw new PayoutError(
        'INVALID_REQUEST',
        'Yellow Card cannot file a per-customer sender yet.',
        {
            detail:
                'YELLOWCARD_SENDER_MODE=customer is not supported: PayoutRequest.customer is ' +
                'the RECIPIENT, so using it as the sender would file the payee as the payer. ' +
                'Filing per customer needs the sender\'s own identity on the request. Use ' +
                'institution mode.',
        },
    );
}

export function buildSender(
    customer: PayoutCustomer,
    payoutCountry: string,
    mode: SenderMode = senderMode(),
): YcSender {
    return mode === 'institution'
        ? institutionSender()
        : customerSender(customer, payoutCountry);
}
