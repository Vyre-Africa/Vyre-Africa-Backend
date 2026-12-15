// src/payouts/core/port.ts
//
// What a payout provider has to be. Nothing above this file names one.
//
// ── Why a port rather than calling Kora directly ────────────────────
//
// Because Yellow Card is coming, and because the reason Nuvion is being
// removed is service quality rather than capability. A provider that has to
// be swapped once will have to be swapped again, and the cost of that swap
// is decided now: either the service layer knows provider vocabulary and
// every replacement is a rewrite, or it knows this interface and a
// replacement is one new file and one config line.
//
// The card module is built the same way and it has already paid for itself
// once — the Payshiga adapter still compiles beside the Kora one.

import type { ConversionQuote, ConversionResult, Money } from './conversion';
import type { PayoutRequest, PayoutResult } from './types';

export type ProviderName = 'kora' | 'yellowcard';

export type DestinationKind = 'bank' | 'mobileMoney' | 'crypto';

/* ═══════════════════════════════════════════════════════════════════════
   Capabilities
   ═══════════════════════════════════════════════════════════════════════ */

/**
 * What a provider can actually do, declared by the provider itself.
 *
 * This exists so the service layer never grows `if (provider === 'kora')`.
 * A corridor is supported when the provider says so, and a provider that
 * gains a currency gains it here rather than in a controller.
 */
export interface PayoutCapabilities {
    /**
     * Currencies per destination kind. An empty array means the provider
     * does not do that kind at all.
     *
     * Deliberately per-kind and not a flat currency list: Kora pays NGN to
     * a bank account and GHS to a mobile wallet, and those are different
     * questions. A flat list would claim GHS bank support that has never
     * been tested.
     */
    supports: Record<DestinationKind, string[]>;

    /**
     * Corridors with a CONFIRMED live payout, as `CURRENCY:kind`.
     *
     * ── Why this is separate from `supports` ─────────────────────────
     *
     * Knowing a payload validates is not knowing that money arrives. The
     * NGN bank corridor has had a real ₦100 land; GHS and KES mobile money
     * have had their schemas confirmed and nothing more. Those are
     * different degrees of confidence and flattening them would let the
     * first real Ghanaian payout be a discovery.
     *
     * Nothing here blocks an unproven corridor — the service layer may
     * warn, gate behind a flag, or ignore it. The point is that it CAN.
     */
    proven: string[];

    /** True when the provider validates a bank account before sending. */
    canResolveAccount: boolean;

    /** True when a bank directory is available to build a picker from. */
    hasBankDirectory: boolean;

    /**
     * True when conversion is available THROUGH THIS ADAPTER — meaning the
     * provider offers it AND `convert()` is implemented below.
     *
     * Same contract as `canResolveAccount`: the flag promises the method
     * exists, so the service layer can branch on it without a runtime
     * check. A flag that means "the provider has this somewhere" would be
     * useless to a caller, since it cannot be acted on.
     *
     * ── Currently false for Kora, and NOT because Kora lacks it ──────
     *
     * Kora does have currency conversion. What was measured is narrower
     * than what was first written here: `disburse` carries no
     * from_currency, source_currency, fx or quote field, so there is no FX
     * leg ON THE PAYOUT CALL — Kora debits the pot matching the
     * destination currency. Conversion is a separate operation that moves
     * money between our own pots beforehand.
     *
     * Generalising "no FX on disburse" into "no FX at Kora" was wrong, and
     * it propagated into six files before being caught. The contract for
     * the real endpoint has not been probed yet, so there is no
     * `convert()` to point at and the flag stays false until there is.
     */
    canConvert: boolean;

    /**
     * Rough guide for a treasury decision: whether a payout can be funded
     * from a pot in a DIFFERENT currency, given conversion as a separate
     * step. Distinct from `canConvert`, which is about this adapter.
     */
    providerOffersConversion?: boolean;

    /**
     * True when webhook deliveries can be verified.
     *
     * UNCONFIRMED for Kora — the signing scheme is not documented and has
     * been asked for. Declaring it false is what keeps the handler failing
     * closed rather than trusting an unsigned body, which is the same
     * position the Nuvion client took: verifyNuvionWebhookSignature threw
     * on purpose rather than pretend.
     */
    verifiesWebhooks: boolean;
}

/** `NGN:bank`. The key a corridor is looked up and recorded by. */
export function corridor(currency: string, kind: DestinationKind): string {
    return `${currency.toUpperCase()}:${kind}`;
}

/* ═══════════════════════════════════════════════════════════════════════
   The port
   ═══════════════════════════════════════════════════════════════════════ */

export interface ResolvedAccount {
    accountName: string;
    accountNumber: string;
    bankName: string;
    bankCode: string;
}

/** What a mobile money name enquiry answers with. */
export interface ResolvedMobileMoney {
    accountName: string;
    /** As the operator echoed it: digits with the country code, no plus. */
    phoneNumber: string;
    /** The operator's own name, e.g. 'MTN'. */
    operator: string;
    /** The numeric code the enquiry was made with. */
    operatorCode: string;
}

export interface PayoutBank {
    name: string;
    code: string;
    /** A second national code where the provider exposes one. */
    altCode?: string | null;
}

export interface PayoutProvider {
    readonly name: ProviderName;
    readonly capabilities: PayoutCapabilities;

    /**
     * Send money.
     *
     * ── Must NEVER retry internally ──────────────────────────────────
     *
     * A send that times out may have been accepted. Retrying inside the
     * adapter hides that from the only layer that can decide — and a retry
     * with a fresh reference is how one payout becomes two. The caller
     * retries, reusing `req.reference`, and the provider's duplicate
     * detection is what makes that safe.
     *
     * A resolved promise means ACCEPTED, not settled. Kora answers
     * `processing` and completes later.
     */
    send(req: PayoutRequest): Promise<PayoutResult>;

    /**
     * Where a transfer stands. `null` means the provider has no record of
     * that reference — which, after a timeout, is the one fact worth
     * having before deciding anything.
     *
     * Anything other than a definite absence must THROW rather than return
     * null: a 401 or a timeout is not evidence that a payout did not happen.
     */
    status(reference: string): Promise<PayoutResult | null>;

    /**
     * What is available to pay out in one currency, as a decimal string, or
     * null when the provider holds no such pot.
     *
     * Must read the payout float and not any other balance. Kora's USD
     * pot carries `available_balance` beside `issuing_balance`, the second
     * being the card float — reading the wrong one reports funds that
     * cannot be spent, and the transfer then fails after the user has been
     * told it would work.
     */
    float(currency: string): Promise<string | null>;

    /**
     * Name enquiry. Optional because not every provider offers it.
     *
     * Where it exists it should be called before every payout, not only
     * when a beneficiary is saved: a transfer to a wrong-but-valid account
     * number is unrecoverable, and bank details change.
     */
    resolveAccount?(bank: string, account: string): Promise<ResolvedAccount>;

    /**
     * Name enquiry for a mobile money wallet. Optional, and narrower than
     * the bank one: Kora documents GHS and KES only.
     *
     * It was once recorded here that momo could not be verified at all,
     * reasoned from the fact that disburse takes the number alone and never
     * reports the operator. That is still true of disburse and the
     * conclusion was still wrong — there is a separate misc endpoint, and
     * a momo payout gets the same safety net as a bank one.
     */
    resolveMobileMoney?(opts: {
        operatorCode: string;
        phoneNumber: string;
        currency: string;
    }): Promise<ResolvedMobileMoney>;

    /** The directory a bank picker is built from. */
    listBanks?(countryCode: string): Promise<PayoutBank[]>;

    /* ── Conversion: quote, then execute ─────────────────────────────── */
    //
    // Two methods rather than one because the rate EXPIRES. See
    // core/conversion.ts for why that cannot be hidden behind a single
    // call: the user has to be shown a rate before committing, and the
    // rate they were shown has to be the rate they get.
    //
    // Both optional, and `capabilities.canConvert` promises both exist.

    /**
     * What the provider would give us, and for how long.
     *
     * NON-MUTATING. No money moves, nothing is reserved beyond the rate
     * itself, so this is safe to call speculatively — to populate a form,
     * to check a corridor, or to re-quote after an expiry.
     */
    quoteConversion?(
        from: Money,
        toCurrency: string,
        /**
         * Provider-neutral options. `reference` is the load-bearing one.
         *
         * A provider that echoes the reference we send makes a timed-out
         * execute recoverable, because the caller can write it down BEFORE
         * calling. Kora does echo it, and its execute call accepts no
         * idempotency key of its own, so this is the only handle there is.
         *
         * An adapter may accept more than this — Kora's QuoteOptions also
         * carries which key and whether the amount goes as a number — but
         * those are its own business and do not belong on the port.
         */
        opts?: { reference?: string },
    ): Promise<ConversionQuote>;

    /**
     * Move the money between our own pots at the quoted rate.
     *
     * ── MUTATING, and retry is NOT obviously safe ────────────────────
     *
     * Kora's execute call takes `rate_reference` and NO reference of our
     * own, so there is no idempotency key we control. A request that times
     * out may have converted. Retrying it may convert twice, and unlike a
     * double payout there is no recipient to notice — it surfaces as a
     * balance nobody can explain.
     *
     * So an adapter must NEVER retry this internally, and a caller must
     * treat a timeout as unknown and reconcile with
     * `conversionStatus()` rather than resend. Whether re-posting the same
     * `rate_reference` is refused — which would make the quote itself the
     * idempotency key, and would be the sane design — is UNVERIFIED and is
     * the single most important thing the `--convert` probe answers.
     */
    executeConversion?(
        quote: ConversionQuote,
        /**
         * Required, because Kora's execute call requires `customer_name`.
         *
         * For a treasury conversion this is VYRE, not the recipient — the
         * money is moving between our own pots and naming the recipient
         * would be a false statement about whose conversion it is.
         *
         * On the port because it is not optional anywhere: a provider that
         * needs no customer can ignore it, but a port that omitted it let
         * the adapter and its caller disagree about the arity of a
         * money-moving call, which is how this was found.
         */
        customer: { name: string; email?: string },
        narration?: string,
    ): Promise<ConversionResult>;

    /**
     * Where a conversion stands, or null if the provider has no record.
     *
     * The reconciliation path for the timeout above, so it must
     * distinguish a definite absence from a failure to ask: anything other
     * than "no such conversion" has to THROW, because a 401 is not
     * evidence that a conversion did not happen.
     */
    conversionStatus?(reference: string): Promise<ConversionResult | null>;

    /**
     * True when a webhook delivery genuinely came from this provider.
     *
     * Takes the PARSED body, not the raw bytes, because that is what Kora's
     * scheme needs: the signature is an HMAC over `JSON.stringify(body.data)`
     * rather than over what arrived on the wire. A port that insisted on raw
     * bytes would force every adapter to re-parse them anyway.
     *
     * Present only when `verifiesWebhooks` is true — same contract as the
     * other capability flags, and for the reason that contract exists at
     * all: `quoteConversion` was once called through a `!` against an
     * adapter that did not implement it.
     */
    verifyWebhook?(body: unknown, signature: string | undefined): boolean;
}
