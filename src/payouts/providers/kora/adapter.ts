// src/payouts/providers/kora/adapter.ts
//
// Kora, behind the port. The only file that knows both vocabularies.
//
// ── Capabilities are claims, and each one below cites its evidence ───
//
// Measured against the live API between 30 Nov and 2 Dec. Where something
// was validated but never carried money, it is in `supports` and NOT in
// `proven`, because those are different degrees of confidence and the first
// real payout through an unproven corridor should not be a discovery.

import { corridor, type PayoutBank, type PayoutCapabilities, type PayoutProvider, type ResolvedAccount, type ResolvedMobileMoney } from '../../core/port';
import type { PayoutRequest, PayoutResult } from '../../core/types';
import type { ConversionQuote, ConversionResult } from '../../core/conversion';
import {
    disburse,
    findTransferByReference,
    listBanks,
    payoutFloat,
    resolveAccount,
    resolveMobileMoney,
} from './client';
import { executeConversion, fetchConversion, quoteConversion } from './conversion';
import { verifyKoraWebhook } from './webhook';
import { toFeeString, toPayoutStatus } from './mapper';

/* ═══════════════════════════════════════════════════════════════════════
   Capabilities
   ═══════════════════════════════════════════════════════════════════════ */

const capabilities: PayoutCapabilities = {
    /**
     * ── FOUR corridors, and the list is Kora's, not inferred ──────────
     *
     * Kora's Payout API documents support for exactly these:
     *
     *     NGN  bank account
     *     KES  mobile money
     *     ZAR  bank account
     *     GHS  mobile money
     *
     * ── What was wrong before, and why ───────────────────────────────
     *
     * This previously read bank: [NGN, USD, GHS] and omitted ZAR, because
     * it was built from what the VALIDATOR accepted rather than from what
     * the API serves. Sending `bank_account` with USD produced a full
     * nine-field schema plus an address block, and GHS produced a complaint
     * only about the missing bank block — both of which read like working
     * corridors and are not.
     *
     * A validator schema is not an entitlement. The card side had already
     * shown this exact shape: every card payload validated cleanly and
     * issuance still answered 403 "Merchant does not have access to card
     * issuance". Validation says the field names are right; it says nothing
     * about whether the product is switched on for this merchant.
     *
     * So USD bank and GHS bank are retracted. The USD mapping stays in
     * mapper.ts — it was measured and it is real — but nothing routes to it.
     */
    supports: {
        /**
         * NGN — PROVEN. A real ₦100 reached a Kuda account, fee settled at
         *       ₦53.75 against a ₦50.00 quote.
         * ZAR — documented by Kora, NOT measured here. No probe has touched
         *       it and its field set is unknown; the NGN shape of
         *       { bank, account } may or may not hold, since USD needed ten
         *       fields. Keep it disabled until the probe says otherwise —
         *       the config's `enabled: false` is the real gate.
         */
        bank: ['NGN', 'ZAR'],

        /**
         * KES, GHS — documented by Kora, and the schema was measured:
         * `mobile_money` requires ONLY `mobile_number`, with no operator or
         * network field, on both. Kora routes from the number.
         *
         * Neither has carried money, so neither is in `proven`.
         */
        mobileMoney: ['KES', 'GHS'],

        /**
         * EMPTY ON PURPOSE — a product decision, not a capability gap.
         *
         * Vyre pays out fiat. Kora's crypto rail was measured (USDT and
         * USDC, requiring `network` and `destination_address`, refusing a
         * fiat currency outright), so this is one line away if external
         * stablecoin withdrawals ever become a feature.
         *
         * Declaring it empty rather than deleting the machinery means
         * routing refuses every crypto payout while the measured contract
         * in types.ts and mapper.ts stays intact and tested.
         */
        crypto: [],
    },

    /**
     * One corridor. Everything else above is documented or schema-checked
     * and has never moved money — and the USD retraction is exactly why
     * that distinction has its own field.
     */
    proven: [corridor('NGN', 'bank')],

    canResolveAccount: true,

    /** 285 banks for NG, on the public key. */
    hasBankDirectory: true,

    /**
     * TRUE as of the live USD->NGN conversion on 9 Dec.
     *
     * ── What was measured, and what was wrongly concluded first ───────
     *
     * Measured: `disburse` carries no from_currency, source_currency, fx or
     * quote field, across every destination type and several currencies.
     * That is true and still useful — the payout call does not convert, and
     * it debits the pot matching the destination currency.
     *
     * Concluded, wrongly: that Kora therefore cannot convert at all. It
     * can. Conversion is a separate operation against our own pots, run
     * before the payout. One endpoint's schema is not a provider's feature
     * list, and that mistake propagated into six files.
     *
     * What this flag promises, and why that matters here: the three
     * conversion methods below EXIST, so a caller may invoke them after
     * checking this and nothing else. That contract was broken once in the
     * other direction — payoutQuote.service called `provider.quoteConversion!`
     * while this adapter declared the flag false and implemented no such
     * method, so the `!` type-checked over a method that was not there and
     * every quote would have thrown `not a function` at runtime. Check the
     * flag; never assert past it.
     */
    canConvert: true,

    /** Kora offers conversion, and this adapter now exposes it. */
    providerOffersConversion: true,

    /**
     * TRUE as of Kora's webhook documentation, 25 Sep 2026.
     *
     * The scheme: header `x-korapay-signature`, HMAC SHA256 over
     * `JSON.stringify(body.data)` with the secret key. Which answers the two
     * questions that kept this false — the algorithm, and what it covers.
     *
     * What it covers is also its weakness, and webhook.ts is built around
     * it: the signature spans `data` ONLY, so `event` is unsigned and
     * nothing may branch on it.
     */
    verifiesWebhooks: true,
};

/* ═══════════════════════════════════════════════════════════════════════
   The adapter
   ═══════════════════════════════════════════════════════════════════════ */

export const koraPayoutProvider: PayoutProvider = {
    name: 'kora',
    capabilities,

    /**
     * No try/catch, and no retry.
     *
     * The client already classifies every failure into a PayoutError whose
     * code says what to do, and wrapping that would either swallow the
     * distinction or re-throw it unchanged. Retrying here would be worse:
     * a send that times out may have been accepted, and only the caller —
     * which owns the reference and the frozen funds — can decide what to do
     * about that.
     */
    send(req: PayoutRequest): Promise<PayoutResult> {
        return disburse(req);
    },

    /**
     * Where a transfer stands, or null if Kora has no record of it.
     *
     * The fee returned here is the SETTLED one and differs from the quote
     * on the send response: a live ₦100 payout was quoted 50.00 and settled
     * at 53.75, the gap being 7.5% VAT that initiation did not mention.
     * This is the figure railFee.service should learn from — the quote
     * would understate every NGN payout and Vyre would absorb the
     * difference silently.
     */
    async status(reference: string): Promise<PayoutResult | null> {
        const tx = await findTransferByReference(reference);
        if (!tx) return null;

        return {
            reference: tx.reference ?? reference,
            status: toPayoutStatus(tx.status),
            fee: toFeeString(tx.fee),
            // Not provisional: this came from the transaction record.
            feeIsProvisional: false,
            providerId: null,
            message: typeof tx.message === 'string' ? tx.message : null,
        };
    },

    /**
     * The payout float, which is `available_balance` and never
     * `issuing_balance`.
     *
     * A live USD pot held available_balance 1.81 beside issuing_balance 12,
     * the second backing issued cards. Reading the wrong one would report
     * funds a payout cannot spend, and the transfer would fail after the
     * user had been told it would work. `payoutFloat` reads the right field;
     * this is here so no caller has to know that.
     */
    float(currency: string): Promise<string | null> {
        return payoutFloat(currency);
    },

    async resolveAccount(bank: string, account: string): Promise<ResolvedAccount> {
        const r = await resolveAccount(bank, account);
        return {
            accountName: r.account_name,
            accountNumber: r.account_number,
            bankName: r.bank_name,
            bankCode: r.bank_code,
        };
    },

    async resolveMobileMoney(opts: {
        operatorCode: string;
        phoneNumber: string;
        currency: string;
    }): Promise<ResolvedMobileMoney> {
        const r = await resolveMobileMoney({
            mobileMoneyCode: opts.operatorCode,
            phoneNumber: opts.phoneNumber,
            currency: opts.currency,
        });
        return {
            accountName: r.account_name,
            phoneNumber: r.phone_number,
            operator: r.mobile_money_operator,
            operatorCode: r.mobile_money_code,
        };
    },

    async listBanks(countryCode: string): Promise<PayoutBank[]> {
        const banks = await listBanks(countryCode);

        /**
         * `code` is what resolve and disburse take; `nibss_bank_code` is the
         * 6-digit national code and differs for 92 of 285 Nigerian banks —
         * Access is 044 against 000014.
         *
         * Both are carried because Kora accepts either and normalises, which
         * is what makes saved beneficiaries portable with no remapping
         * whichever generation of code they hold. A picker should store
         * `code`; `altCode` is there for matching against what already
         * exists.
         */
        return banks.map((b) => ({
            name: b.name,
            code: b.code,
            altCode: b.nibss_bank_code,
        }));
    },

    /* ── Conversion ──────────────────────────────────────────────────── */

    /**
     * A rate, binding for 30 seconds. NON-MUTATING, so it is safe to call
     * speculatively and a quote nobody accepts costs nothing.
     *
     * The reference is ECHOED by Kora, which is what makes the whole flow
     * recoverable — see executeConversion below.
     */
    quoteConversion(
        from: { amount: string; currency: string },
        toCurrency: string,
        opts?: { reference?: string },
    ): Promise<ConversionQuote> {
        return quoteConversion(from, toCurrency, opts);
    },

    /**
     * Spend a quote. NEVER retried inside — same rule as `send`.
     *
     * Kora's execute call accepts no idempotency key of ours (`reference`
     * comes back "not allowed"), so a retry cannot be made safe and a
     * timed-out execute is recovered by LOOKING UP the echoed reference,
     * not by trying again. Record the reference before calling.
     */
    executeConversion(
        quote: ConversionQuote,
        customer: { name: string; email?: string },
        narration?: string,
    ): Promise<ConversionResult> {
        return executeConversion(quote, customer, narration);
    },

    /**
     * Where a conversion stands, by OUR reference. Measured: it resolves on
     * the reference we sent to the rate call, once the conversion executed.
     */
    conversionStatus(reference: string): Promise<ConversionResult | null> {
        return fetchConversion(reference);
    },

    /* ── Webhooks ────────────────────────────────────────────────────── */

    verifyWebhook(body: unknown, signature: string | undefined): boolean {
        return verifyKoraWebhook(body, signature);
    },
};

/**
 * What this adapter can do, for a log line or an ops endpoint.
 *
 * Registration itself lives in ../../register.ts, which registers every
 * adapter and then audits the routes in one place. An adapter that
 * registers itself on import makes the registry depend on import order,
 * which is how the card module ended up with an empty registry and a first
 * request that failed with "No card provider registered".
 */
export function describeKoraPayouts(): Record<string, string | boolean> {
    return {
        bank: capabilities.supports.bank.join(','),
        mobileMoney: capabilities.supports.mobileMoney.join(','),
        crypto: capabilities.supports.crypto.join(',') || 'none (fiat payouts only)',
        proven: capabilities.proven.join(','),
        canConvert: capabilities.canConvert,
        verifiesWebhooks: capabilities.verifiesWebhooks,
    };
}
