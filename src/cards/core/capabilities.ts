// src/cards/core/capabilities.ts
//
// What a provider can do, declared rather than discovered.
//
// ── Why not just shrink the interface ─────────────────────────────────
//
// The tempting alternative is an interface containing only what every
// provider supports. It is wrong in both directions: today it would cost
// Payshiga its lock/unlock to accommodate a provider that does not exist
// yet, and tomorrow the first provider missing something forces a breaking
// change on the port.
//
// So the port is the union of what a card provider can reasonably do,
// methods beyond the core are optional, and this object says which ones are
// really there. The API exposes it, the mobile client reads it, and a
// feature nobody can use is hidden rather than offered and then refused.

export interface ProviderCapabilities {
    /** Set a user-visible name on a card. */
    canLabel: boolean;

    /** Add funds after issuance, as opposed to only at generate time. */
    canTopUp: boolean;

    /** Pull funds back off a card. */
    canWithdraw: boolean;

    /**
     * Terminate on request.
     *
     * False does NOT mean cards never terminate. Payshiga terminates them
     * itself after repeated declines; there is simply no documented endpoint
     * for us to ask. The UI consequence is real: with this false, "Delete
     * card" cannot be offered, and freeze is the only thing a user can do to
     * stop a card they no longer want.
     */
    canTerminate: boolean;

    /** Read a card's history from the provider. */
    canListTransactions: boolean;

    /**
     * Transactions can be fetched for ONE card.
     *
     * Separate from canListTransactions because Payshiga has the second
     * without the first: `GET /transactions` returns the whole business
     * ledger — every user, every card — filterable only by `list`, `page`,
     * `search` and `type`. The rows carry `cardId`, but there is no filter
     * for it, so getting one card's history means paging everything and
     * discarding most of it.
     *
     * With this false, never serve a user's card history from the provider.
     * Build it from webhooks into our own table and use the provider's list
     * for periodic reconciliation, where paging is acceptable because nobody
     * is waiting on it.
     */
    canFilterTransactionsByCard: boolean;

    /** Return PAN and CVV. False means the card is unusable for online checkout. */
    canReveal: boolean;

    /**
     * Issue a physical card as well as a virtual one.
     *
     * False for Payshiga, and confirmed by Payshiga rather than inferred:
     * physical cards are on their roadmap and are not built yet. Their
     * generate endpoint agrees — "type must be one of the following values:
     * virtual", an enum with one member.
     *
     * With this false the UI offers no physical option, which is the right
     * outcome: the alternative is a card type a user can choose and never
     * receive. Flip it when Payshiga ships, and ask then whether issuance
     * needs a delivery address — the customer record already carries
     * line1/line2/city/state/zipCode, so it may need no new input at all.
     */
    canIssuePhysical: boolean;

    /**
     * The most ACTIVE cards this account may hold, when the provider caps it.
     *
     * Undefined means no known cap, which is not the same as no cap — it
     * means nobody told us one.
     *
     * Kora allows 100 before PCI DSS certification completes. A cap like that
     * is not a rule the provider enforces politely: card 101 fails at the
     * API, in production, for a real customer who has just been told their
     * card is on its way. Checking it before issuing turns that into a
     * waitlist message and an alert to us, which is a different day.
     *
     * The count is of ACTIVE cards, not of cards ever issued — terminated
     * and expired ones free up room, and treating the cap as a lifetime
     * total would stop issuance months early.
     */
    maxActiveCards?: number;

    /**
     * Webhooks arrive signed and we can verify them.
     *
     * ⚠ FALSE FOR PAYSHIGA, pending confirmation. No signature scheme appears
     * in their documentation. These events move money state — topup.success
     * credits, transaction.debit debits — so an unverified endpoint is one
     * anybody who learns the URL can post to.
     *
     * While this is false the webhook handler must treat every event as a
     * HINT: use it to decide what to re-read, then read the truth from the
     * provider's API, and never write a balance straight from a request body.
     */
    hasSignedWebhooks: boolean;

    /**
     * A Nigerian cardholder must supply a BVN; a NIN will not do.
     *
     * CONFIRMED on Kora, whose API answers `country_identity.type:
     * national_id is not a valid option` — an enum rejection, not a country
     * rule, so `national_id` is not accepted at all whatever their field
     * table says about it being "for non-Nigerian cardholder".
     *
     * Declared rather than inferred from the provider's name, so that
     * GET /cards/config can tell the app to collect a BVN without a
     * controller growing a `if (provider === 'kora')` branch — which is
     * exactly the coupling this folder exists to prevent.
     */
    requiresBvnForNigeria?: boolean;
}

/**
 * Everything off.
 *
 * Adapters spread this and enable what they have, so a capability added to
 * this interface later defaults to absent in every existing adapter instead
 * of failing to compile — and an absent capability degrades the UI rather
 * than breaking it.
 */
export const NO_CAPABILITIES: ProviderCapabilities = {
    canLabel: false,
    canTopUp: false,
    canWithdraw: false,
    canTerminate: false,
    canListTransactions: false,
    canFilterTransactionsByCard: false,
    canReveal: false,
    canIssuePhysical: false,
    hasSignedWebhooks: false,
};