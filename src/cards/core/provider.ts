// src/cards/core/provider.ts
//
// The port. Every card provider implements this and nothing else is allowed
// to matter.
//
// ── The rules an adapter must hold to ─────────────────────────────────
//
//   1. Never throw. Every method returns Result<T>. An exception escaping an
//      adapter becomes a 500 on an issuance request, where the user sees a
//      crash and a card may or may not exist on the provider's side.
//
//   2. Never leak provider vocabulary upward. No Payshiga field names, no
//      Payshiga status strings, no Payshiga event names. Translate at the
//      edge; the whole point is that the service layer cannot tell which
//      provider it is talking to.
//
//   3. Never log card secrets. Not at debug, not in an error path, not the
//      shape of them. The error path is where this gets forgotten.
//
//   4. Declare capabilities honestly. An optional method that exists but
//      always fails is worse than one that is absent, because the UI will
//      offer it.

import type { ProviderCapabilities } from './capabilities';
import type { NormalizedCardEvent } from './events';
import type { Result } from './errors';
import type {
    Card,
    CardBrand,
    CardType,
    CardSecrets,
    CardTransaction,
    CustomerIdentity,
    Money,
    ProviderCustomer,
    ProviderName,
} from './types';

export interface IssueCardInput {
    providerCustomerId: string;
    /**
     * The initial load. A card is never created empty.
     *
     * Payshiga's floor is 5, established by a live call rejecting 1 with
     * "amount must not be less than 5" — their documentation says ">= 1" and
     * is wrong. Adapters enforce their own minimum, because it is a provider
     * fact rather than a domain one.
     */
    initialAmount: Money;
    /**
     * OUR idempotency key, generated before the call and persisted with the
     * pending row.
     *
     * Reuse it verbatim on retry. Generating a fresh one for a retry is how
     * a timeout that actually succeeded becomes two cards and two charges.
     */
    reference: string;

    /**
     * Required, not optional.
     *
     * Payshiga rejects a generate without it — "label must be a string" —
     * despite it being absent from their documented request body. Promoted
     * to required on the port rather than defaulted inside the adapter: a
     * provider that does not need one can ignore it, while a caller that
     * forgot now fails to compile instead of at the API.
     *
     * It is user-visible, so it should be something a person would recognise
     * among several cards, not a uuid.
     */
    label: string;

    /**
     * Defaults to VISA when the caller does not care.
     *
     * Adapters reject a brand they cannot issue — the set differs by
     * provider, and Payshiga's is VISA, MASTERCARD and VERVE. Worth exposing
     * rather than hardcoding: a Verve card is cheaper to run and accepted
     * everywhere in Nigeria, and useless for the international checkout a
     * dollar card exists for, so the choice belongs to the caller.
     */
    brand?: CardBrand;

    /**
     * Defaults to VIRTUAL.
     *
     * An adapter that cannot issue the requested type refuses rather than
     * quietly issuing the other one — a user who asked for a card through
     * the post and got a number on a screen has not been served.
     */
    type?: CardType;
}

export interface TransactionPage {
    transactions: CardTransaction[];
    /** Opaque; pass back to continue. Null when there is no more. */
    nextCursor: string | null;
}

export interface WebhookVerification {
    valid: boolean;
    /** For logs when invalid — 'bad_signature', 'stale_timestamp', 'unsigned'. */
    reason?: string;
}

export interface CardProvider {
    readonly name: ProviderName;
    readonly capabilities: ProviderCapabilities;

    /* ── Customer ──────────────────────────────────────────────────── */

    /**
     * Create the provider-side identity, or return the existing one.
     *
     * Named `ensure` rather than `create` on purpose. On Payshiga a create
     * runs a live KYC check billed at ₦50 to the business wallet, so calling
     * it twice costs twice and can leave one person with two customer
     * records. Adapters should check our stored id first and only call the
     * provider when there is genuinely none.
     */
    ensureCustomer(identity: CustomerIdentity): Promise<Result<ProviderCustomer>>;

    /* ── Card lifecycle ────────────────────────────────────────────── */

    /**
     * Ask for a card. It will not be usable when this returns.
     *
     * Confirmed on Payshiga: a successful 201 yields `status: PENDING`, a
     * null card number, a zero balance, and a card that answers 404 to
     * lock, unlock and label. It is a promise of a card, not a card.
     *
     * So the caller must persist the row as PENDING and wait for the
     * provider's own `card.issued` event before showing it as usable, and
     * the UI needs a real state for "being set up" rather than a spinner
     * that resolves in a second. A provider that issues synchronously
     * simply returns ACTIVE and nothing downstream has to care which is
     * which — which is the point of modelling it this way.
     */
    issueCard(input: IssueCardInput): Promise<Result<Card>>;

    /** Masked metadata. Safe to log, safe to cache. */
    getCard(providerCardId: string): Promise<Result<Card>>;

    /**
     * PAN and CVV.
     *
     * Separate from getCard so the handling rules attach to a function rather
     * than to a boolean argument that is easy to pass without thinking. See
     * CardSecrets for what those rules are. Guard with `capabilities.canReveal`.
     */
    revealCard(providerCardId: string): Promise<Result<CardSecrets>>;

    /** Reversible. Blocks credit and debit both. */
    freezeCard(providerCardId: string): Promise<Result<void>>;

    unfreezeCard(providerCardId: string): Promise<Result<void>>;

    /* ── Optional ──────────────────────────────────────────────────────
       Each guarded by a capability. Calling one that is not declared is a
       programming error, and the adapter answers with `unsupported`.      */

    setLabel?(providerCardId: string, label: string): Promise<Result<void>>;

    topUp?(providerCardId: string, amount: Money, reference: string): Promise<Result<void>>;

    withdraw?(providerCardId: string, amount: Money, reference: string): Promise<Result<void>>;

    /**
     * Irreversible.
     *
     * Absent on Payshiga, which does not expose one — though it terminates
     * cards itself after repeated declines. So a provider without this can
     * still produce `card.terminated` events.
     */
    terminateCard?(providerCardId: string): Promise<Result<void>>;

    /**
     * History from the provider.
     *
     * Guard with `canFilterTransactionsByCard`, not merely
     * `canListTransactions`. Payshiga has the second without the first: its
     * list is the whole business ledger with no card filter, so serving one
     * user's card history from it means paging every transaction the
     * business has ever made. Use it to reconcile, never to render.
     */
    listTransactions?(
        providerCardId: string,
        cursor?: string,
    ): Promise<Result<TransactionPage>>;

    /* ── Webhooks ──────────────────────────────────────────────────── */

    /**
     * Authenticate a delivery, over the RAW body.
     *
     * Raw, because a signature is computed over bytes and JSON.parse
     * followed by JSON.stringify does not reproduce them. The route must
     * mount express.raw() ahead of any global express.json(), exactly as the
     * Didit webhook does.
     *
     * `Uint8Array`, not `Buffer`. Express hands over a Buffer, and a Buffer
     * IS a Uint8Array, so every call site is unchanged — but the port then
     * carries no Node-only type, which matters because this file is the
     * contract and a contract that only compiles with @types/node in scope
     * is a dependency nobody chose. An adapter needing Buffer methods for an
     * HMAC does `Buffer.from(raw)` inside itself, where Node is a given.
     *
     * A provider with no signing scheme returns
     * `{ valid: false, reason: 'unsigned' }` and declares
     * `hasSignedWebhooks: false` — never `valid: true`. The handler decides
     * what to do about an unsigned provider; an adapter claiming a delivery
     * is verified when nothing was verified removes that decision.
     */
    verifyWebhook(raw: Uint8Array, headers: Record<string, string | string[] | undefined>): WebhookVerification;

    /**
     * Translate a delivery into the canonical event.
     *
     * Returns null for anything this provider sends that we do not act on —
     * a legitimate outcome, not an error. The caller still stores the raw
     * payload, so an event nobody handles today stays recoverable.
     */
    parseWebhook(body: unknown): NormalizedCardEvent | null;
}