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
    const dob = (process.env.YELLOWCARD_BUSINESS_DOB ?? '').trim();

    if (!dob) {
        throw new PayoutError(
            'INVALID_REQUEST',
            'Yellow Card requires a date of birth on the sender, which an institution has not.',
            {
                detail:
                    'Measured: with businessName and businessId set, a send is still refused ' +
                    'for "missing dob in sender"; removing name is refused for "missing name ' +
                    'in sender". Their validator wants the retail set regardless. Either ask ' +
                    'Yellow Card to enable institutional sending on the account, or set ' +
                    'YELLOWCARD_BUSINESS_DOB to the authorised representative\'s date of ' +
                    'birth (ISO YYYY-MM-DD) — a compliance decision, not a default.',
            },
        );
    }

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
        dob: toYcDob(dob),
        ...(process.env.YELLOWCARD_BUSINESS_EMAIL
            ? { email: process.env.YELLOWCARD_BUSINESS_EMAIL.trim() } : {}),
        ...(process.env.YELLOWCARD_BUSINESS_ADDRESS
            ? { address: process.env.YELLOWCARD_BUSINESS_ADDRESS.trim() } : {}),
    };
}

/**
 * The end user, for a deployment filing per-customer.
 *
 * `dob` is required here and absent above: a company does not have one,
 * and Yellow Card's refusal for a missing dob came from a sender carrying
 * no business fields at all. Whether they still want one alongside a
 * businessId is unmeasured — if they do, it joins the institution path
 * and the question of WHOSE becomes a real one.
 */
function customerSender(customer: PayoutCustomer, payoutCountry: string): YcSender {
    const phone = (customer.phone ?? '').trim();
    const dob = (customer.dob ?? '').trim();

    if (!phone) {
        throw new PayoutError('INVALID_REQUEST', 'Yellow Card needs the sender\'s phone number.', {
            detail: 'customer.phone is required in international format (+234…). ' +
                'Yellow Card refuses with "missing phone in sender".',
        });
    }

    if (!dob) {
        throw new PayoutError('INVALID_REQUEST', 'Yellow Card needs the sender\'s date of birth.', {
            detail: 'customer.dob is required, as ISO YYYY-MM-DD. Yellow Card refuses with ' +
                '"missing dob in sender". It forms part of their travel-rule record.',
        });
    }

    return {
        name: customer.name,
        email: customer.email,
        phone,
        dob: toYcDob(dob),
        /**
         * The sender's own country, falling back to the payout's — which
         * is wrong for every cross-border payment and is why a caller
         * should set it. A Nigerian paying an M-PESA wallet is in NG.
         */
        country: (customer.country ?? payoutCountry).toUpperCase(),
        ...(customer.address ? { address: customer.address } : {}),
        ...(customer.idNumber ? { idNumber: customer.idNumber } : {}),
        ...(customer.idType ? { idType: customer.idType } : {}),
    };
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
