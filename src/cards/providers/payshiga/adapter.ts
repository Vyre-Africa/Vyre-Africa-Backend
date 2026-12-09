// src/cards/providers/payshiga/adapter.ts
//
// Payshiga, behind the port.
//
// Everything Payshiga-shaped stops here. Above this file there is a
// CardProvider and nothing else.

import logger from '../../../config/logger';
import { NO_CAPABILITIES, type ProviderCapabilities } from '../../core/capabilities';
import { cardError, err, ok, unsupported, type Result } from '../../core/errors';
import type { NormalizedCardEvent } from '../../core/events';
import type {
    CardProvider,
    IssueCardInput,
    WebhookVerification,
} from '../../core/provider';
import type {
    Card,
    CardBrand,
    CardType,
    CardSecrets,
    CustomerIdentity,
    ProviderCustomer,
} from '../../core/types';
import * as api from './client';
import { parsePayshigaWebhook, verifyPayshigaWebhook } from './events';
import { toCard, toCustomer, toSecrets } from './mapper';

/**
 * ── What Payshiga can actually do ─────────────────────────────────────
 *
 * Four of these are false not because Payshiga lacks the feature but because
 * no endpoint for it was documented. Top-ups and withdrawals plainly happen —
 * `virtualcard.topup.success` and `virtualcard.withdrawal.success` both fire —
 * and cards get terminated, including on their own after repeated declines.
 * We simply have no way to ask.
 *
 * Declaring them false is the honest state, and it has a visible consequence:
 * the mobile card screen will not show a Fund button, and the only way a user
 * can stop a card is to freeze it. Flipping these to true the day the
 * endpoints arrive is a one-line change here plus the method on this class.
 */
/**
 * The smallest opening balance Payshiga will accept.
 *
 * From a live 400, not from the documentation, which says 1. The currency it
 * is denominated in is still unconfirmed — the business wallet is in naira,
 * but these are VISA cards and `virtualcard.transaction.crossborder` exists
 * precisely because they transact in other currencies. Worth settling before
 * this number is shown to anyone.
 */
const MIN_INITIAL_AMOUNT = 5;

/**
 * The currencies Payshiga will issue in, from its own validation error.
 *
 * Twenty-one, and far wider than the naira-and-dollar pair the integration
 * started from. Checked here rather than left to the API because a rejected
 * generate still costs a round trip and returns every validation failure
 * comma-joined into one string, which is not a sentence to show a user.
 */
const SUPPORTED_CURRENCIES = new Set([
    'NGN', 'USD', 'EUR', 'GBP', 'KES', 'TZS', 'GHS', 'RWF', 'XAF', 'XOF',
    'ZAR', 'UGX', 'AUD', 'CAD', 'ETB', 'EGP', 'MAD', 'MWK', 'ZMW', 'SLL', 'MUR',
]);

/** VISA, MASTERCARD, VERVE — likewise from the API's own error. */
const SUPPORTED_BRANDS = new Set<CardBrand>(['VISA', 'MASTERCARD', 'VERVE']);

const CAPABILITIES: ProviderCapabilities = {
    ...NO_CAPABILITIES,
    canLabel: true,
    canReveal: true,

    // Business-wide list exists; a per-card filter does not. Which means the
    // provider can be used to reconcile but never to render a user's history.
    canListTransactions: true,
    canFilterTransactionsByCard: false,

    // Not built by Payshiga yet — confirmed with them, not inferred from
    // the endpoint's enum (though the enum agrees).
    canIssuePhysical: false,

    canTopUp: false,
    canWithdraw: false,
    canTerminate: false,

    // ⚠ No signature scheme documented. See events.ts.
    hasSignedWebhooks: false,
};

class PayshigaAdapter implements CardProvider {
    readonly name = 'payshiga' as const;
    readonly capabilities = CAPABILITIES;

    /* ── Customer ──────────────────────────────────────────────────── */

    async ensureCustomer(identity: CustomerIdentity): Promise<Result<ProviderCustomer>> {
        const res = await api.createCustomer({
            email: identity.email,
            firstName: identity.firstName,
            lastName: identity.lastName,
            phoneNumber: identity.phoneNumber,
            dateOfBirth: identity.dateOfBirth,
            city: identity.address.city,
            state: identity.address.state,
            country: identity.address.country,
            zipCode: identity.address.zipCode,
            line1: identity.address.line1,
            ...(identity.address.line2 ? { line2: identity.address.line2 } : {}),
            ...(identity.address.house ? { house: identity.address.house } : {}),

            // idNumber is required by Payshiga whenever idType is present, so
            // they travel together or not at all. Sending a type without a
            // number is a 422 that reads like a bad address.
            ...(identity.idType && identity.idNumber
                ? { idType: identity.idType, idNumber: identity.idNumber }
                : {}),

            ...(identity.documentUrl ? { document: identity.documentUrl } : {}),
            ...(identity.documentBackUrl ? { document2: identity.documentBackUrl } : {}),
            ...(identity.profileImageUrl ? { profileImage: identity.profileImageUrl } : {}),

            // Omitted when absent, which for Nigerian users is always — the
            // Dojah route that collected BVN was retired and Didit produces
            // none. Payshiga documents it as conditionally required for NG,
            // and sandbox passes every KYC regardless, so whether this is
            // actually enforced only becomes knowable in live.
            ...(identity.bvn ? { bvn: identity.bvn } : {}),
        });

        if (!res.ok) return res;

        const customer = toCustomer(res.value);

        // ── Payshiga deduplicates on something other than email ───────
        //
        // Observed: two creates with DIFFERENT emails and DIFFERENT
        // references returned the SAME customer id, the second carrying
        // `existing: true`. The only field identical across both was the
        // phone number.
        //
        // That is a real hazard rather than a curiosity. Two Vyre users who
        // share a phone — a couple, a family, a number reassigned by a
        // Nigerian carrier after dormancy — would be silently linked to one
        // Payshiga customer, and every card either of them issued would hang
        // off the other's KYC. Our `reference` does not prevent it: on a
        // match it is ignored entirely.
        //
        // So an `existing` record is only accepted when the email agrees
        // with the one we sent. A mismatch means Payshiga matched a
        // DIFFERENT person, and linking to them would be worse than
        // failing — it would put one customer's identity behind another's
        // spending.
        const returnedEmail = String((res.value as any)?.email ?? '').toLowerCase();
        const askedEmail = identity.email.toLowerCase();

        if (customer.alreadyExisted && returnedEmail && returnedEmail !== askedEmail) {
            logger.error('Payshiga matched an existing customer belonging to someone else', {
                asked: askedEmail,
                returned: returnedEmail,
                customerId: customer.providerCustomerId,
            });
            return err(
                cardError(
                    'INVALID_REQUEST',
                    'We could not set up cards for this account. Our team has been notified.',
                    {
                        providerMessage:
                            `existing customer ${customer.providerCustomerId} returned for ${askedEmail} ` +
                            `but belongs to ${returnedEmail} — likely matched on phone number`,
                    },
                ),
            );
        }

        if (customer.alreadyExisted) {
            // Logged, but do NOT read it as "no fee was charged".
            //
            // An earlier version of this comment claimed exactly that, and
            // the wallet disagrees: ₦20,000 deposited, ₦19,750 left after a
            // handful of creates — ₦250, or five charges at the documented
            // ₦50, with at least one of those creates having come back
            // `existing: true`. So a matched customer appears to cost the
            // same as a new one.
            //
            // Which means `ensureCustomer` must not be called speculatively.
            // Check our own stored customer id first and only reach the
            // provider when there genuinely is none; relying on Payshiga's
            // deduplication to make repeats free is how a retry loop quietly
            // drains the business wallet.
            logger.info('Payshiga returned an existing customer', {
                customerId: customer.providerCustomerId,
            });
        }

        // A rejection is a successful call with a disappointing answer, not a
        // transport failure — Payshiga answers 201 with a status and a reason.
        // Returned rather than thrown so the caller keeps the reason and can
        // show it; an error would lose exactly the part the user needs.
        if (customer.status === 'REJECTED') {
            logger.info('Payshiga KYC rejected', { reason: customer.reason });
        }

        return ok(customer);
    }

    /* ── Lifecycle ─────────────────────────────────────────────────── */

    async issueCard(input: IssueCardInput): Promise<Result<Card>> {
        const amount = Number(input.initialAmount.amount);

        // 5, not 1. Live rejects 1 with "amount must not be less than 5",
        // while the documentation says ">= 1" — so this floor comes from a
        // real call, not from reading.
        //
        // Checked here rather than left to the API because Payshiga answers
        // 400 with a comma-joined string of every validation failure at once
        // ("amount must not be less than 5,label must be a string"), which is
        // not something to put in front of a user.
        if (!Number.isFinite(amount) || amount < MIN_INITIAL_AMOUNT) {
            return err(
                cardError(
                    'INVALID_REQUEST',
                    `A new card needs an opening balance of at least ${MIN_INITIAL_AMOUNT}.`,
                    { providerMessage: `initialAmount was "${input.initialAmount.amount}"` },
                ),
            );
        }

        const currency = input.initialAmount.currency.toUpperCase();
        if (!SUPPORTED_CURRENCIES.has(currency)) {
            return err(
                cardError('INVALID_REQUEST', `Cards cannot be issued in ${currency}.`, {
                    providerMessage: `payshiga currencies: ${[...SUPPORTED_CURRENCIES].join(', ')}`,
                }),
            );
        }

        const type: CardType = input.type ?? 'VIRTUAL';
        if (type !== 'VIRTUAL') {
            // Refused rather than downgraded. Silently handing someone a
            // virtual card when they asked for one through the post is worse
            // than saying no — they find out when it never arrives.
            return err(
                cardError('INVALID_REQUEST', 'Physical cards are not available yet.', {
                    providerMessage:
                        'payshiga has not shipped physical cards; generate accepts type=virtual only',
                }),
            );
        }

        const brand: CardBrand = input.brand ?? 'VISA';
        if (!SUPPORTED_BRANDS.has(brand)) {
            return err(
                cardError('INVALID_REQUEST', `${brand} cards are not available.`, {
                    providerMessage: `payshiga brands: ${[...SUPPORTED_BRANDS].join(', ')}`,
                }),
            );
        }

        // Required by the API and absent from its docs. Guarded because an
        // empty string is accepted by TypeScript and rejected by Payshiga.
        const label = input.label?.trim();
        if (!label) {
            return err(
                cardError('INVALID_REQUEST', 'Give the card a name.', {
                    providerMessage: 'label is required by POST /cards/generate',
                }),
            );
        }

        const res = await api.generateCard({
            customerId: input.providerCustomerId,
            brand,
            // Ours, generated before the call and stored with the pending row.
            // Reused verbatim on retry — a fresh one would turn a timeout that
            // actually succeeded into two cards and two charges.
            reference: input.reference,
            amount,
            label,
            // Confirmed to exist and be validated, though absent from the
            // documented body — the API names it in its own error alongside
            // the list of twenty-one accepted values. `cardCurrency` is NOT
            // a field: sending it produced no complaint, which means it was
            // ignored rather than accepted.
            currency,
            type: 'virtual',
        });

        if (!res.ok) return res;

        // Expected to come back PENDING.
        //
        // Payshiga provisions asynchronously: the 201 carries no card
        // number, a zero balance, and a card that 404s on every management
        // endpoint. Nothing here waits or retries — waiting would hold an
        // HTTP request open for an unknown duration, and the webhook is the
        // designed signal. The row is stored PENDING and `card.issued`
        // promotes it.

        // The card's OWN currency wins over the one requested. Until the
        // currency field is confirmed, a dollar request may come back as a
        // naira card, and believing our own input would mislabel every
        // amount shown against it from then on.
        const issuedCurrency =
            (typeof res.value?.currency === 'string' && res.value.currency) ||
            input.initialAmount.currency;

        if (issuedCurrency.toUpperCase() !== input.initialAmount.currency.toUpperCase()) {
            logger.warn('Payshiga issued a card in a different currency than requested', {
                requested: input.initialAmount.currency,
                issued: issuedCurrency,
            });
        }

        return ok(
            toCard(res.value, {
                // Filled in by the service, which owns our row. The adapter
                // does not know Vyre's ids and should not.
                userId: '',
                vyreCardId: '',
                currency: issuedCurrency,
            }),
        );
    }

    async getCard(providerCardId: string): Promise<Result<Card>> {
        const res = await api.getCard(providerCardId);
        if (!res.ok) return res;
        return ok(toCard(res.value, { userId: '', vyreCardId: '', currency: 'NGN' }));
    }

    async revealCard(providerCardId: string): Promise<Result<CardSecrets>> {
        const res = await api.revealCard(providerCardId);
        if (!res.ok) return res;

        const secrets = toSecrets(res.value);
        if (!secrets) {
            // Decryption came back without a usable PAN. Reported rather than
            // returned half-empty, so the user is not shown a blank card and
            // invited to retry something that will not work.
            return err(
                cardError('UNKNOWN', 'We could not read that card right now.', {
                    providerMessage: 'decrypt=true returned no usable pan/cvv/expiry',
                }),
            );
        }
        return ok(secrets);
    }

    async freezeCard(providerCardId: string): Promise<Result<void>> {
        const res = await api.lockCard(providerCardId);
        return res.ok ? ok(undefined) : res;
    }

    async unfreezeCard(providerCardId: string): Promise<Result<void>> {
        const res = await api.unlockCard(providerCardId);
        return res.ok ? ok(undefined) : res;
    }

    async setLabel(providerCardId: string, label: string): Promise<Result<void>> {
        const res = await api.labelCard(providerCardId, label);
        return res.ok ? ok(undefined) : res;
    }

    /* ── Not available ─────────────────────────────────────────────────
       Present and refusing, rather than absent, so that a call site which
       skipped the capability check fails with a sentence explaining itself
       instead of "topUp is not a function".                              */

    async topUp(): Promise<Result<void>> {
        return unsupported('payshiga', 'topUp');
    }

    async withdraw(): Promise<Result<void>> {
        return unsupported('payshiga', 'withdraw');
    }

    async terminateCard(): Promise<Result<void>> {
        return unsupported('payshiga', 'terminateCard');
    }

    /* ── Webhooks ──────────────────────────────────────────────────── */

    verifyWebhook(_raw: Uint8Array, _headers: Record<string, string | string[] | undefined>): WebhookVerification {
        return verifyPayshigaWebhook();
    }

    parseWebhook(body: unknown): NormalizedCardEvent | null {
        return parsePayshigaWebhook(body);
    }
}

export const payshigaAdapter = new PayshigaAdapter();