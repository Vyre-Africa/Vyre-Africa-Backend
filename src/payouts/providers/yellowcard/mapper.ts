// src/payouts/providers/yellowcard/mapper.ts
//
// Our shapes → Yellow Card's, and their status → ours.
//
// Everything here is from their OpenAPI documents. Nothing has been
// measured against a live send yet, and the places most likely to differ
// are marked so the first probe run settles them rather than being worked
// around.

import type {
    PayoutRequest, PayoutStatus, Money,
} from '../../core/types';
import { PayoutError } from '../../core/errors';
import { CURRENCIES } from '../../core/currencies';

/* ═══════════════════════════════════════════════════════════════════════
   Country
   ═══════════════════════════════════════════════════════════════════════ */

/**
 * Yellow Card requires a country on every send — it is in their required
 * list, not optional — so one has to be produced for every payout, not
 * only for the multi-country currencies.
 *
 * A currency whose registry entry names ONE country answers for itself.
 * Where it names several, the request must say, and a request that does
 * not is a caller bug worth naming precisely: "XOF needs a country" is
 * fixable, "invalid request" is not.
 */
export function countryFor(req: PayoutRequest): string {
    const named = req.country?.trim().toUpperCase();
    if (named) return named;

    const code = req.money.currency.toUpperCase();
    const known = (CURRENCIES as any)[code]?.countries as string[] | undefined;

    if (known?.length === 1) return known[0].toUpperCase();

    if (known && known.length > 1) {
        throw new PayoutError(
            'INVALID_REQUEST',
            `${code} is used in several countries — the payout must say which.`,
            { detail: `${code} countries: ${known.join(', ')}. Set request.country.` },
        );
    }

    throw new PayoutError(
        'INVALID_REQUEST',
        `No country is known for ${code}.`,
        { detail: `${code} has no countries[] in currencies.ts and the request named none.` },
    );
}

/* ═══════════════════════════════════════════════════════════════════════
   Amounts
   ═══════════════════════════════════════════════════════════════════════ */

/**
 * `localAmount`, never `amount`.
 *
 * USD is Yellow Card's base currency: `amount` means USD and
 * `localAmount` means the channel's currency. Our Money.currency is always
 * the DESTINATION's currency — a NGN payout carries NGN — so sending it as
 * `amount` would be read as dollars and pay out roughly 1600× too much.
 *
 * The documents are explicit that exactly one of the two may be supplied,
 * so this sends one.
 */
export function amountFields(money: Money): { localAmount: number } {
    const n = Number(money.amount);
    if (!Number.isFinite(n) || n <= 0) {
        throw new PayoutError('INVALID_REQUEST', `Amount "${money.amount}" is not payable.`, {
            detail: 'Must be a positive finite number.',
        });
    }
    return { localAmount: n };
}

/* ═══════════════════════════════════════════════════════════════════════
   Date of birth
   ═══════════════════════════════════════════════════════════════════════ */

/**
 * ISO `1990-05-14` → Yellow Card's `05/14/1990`.
 *
 * Their format is MM/DD/YYYY — American order — and the example in their
 * schema is `05/14/1990`, which is the 14th of May. Every corridor this
 * serves writes dates DD/MM/YYYY, so a date of birth passed through
 * unconverted is either refused or, worse, accepted as a different date:
 * 05/06/1990 is June 5th to them and the 5th of June to nobody here.
 *
 * Only ISO is accepted as input. A slashed string is REJECTED rather than
 * parsed, because `05/06/1990` cannot be told apart from itself — there is
 * no way to know which half is the month, and guessing produces a
 * travel-rule record with the wrong date of birth on it.
 */
export function toYcDob(iso: string): string {
    const value = iso.trim();
    const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);

    if (!match) {
        throw new PayoutError(
            'INVALID_REQUEST',
            'Date of birth must be ISO format (YYYY-MM-DD).',
            {
                detail:
                    `Got "${value}". A slashed date is refused on purpose: 05/06/1990 could ` +
                    `be May 6th or June 5th, and Yellow Card wants MM/DD/YYYY while every ` +
                    `corridor here writes DD/MM/YYYY.`,
            },
        );
    }

    const [, year, month, day] = match;

    // A real date, not merely a well-shaped string: 2000-02-31 matches the
    // pattern and is not a day.
    const asDate = new Date(`${year}-${month}-${day}T00:00:00Z`);
    if (
        Number.isNaN(asDate.getTime()) ||
        asDate.getUTCFullYear() !== Number(year) ||
        asDate.getUTCMonth() + 1 !== Number(month) ||
        asDate.getUTCDate() !== Number(day)
    ) {
        throw new PayoutError('INVALID_REQUEST', `"${value}" is not a real date.`, {
            detail: 'The shape is right but the day does not exist.',
        });
    }

    return `${month}/${day}/${year}`;
}

/* ═══════════════════════════════════════════════════════════════════════
   Reason
   ═══════════════════════════════════════════════════════════════════════ */

/**
 * `reason` is REQUIRED and is a closed enum — not free text. A narration
 * that happens to read like a sentence would be rejected, so the
 * narration goes to `reference` (which is free text, Nigeria only) and
 * this is chosen from their list.
 *
 * `other` is the honest default: we do not collect a purpose from the
 * user, and picking a specific one would be inventing a fact about their
 * payment on a field that reaches a regulated counterparty.
 */
export type YcReason =
    | 'gift' | 'bills' | 'groceries' | 'travel' | 'health'
    | 'entertainment' | 'housing' | 'school-fees' | 'other';

export function reasonFor(_req: PayoutRequest): YcReason {
    return 'other';
}

/* ═══════════════════════════════════════════════════════════════════════
   Status
   ═══════════════════════════════════════════════════════════════════════ */

/**
 * Their 29 states → our five.
 *
 * The documented send flow is
 *   created → pending_approval → processing → pending_liquidity →
 *   pending_provider → complete
 *
 * Everything not listed below as terminal is PROCESSING, and that default
 * is deliberate: a state this map has never seen is far more likely to be
 * a new waypoint than a new way of succeeding, and calling an unknown
 * state SUCCESS would credit a payout that has not landed.
 *
 * `pending_approval` is PROCESSING rather than an error even though it
 * means "stuck until someone accepts". We send forceAccept: true, so
 * seeing it would mean that flag did not take — which the adapter warns
 * about separately rather than hiding inside a status.
 */
const TERMINAL_SUCCESS = new Set(['complete', 'settlement_complete']);

const TERMINAL_FAILURE = new Set([
    'expired', 'failed', 'denied', 'cancelled', 'rejected',
    'refund_failed', 'settlement_failed',
]);

/** Money that reached the customer and came back. Not the same as failing. */
const REVERSED = new Set(['refunded']);

export function toPayoutStatus(raw: string | undefined): PayoutStatus {
    const s = String(raw ?? '').trim().toLowerCase();
    if (!s) return 'UNKNOWN';
    if (TERMINAL_SUCCESS.has(s)) return 'SUCCESS';
    if (TERMINAL_FAILURE.has(s)) return 'FAILED';
    if (REVERSED.has(s)) return 'REVERSED';
    return 'PROCESSING';
}

/**
 * Whether a status can still change.
 *
 * A poller that keeps asking about a `complete` payment is noise; one that
 * stops asking about `pending_provider` loses the answer.
 */
export function isTerminal(raw: string | undefined): boolean {
    const s = String(raw ?? '').trim().toLowerCase();
    return TERMINAL_SUCCESS.has(s) || TERMINAL_FAILURE.has(s) || REVERSED.has(s);
}

/* ═══════════════════════════════════════════════════════════════════════
   Fees
   ═══════════════════════════════════════════════════════════════════════ */

/**
 * What the payout cost US, in the local currency.
 *
 * Three fees are returned separately — service, network and partner — and
 * they are different things: partnerFee is OUR markup, which is revenue,
 * not cost. Summing all three would overstate the cost by our own margin.
 *
 * Returns null rather than "0" when nothing is present: a fee we were not
 * told is not a fee of zero, and recording zero makes a reconciliation
 * look balanced when it has simply lost a number.
 */
export function feeFrom(send: any): string | null {
    const service = send?.serviceFeeAmountLocal;
    const network = send?.networkFeeAmountLocal;

    if (service === undefined && network === undefined) return null;

    const total = Number(service ?? 0) + Number(network ?? 0);
    return Number.isFinite(total) ? String(total) : null;
}

/* ═══════════════════════════════════════════════════════════════════════
   The send body
   ═══════════════════════════════════════════════════════════════════════ */

export interface YcDestinationInput {
    /** From GET /networks — required for momo, and for bank where known. */
    networkId?: string;
    /** Their bank/network code, e.g. FIRSTBANK. */
    accountBank?: string;
    /** Resolved beforehand where the corridor supports it. */
    accountName?: string;
}

export interface BuildSendOptions {
    /** Settled per payout by settlement.ts. */
    directSettlement: boolean;
    /** Looked up by the adapter from /networks. */
    destination?: YcDestinationInput;
    /** For a crypto-settled send. */
    coin?: string;
    network?: string;
}

export function toSendBody(req: PayoutRequest, opts: BuildSendOptions): Record<string, unknown> {
    const country = countryFor(req);
    const dest = req.destination;

    if (dest.kind === 'crypto') {
        throw new PayoutError(
            'INVALID_DESTINATION',
            'Yellow Card pays out to banks and mobile money, not to crypto addresses.',
            { detail: 'A crypto destination should never have been routed here.' },
        );
    }

    /**
     * `accountNumber` carries the MSISDN for momo — their field, their
     * naming. There is no separate phone field on the destination for a
     * mobile-money payout, and putting the number in `phoneNumber` instead
     * would send a payout with no account to credit.
     */
    const accountNumber = dest.kind === 'bank' ? dest.account : dest.mobileNumber;
    const accountType = dest.kind === 'bank' ? 'bank' : 'momo';

    /**
     * The recipient's name, which Yellow Card requires.
     *
     * Measured 2026-12-30: a KE momo send was refused with
     * `missing required properties (["accountName"])`. Their schema calls
     * the field conditional — "required fields vary by payout rail and
     * country" — so rather than guess which corridors want it, it is
     * required for all of them. Every real payout has one: the
     * beneficiary flow collects a verified recipient before a transfer
     * can be confirmed.
     *
     * Refused HERE, before the request is built, because this can name
     * the field and the corridor while Yellow Card's 400 arrives after a
     * round trip and reads as a malformed body.
     *
     * One risk worth stating: their errorCode enum includes NAME_MISMATCH,
     * so a name that disagrees with the account on file can fail the
     * payout. The name passed must be the RESOLVED one where the corridor
     * resolves, not whatever a customer typed.
     */
    const accountName =
        (opts.destination?.accountName ?? (dest as any).accountName ?? '').trim();

    if (!accountName) {
        throw new PayoutError(
            'INVALID_DESTINATION',
            'Yellow Card needs the name on the receiving account.',
            {
                detail:
                    `A ${accountType} payout to ${req.money.currency.toUpperCase()} requires ` +
                    `accountName. Use the resolved beneficiary name, not a typed one — a ` +
                    `mismatch is refused as NAME_MISMATCH.`,
            },
        );
    }

    if (accountType === 'momo' && !opts.destination?.networkId) {
        throw new PayoutError(
            'INVALID_DESTINATION',
            'A mobile-money payout needs the operator resolved first.',
            { detail: 'networkId is required for momo; look it up via GET /business/networks.' },
        );
    }

    /**
     * Yellow Card refuses a send with no sender phone. Checked here so the
     * error names the field, rather than arriving as a validation error
     * after a round trip.
     */
    const senderPhone = (req.customer.phone ?? '').trim();
    const senderDob = (req.customer.dob ?? '').trim();

    if (!senderDob) {
        throw new PayoutError(
            'INVALID_REQUEST',
            'Yellow Card needs the sender\'s date of birth.',
            {
                detail:
                    'customer.dob is required, as ISO YYYY-MM-DD. Yellow Card refuses with ' +
                    '"missing dob in sender". It forms part of their travel-rule record.',
            },
        );
    }

    if (!senderPhone) {
        throw new PayoutError(
            'INVALID_REQUEST',
            'Yellow Card needs the sender\'s phone number.',
            {
                detail:
                    'customer.phone is required, in international format (+234…). ' +
                    'Yellow Card refuses with "missing phone in sender".',
            },
        );
    }

    const body: Record<string, unknown> = {
        sequenceId: req.reference,
        channelType: accountType,
        country,
        currency: req.money.currency.toUpperCase(),
        reason: reasonFor(req),
        ...amountFields(req.money),

        /**
         * Without this the payment is created in `pending_approval` and
         * waits for a second call. A payout that silently stays pending is
         * a failure mode this project has already paid for once.
         */
        forceAccept: true,

        directSettlement: opts.directSettlement,

        /**
         * The originating party.
         *
         * `phone` is required — measured as `missing phone in sender` on
         * 2026-12-30 — and is checked above so the refusal names it.
         *
         * `country` here is the PAYOUT's country, which is very likely
         * wrong for a cross-border remittance: a Nigerian sending to a
         * Kenyan wallet is in NG, not KE. It stands only because nothing
         * upstream carries the sender's own country yet, and it is called
         * out rather than left to look deliberate — this field feeds
         * travel-rule reporting at a regulated counterparty.
         */
        sender: {
            name: req.customer.name,
            email: req.customer.email,
            phone: senderPhone,
            dob: toYcDob(senderDob),

            /**
             * The SENDER's country, falling back to the payout's.
             *
             * The fallback is wrong for every cross-border payment — a
             * Nigerian sending to an M-PESA wallet is in NG, not KE — and
             * it stands only so a payout is not blocked on a field no
             * caller fills yet. It feeds travel-rule reporting at a
             * regulated counterparty, so it is worth filling properly.
             */
            country: (req.customer.country ?? country).toUpperCase(),

            // Passed through when known. Yellow Card has not yet refused a
            // send for any of these, so none is required here — if one
            // starts being asked for, it joins the checks above.
            ...(req.customer.address ? { address: req.customer.address } : {}),
            ...(req.customer.idNumber ? { idNumber: req.customer.idNumber } : {}),
            ...(req.customer.idType ? { idType: req.customer.idType } : {}),
        },

        destination: {
            accountNumber,
            accountType,
            country,
            ...(opts.destination?.networkId ? { networkId: opts.destination.networkId } : {}),
            ...(opts.destination?.accountBank ? { accountBank: opts.destination.accountBank } : {}),
            accountName,
        },
    };

    /**
     * `reference` is the payout narration and is documented as Nigeria
     * only. Sent only for NGN: a field a corridor does not accept is a
     * validation failure, and losing a whole payout to a narration would
     * be a poor trade.
     */
    if (req.narration && body.currency === 'NGN') {
        body.reference = req.narration;
    }

    if (opts.directSettlement) {
        if (!opts.coin || !opts.network) {
            throw new PayoutError(
                'INVALID_REQUEST',
                'A crypto-settled payout needs a coin and network.',
                { detail: 'directSettlement: true requires coin and network on the request.' },
            );
        }
        body.coin = opts.coin;
        body.network = opts.network;
    }

    return body;
}
