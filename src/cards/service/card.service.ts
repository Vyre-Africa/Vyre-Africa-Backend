// src/cards/service/card.service.ts
//
// Orchestration. The only file that knows both our database and the port.
//
// ── The division of labour ────────────────────────────────────────────
//
//   the adapter    talks to one provider and translates
//   this service   decides what to do, writes it down, enforces our rules
//   the controller maps a CardErrorCode to an HTTP status, once
//
// Nothing here names a provider. `activeProvider()` issues new cards and the
// `provider` column on a row routes everything else, so the day CARD_PROVIDER
// changes, cards already issued keep working and this file is untouched.
//
// ── Three invariants worth stating before the code ───────────────────
//
//   1. A row exists before the provider is called. A create that times out
//      must not leave a card upstream that we have no record of.
//
//   2. A successful call is not a fact about the card. Both providers
//      evaluated issue asynchronously; the row goes in PENDING and the
//      provider's own event promotes it.
//
//   3. Balances are corrected, not accumulated. Where the provider tells us
//      the balance after an event, that figure wins over any arithmetic of
//      ours — because arithmetic compounds a single missed delivery forever.

import { Prisma } from '@prisma/client';
import { randomUUID } from 'crypto';
import config from '../../config/env.config';
import clog from '../core/log';
import prisma from '../../config/prisma.client';
import type { ProviderCapabilities } from '../core/capabilities';
import { cardError, err, ok, unsupported, type Result } from '../core/errors';
import type { NormalizedCardEvent } from '../core/events';
import type { CardProvider, TransactionPage } from '../core/provider';
import { activeProvider, getProvider } from '../core/registry';
import {
    money,
    type Card,
    type CardBrand,
    type CardSecrets,
    type CardStatus,
    type CardTransaction,
    type CardType,
    type CustomerIdentity,
    type Money,
    type ProviderName,
} from '../core/types';
import { buildCardholderIdentity } from './cardholderIdentity';
import { directionOf, isLedgered, isTerminalEvent, ledgerStatus, nextStatus } from './transitions';
import { registerCardProviders } from '../index';

/**
 * Registration, as a consequence of using cards.
 *
 * `registerCardProviders()` was a boot call expected at the app entrypoint
 * and made nowhere, so the first card operation threw "No card provider
 * registered". Calling it here means anything that reaches this service —
 * the controller, the webhook handler — has its providers registered, and
 * the call is idempotent so a boot call elsewhere is still free.
 *
 * No import cycle: `../index` pulls in the adapters, which reach
 * `service/identityImages` and `service/countryCodes` and never this file.
 */
registerCardProviders();

/* ═══════════════════════════════════════════════════════════════════════
   Row shapes
   ═══════════════════════════════════════════════════════════════════════ */

/**
 * The Card row, structurally.
 *
 * Declared here rather than imported from `@prisma/client` so that this file
 * compiles — and can be typechecked in isolation — before `prisma generate`
 * has run against the new models. `balance` is typed by the one method we
 * use, which Prisma's Decimal satisfies.
 */
interface CardRow {
    id: string;
    userId: string;
    provider: ProviderName;
    providerCardId: string | null;
    reference: string;
    status: CardStatus;
    brand: CardBrand;
    type: CardType;
    label: string | null;
    firstSix: string | null;
    last4: string | null;
    expiryMonth: number | null;
    expiryYear: number | null;
    currency: string;
    balance: { toString(): string };
    createdAt: Date;
    terminatedAt: Date | null;
    terminationReason: string | null;
}

/** A row as the rest of the system sees it. */
function rowToCard(row: CardRow): Card {
    return {
        id: row.id,
        userId: row.userId,
        provider: row.provider,
        // Empty string, not null, so the domain type stays a plain string.
        // Only reachable while a card is PENDING and the provider has not yet
        // answered, and every call site checks the status first.
        providerCardId: row.providerCardId ?? '',
        status: row.status,
        brand: row.brand,
        type: row.type,
        label: row.label,
        firstSix: row.firstSix,
        last4: row.last4,
        expiryMonth: row.expiryMonth,
        expiryYear: row.expiryYear,
        balance: money(row.balance.toString(), row.currency),
        createdAt: row.createdAt,
        terminatedAt: row.terminatedAt,
        terminationReason: row.terminationReason,
    };
}

/* ═══════════════════════════════════════════════════════════════════════
   Requests
   ═══════════════════════════════════════════════════════════════════════ */

export interface IssueCardRequest {
    /** User-visible, for telling several cards apart. */
    label: string;
    /** Decimal string. The opening balance; a card is never created empty. */
    amount: string;
    /** Defaults to USD, which is the only thing Kora issues. */
    currency?: string;
    brand?: CardBrand;
    type?: CardType;
}

/**
 * Statuses that occupy a slot, for both the per-user limit and the
 * provider's account cap.
 *
 * PENDING counts. Leaving it out is the mistake that makes the cap useless:
 * a burst of concurrent requests would each see the same count of ACTIVE
 * cards, all pass, and all issue. FROZEN counts too — a frozen card still
 * exists upstream and the provider is still counting it.
 */
const OCCUPIES_SLOT: CardStatus[] = ['PENDING', 'ACTIVE', 'FROZEN'];

/** Ours, not a provider's. Config so it can move without a deploy. */
const maxCardsPerUser = (): number => Number(config.kora.MAX_CARDS_PER_USER ?? 3);

/**
 * Our idempotency key for an issuance.
 *
 * A UUID with the dashes stripped: 32 characters, no separator a provider
 * might object to, and prefixed so that a reference seen in somebody else's
 * dashboard is identifiable as ours.
 */
const newReference = (kind: 'card' | 'topup' | 'wdl'): string =>
    `vyre_${kind}_${randomUUID().replace(/-/g, '')}`;

/* ═══════════════════════════════════════════════════════════════════════
   Service
   ═══════════════════════════════════════════════════════════════════════ */

class CardService {
    /* ── Cardholder ────────────────────────────────────────────────────
       A separate, explicit step rather than something issueCard does
       quietly. Kora's cardholder create wants a BVN, a selfie and both
       sides of an ID — data Vyre does not hold today — so issuance has to
       be able to say "we need their identity first" as a distinct answer
       instead of failing with whatever the provider makes of a half-filled
       payload.                                                           */

    /**
     * Create the provider-side identity, or return the one we already have.
     *
     * Our own row is checked first and that is the point: on the previous
     * provider a create ran a live KYC check at ₦50 against the business
     * wallet and answered a repeat with `existing: true` while still
     * charging. Asking the provider "do you know this person" is not free,
     * so we remember.
     */
    async ensureCardholder(
        userId: string,
        identity: CustomerIdentity,
    ): Promise<Result<{ providerCustomerId: string; status: string }>> {
        const provider = activeProvider();

        const existing = await prisma.cardProviderCustomer.findUnique({
            where: { userId_provider: { userId, provider: provider.name } },
        });

        if (existing?.status === 'APPROVED') {
            return ok({ providerCustomerId: existing.providerCustomerId, status: 'APPROVED' });
        }

        /**
         * A previous rejection is returned, not retried.
         *
         * Retrying costs money and will fail again on the same data, and this
         * function cannot tell whether the identity passed in differs from
         * the one that was refused. Re-attempting a rejected cardholder is a
         * deliberate act with a cost attached, so it belongs behind its own
         * explicit call rather than happening because a screen was reopened.
         */
        if (existing?.status === 'REJECTED') {
            return err(
                cardError(
                    'KYC_REJECTED',
                    existing.reason || 'We could not verify your identity for a card.',
                    { providerMessage: `cardholder previously rejected by ${provider.name}` },
                ),
            );
        }

        const res = await provider.ensureCustomer(identity);
        if (!res.ok) return res;

        const customer = res.value;

        if (!customer.providerCustomerId) {
            // A provider that returned success without an id leaves nothing
            // to issue a card against. Loud, because it means the mapper is
            // reading the wrong field — the kind of thing that only shows up
            // against a live response.
            clog.error('Provider returned a cardholder with no id', {
                provider: provider.name,
                userId,
            });
            return err(
                cardError('UNKNOWN', 'We could not set up cards for you just now.', {
                    providerMessage: 'ensureCustomer succeeded with an empty providerCustomerId',
                }),
            );
        }

        // Upsert rather than create: two concurrent calls from a double-tapped
        // button would both pass the lookup above, and the unique constraint
        // on (userId, provider) is what stops the second becoming an error
        // the user sees.
        const row = await prisma.cardProviderCustomer.upsert({
            where: { userId_provider: { userId, provider: provider.name } },
            create: {
                userId,
                provider: provider.name,
                providerCustomerId: customer.providerCustomerId,
                status: customer.status,
                reason: customer.reason,
            },
            update: {
                providerCustomerId: customer.providerCustomerId,
                status: customer.status,
                reason: customer.reason,
            },
        });

        clog.info('Cardholder ready', {
            provider: provider.name,
            userId,
            status: row.status,
            // Undefined on a provider that does not say, which is honestly
            // different from false — and it is what tells us whether a KYC
            // fee was actually charged.
            alreadyExisted: customer.alreadyExisted,
        });

        if (row.status === 'REJECTED') {
            return err(
                cardError(
                    'KYC_REJECTED',
                    row.reason || 'We could not verify your identity for a card.',
                ),
            );
        }

        return ok({ providerCustomerId: row.providerCustomerId, status: row.status });
    }

    /**
     * Create the cardholder from what Vyre already holds.
     *
     * The route-facing version of `ensureCardholder`, and the reason that one
     * takes a pre-built identity: this assembles it, that one uses it. The
     * split keeps the identity assembly — which knows about Didit and the
     * user row — out of a method whose job is talking to a card provider.
     *
     * Returns CARDHOLDER_REQUIRED with the missing fields in its message when
     * Vyre does not hold enough, which is the common case rather than the
     * edge: a BVN is required and most users have not submitted one.
     */
    async createCardholderForUser(
        userId: string,
    ): Promise<Result<{ providerCustomerId: string; status: string }>> {
        const draft = await buildCardholderIdentity(userId);
        if (!draft.ok) return draft;

        if (draft.value.missing.length) {
            return err(
                cardError(
                    'CARDHOLDER_REQUIRED',
                    `We need a little more information first: ${draft.value.missing.join(', ')}.`,
                    { providerMessage: `missing: ${draft.value.missing.join('; ')}` },
                ),
            );
        }

        return this.ensureCardholder(userId, draft.value.identity);
    }

    /* ── Issuance ──────────────────────────────────────────────────── */

    async issueCard(userId: string, input: IssueCardRequest): Promise<Result<Card>> {
        const provider = activeProvider();
        const currency = (input.currency ?? 'USD').toUpperCase();

        const cardholder = await prisma.cardProviderCustomer.findUnique({
            where: { userId_provider: { userId, provider: provider.name } },
        });

        if (!cardholder || cardholder.status !== 'APPROVED') {
            return err(
                cardError(
                    'CARDHOLDER_REQUIRED',
                    'We need to verify your identity before issuing a card.',
                    { providerMessage: `no approved cardholder for ${provider.name}` },
                ),
            );
        }

        const limitCheck = await this.checkLimits(userId, provider);
        if (!limitCheck.ok) return limitCheck;

        /**
         * The row goes in first, with our reference, before the provider is
         * called.
         *
         * This ordering is the whole defence against the worst failure an
         * issuance has: the request reaches the provider, a card is created,
         * and the response never comes back. With the row already written,
         * that card is findable — its reference is ours and the reconciler
         * can ask about it. Written afterwards instead, the card exists
         * upstream, is drawn against our issuing float, and nothing in our
         * system knows it is there.
         */
        const reference = newReference('card');

        const row = await prisma.card.create({
            data: {
                userId,
                provider: provider.name,
                reference,
                status: 'PENDING',
                brand: input.brand ?? 'VISA',
                type: input.type ?? 'VIRTUAL',
                label: input.label,
                currency,
                balance: new Prisma.Decimal(0),
            },
        });

        const res = await provider.issueCard({
            providerCustomerId: cardholder.providerCustomerId,
            initialAmount: money(input.amount, currency),
            reference,
            label: input.label,
            brand: input.brand,
            type: input.type,
        });

        if (!res.ok) {
            await this.closeOutFailedIssuance(row.id, reference, res.error);
            return res;
        }

        const issued = res.value;

        /**
         * Whatever the provider said, the balance is not written here.
         *
         * Kora answers a create with `balance: 0` and "Card creation
         * pending" — the opening load has been debited from our issuing float
         * and has not reached the card. Writing the requested amount would
         * show the user money that is not spendable yet; writing the zero is
         * right and the funding event corrects it.
         */
        const updated = await prisma.card.update({
            where: { id: row.id },
            data: {
                providerCardId: issued.providerCardId || reference,
                status: issued.status,
                statusSyncedAt: new Date(),
                ...(issued.firstSix ? { firstSix: issued.firstSix } : {}),
                ...(issued.last4 ? { last4: issued.last4 } : {}),
                ...(issued.expiryMonth ? { expiryMonth: issued.expiryMonth } : {}),
                ...(issued.expiryYear ? { expiryYear: issued.expiryYear } : {}),
                ...(issued.status === 'ACTIVE' ? { issuedAt: new Date() } : {}),
            },
        });

        clog.info('Card issuance accepted', {
            provider: provider.name,
            userId,
            cardId: updated.id,
            reference,
            status: updated.status,
        });

        return ok(rowToCard(updated as CardRow));
    }

    /**
     * What to do with the pending row when the provider refuses.
     *
     * The split is "do we know nothing was created", and it is not the same
     * question as "is this error retryable".
     *
     * A validation failure, a rejected key, a rate limit: the provider
     * answered, and its answer means no card. The row is removed, because
     * leaving it occupies a slot in two different caps and shows the user a
     * card that is being set up and never will be.
     *
     * PROVIDER_UNAVAILABLE with no HTTP status is a timeout or a dropped
     * connection — we do not know whether the request arrived. That row stays
     * PENDING with the reason recorded, and the reference is what lets the
     * reconciler ask the provider which it was.
     */
    private async closeOutFailedIssuance(
        cardId: string,
        reference: string,
        error: { code: string; providerMessage?: string; httpStatus?: number },
    ): Promise<void> {
        /**
         * ALREADY_EXISTS is the one refusal that means the card DOES exist.
         *
         * Kora answers a repeated reference with 409. That happens exactly
         * when a create times out and is retried — so deleting the row here
         * would remove our only record of a card that is live upstream and
         * already drawn against the issuing float. The reference is ours, so
         * the reconciler can resolve it; the row stays.
         */
        const unknownOutcome =
            (error.code === 'PROVIDER_UNAVAILABLE' && !error.httpStatus) ||
            error.code === 'ALREADY_EXISTS';

        if (unknownOutcome) {
            clog.error('Card issuance outcome UNKNOWN — row left pending for reconciliation', {
                cardId,
                reference,
                providerMessage: error.providerMessage,
            });
            await prisma.card.update({
                where: { id: cardId },
                data: { failureReason: `unknown outcome: ${error.providerMessage ?? error.code}` },
            });
            return;
        }

        clog.warn('Card issuance refused — removing the pending row', {
            cardId,
            reference,
            code: error.code,
            providerMessage: error.providerMessage,
        });

        /**
         * A stray delivery for a reference that no longer exists is not a
         * leak: the webhook handler stores every payload before it tries to
         * resolve a card, so an event arriving for a deleted row is kept and
         * logged rather than lost. That is what makes deleting safe.
         */
        await prisma.card.delete({ where: { id: cardId } }).catch(() => undefined);
    }

    /**
     * Both caps, in the order that gives the better message.
     *
     * The user's own limit first: if they are at three cards, that is the
     * useful thing to tell them whether or not the provider account is also
     * full.
     */
    private async checkLimits(userId: string, provider: CardProvider): Promise<Result<void>> {
        const mine = await prisma.card.count({
            where: { userId, status: { in: OCCUPIES_SLOT } },
        });

        if (mine >= maxCardsPerUser()) {
            return err(
                cardError(
                    'CARD_LIMIT_REACHED',
                    `You can have up to ${maxCardsPerUser()} cards at a time. Close one to open another.`,
                ),
            );
        }

        const cap = provider.capabilities.maxActiveCards;
        if (cap === undefined) return ok(undefined);

        const total = await prisma.card.count({
            where: { provider: provider.name, status: { in: OCCUPIES_SLOT } },
        });

        if (total >= cap) {
            /**
             * Operational, so it is logged at error and the user is told
             * something true that is not their fault.
             *
             * Kora's 100 is a pre-certification allowance. The check is
             * racy by nature — two requests at 99 both pass — and that is
             * accepted: the provider is still the hard backstop, and this
             * turns the overwhelming majority of cases from a failed API
             * call during a customer's signup into a message and an alert.
             */
            clog.error('CARD PROVIDER AT CAPACITY — issuance halted', {
                provider: provider.name,
                cap,
                occupied: total,
            });
            return err(
                cardError('PROVIDER_CAPACITY_REACHED', 'New cards are briefly unavailable. We are on it.', {
                    providerMessage: `${provider.name} cap ${cap} reached (${total} occupied)`,
                }),
            );
        }

        /** Early warning, well before the wall. */
        if (total >= cap * 0.9) {
            clog.warn('Card provider nearing capacity', {
                provider: provider.name,
                cap,
                occupied: total,
            });
        }

        return ok(undefined);
    }

    /* ── Reads ─────────────────────────────────────────────────────── */

    /**
     * The user's cards, from our rows alone.
     *
     * No provider call, deliberately. A list screen with four cards would be
     * four upstream requests on every open, against an API with a rate limit,
     * to refresh data the webhook stream already maintains. `balanceSyncedAt`
     * on each row is what lets the client say how fresh it is instead of
     * implying certainty.
     */
    async listCards(userId: string): Promise<Card[]> {
        const rows = await prisma.card.findMany({
            where: { userId },
            orderBy: { createdAt: 'desc' },
        });
        return (rows as CardRow[]).map(rowToCard);
    }

    /** Ownership is checked here, once, so no caller has to remember to. */
    private async own(userId: string, cardId: string): Promise<Result<CardRow>> {
        const row = await prisma.card.findFirst({ where: { id: cardId, userId } });
        if (!row) {
            // Deliberately the same answer as a card that does not exist.
            // Distinguishing them tells a stranger that a card id is real.
            return err(cardError('CARD_NOT_FOUND', 'We could not find that card.'));
        }
        return ok(row as CardRow);
    }

    async getCard(userId: string, cardId: string): Promise<Result<Card>> {
        const row = await this.own(userId, cardId);
        if (!row.ok) return row;
        return ok(rowToCard(row.value));
    }

    /**
     * Re-read a card from the provider and correct our row.
     *
     * The repair path for a lost webhook, and the reason a card stuck PENDING
     * is recoverable: Kora identifies cards by the reference we supplied, so
     * a card can be asked about even when the create response never arrived.
     *
     * Not called on a read. Called by the reconciliation job, and by a
     * support action.
     */
    async syncCard(cardId: string): Promise<Result<Card>> {
        const row = (await prisma.card.findUnique({ where: { id: cardId } })) as CardRow | null;
        if (!row) return err(cardError('CARD_NOT_FOUND', 'We could not find that card.'));

        const provider = getProvider(row.provider);
        const handle = row.providerCardId ?? row.reference;

        const res = await provider.getCard(handle);
        if (!res.ok) return res;

        const live = res.value;
        const now = new Date();

        /**
         * A terminal status is never overwritten, even by the provider.
         *
         * Reading ACTIVE for a card our row says is TERMINATED means the
         * provider has the wrong card or the reference is being reused — both
         * worth looking at, neither worth acting on by resurrecting it.
         */
        const keepStatus = row.status === 'TERMINATED' || row.status === 'EXPIRED';
        if (keepStatus && live.status !== row.status) {
            clog.warn('Provider disagrees with a terminal card status — keeping ours', {
                cardId,
                ours: row.status,
                theirs: live.status,
            });
        }

        const updated = await prisma.card.update({
            where: { id: cardId },
            data: {
                ...(keepStatus ? {} : { status: live.status }),
                statusSyncedAt: now,
                balance: new Prisma.Decimal(live.balance.amount),
                balanceSyncedAt: now,
                ...(live.providerCardId ? { providerCardId: live.providerCardId } : {}),
                ...(live.firstSix ? { firstSix: live.firstSix } : {}),
                ...(live.last4 ? { last4: live.last4 } : {}),
                ...(live.expiryMonth ? { expiryMonth: live.expiryMonth } : {}),
                ...(live.expiryYear ? { expiryYear: live.expiryYear } : {}),
                ...(live.status === 'ACTIVE' && row.status === 'PENDING'
                    ? { issuedAt: now, failureReason: null }
                    : {}),
            },
        });

        return ok(rowToCard(updated as CardRow));
    }

    /**
     * Re-read whichever card an event referred to.
     *
     * The unsigned-provider path. With no signature the request body cannot
     * be trusted with an amount, so it is used only to decide WHICH card to
     * ask the provider about, and the answer comes from the API. Returns
     * false when nothing matches, which the handler records rather than
     * treating as a failure.
     */
    async syncByProviderRef(
        providerName: ProviderName,
        providerCardId: string,
    ): Promise<boolean> {
        const card = (await prisma.card.findFirst({
            where: {
                provider: providerName,
                OR: [{ providerCardId }, { reference: providerCardId }],
            },
            select: { id: true },
        })) as { id: string } | null;

        if (!card) return false;

        const res = await this.syncCard(card.id);
        return res.ok;
    }

    /* ── Reveal ────────────────────────────────────────────────────── */

    /**
     * PAN and CVV, on their own path.
     *
     * Read the rules on `CardSecrets` before changing anything in this
     * method. The arrangement of these few lines is the rules, not decoration:
     *
     *   the audit line is BEFORE the provider call, not after. Once the
     *   secrets exist in this frame, any statement that can throw puts them
     *   inside a stack capture — Sentry records local variables — so nothing
     *   avoidable happens while they are live
     *
     *   there is no try/catch. Adapters return Result and do not throw, so a
     *   catch block here would add nothing except a frame holding the
     *   secrets at the moment an exception is being serialised
     *
     *   the result is returned without being read, logged, copied, counted
     *   or cached. Not in Redis, not in a TanStack query on the client, not
     *   in a column however encrypted
     */
    async revealCard(userId: string, cardId: string): Promise<Result<CardSecrets>> {
        const owned = await this.own(userId, cardId);
        if (!owned.ok) return owned;

        const card = owned.value;
        const provider = getProvider(card.provider);

        if (!provider.capabilities.canReveal) {
            return unsupported(provider.name, 'revealCard');
        }

        if (card.status === 'TERMINATED' || card.status === 'EXPIRED') {
            return err(cardError('CARD_TERMINATED', 'That card is closed.'));
        }

        if (card.status === 'PENDING' || !card.providerCardId) {
            return err(
                cardError('INVALID_REQUEST', 'That card is still being set up. Try again shortly.'),
            );
        }

        // Metadata only, and before the call. "Who revealed which card, when"
        // is the one question that cannot be reconstructed afterwards.
        clog.info('Card reveal requested', {
            userId,
            cardId,
            provider: provider.name,
        });

        return provider.revealCard(card.providerCardId);
    }

    /* ── Freeze ────────────────────────────────────────────────────── */

    async freezeCard(userId: string, cardId: string): Promise<Result<Card>> {
        const owned = await this.own(userId, cardId);
        if (!owned.ok) return owned;

        const card = owned.value;

        if (card.status === 'TERMINATED' || card.status === 'EXPIRED') {
            return err(cardError('CARD_TERMINATED', 'That card is closed.'));
        }
        if (card.status === 'FROZEN') return ok(rowToCard(card));
        if (card.status !== 'ACTIVE' || !card.providerCardId) {
            return err(
                cardError('INVALID_REQUEST', 'That card is still being set up. Try again shortly.'),
            );
        }

        const res = await getProvider(card.provider).freezeCard(card.providerCardId);
        if (!res.ok) return res;

        const updated = await prisma.card.update({
            where: { id: card.id },
            data: { status: 'FROZEN', frozenAt: new Date(), statusSyncedAt: new Date() },
        });

        return ok(rowToCard(updated as CardRow));
    }

    async unfreezeCard(userId: string, cardId: string): Promise<Result<Card>> {
        const owned = await this.own(userId, cardId);
        if (!owned.ok) return owned;

        const card = owned.value;

        if (card.status === 'TERMINATED' || card.status === 'EXPIRED') {
            return err(cardError('CARD_TERMINATED', 'That card is closed.'));
        }
        if (card.status === 'ACTIVE') return ok(rowToCard(card));
        if (card.status !== 'FROZEN' || !card.providerCardId) {
            return err(
                cardError('INVALID_REQUEST', 'That card is still being set up. Try again shortly.'),
            );
        }

        const res = await getProvider(card.provider).unfreezeCard(card.providerCardId);
        if (!res.ok) return res;

        const updated = await prisma.card.update({
            where: { id: card.id },
            data: { status: 'ACTIVE', frozenAt: null, statusSyncedAt: new Date() },
        });

        return ok(rowToCard(updated as CardRow));
    }

    /* ── Terminate ─────────────────────────────────────────────────── */

    /**
     * Irreversible, and it moves money: both providers return the remaining
     * balance to the issuing float.
     *
     * The status is written as soon as the provider accepts, because the user
     * needs to see that their card is closed. The BALANCE is not zeroed here
     * — the termination event carries the figure that left, and zeroing it
     * now would lose the amount. A card that dies holding $40 must not simply
     * show nothing.
     */
    async terminateCard(userId: string, cardId: string, reason?: string): Promise<Result<Card>> {
        const owned = await this.own(userId, cardId);
        if (!owned.ok) return owned;

        const card = owned.value;
        const provider = getProvider(card.provider);

        if (!provider.capabilities.canTerminate) {
            return unsupported(provider.name, 'terminateCard');
        }
        if (card.status === 'TERMINATED' || card.status === 'EXPIRED') {
            return ok(rowToCard(card));
        }
        if (!card.providerCardId) {
            return err(
                cardError('INVALID_REQUEST', 'That card is still being set up. Try again shortly.'),
            );
        }

        const res = await provider.terminateCard!(card.providerCardId);
        if (!res.ok) return res;

        const updated = await prisma.card.update({
            where: { id: card.id },
            data: {
                status: 'TERMINATED',
                terminatedAt: new Date(),
                terminationReason: reason ?? 'Closed by cardholder',
                statusSyncedAt: new Date(),
            },
        });

        clog.info('Card terminated', { userId, cardId, provider: provider.name });

        return ok(rowToCard(updated as CardRow));
    }

    /* ── Money ─────────────────────────────────────────────────────── */

    /**
     * Add funds.
     *
     * `idempotencyKey` is the caller's to supply and reuse. Generated fresh
     * here on every attempt, a retried top-up after a timeout funds the card
     * twice — and unlike a failed issuance, there is nothing to reconcile
     * afterwards that would make the second one obviously wrong.
     *
     * The balance is NOT written on success. The funding webhook carries the
     * provider's own post-event figure, and adding the amount here as well
     * would count it twice.
     */
    async topUp(
        userId: string,
        cardId: string,
        amount: string,
        idempotencyKey?: string,
    ): Promise<Result<void>> {
        return this.moveMoney(userId, cardId, amount, 'topup', idempotencyKey);
    }

    async withdraw(
        userId: string,
        cardId: string,
        amount: string,
        idempotencyKey?: string,
    ): Promise<Result<void>> {
        return this.moveMoney(userId, cardId, amount, 'wdl', idempotencyKey);
    }

    private async moveMoney(
        userId: string,
        cardId: string,
        amount: string,
        kind: 'topup' | 'wdl',
        idempotencyKey?: string,
    ): Promise<Result<void>> {
        const owned = await this.own(userId, cardId);
        if (!owned.ok) return owned;

        const card = owned.value;
        const provider = getProvider(card.provider);
        const capability: keyof ProviderCapabilities = kind === 'topup' ? 'canTopUp' : 'canWithdraw';

        if (!provider.capabilities[capability]) {
            return unsupported(provider.name, kind === 'topup' ? 'topUp' : 'withdraw');
        }
        if (card.status === 'TERMINATED' || card.status === 'EXPIRED') {
            return err(cardError('CARD_TERMINATED', 'That card is closed.'));
        }
        if (card.status !== 'ACTIVE' || !card.providerCardId) {
            return err(
                cardError('INVALID_REQUEST', 'That card is not ready for this yet.'),
            );
        }

        const value = Number(amount);
        if (!Number.isFinite(value) || value <= 0) {
            return err(cardError('INVALID_REQUEST', 'Enter an amount greater than zero.'));
        }

        /**
         * A withdrawal is checked against our own cached balance before the
         * call, which is a courtesy and not a guarantee — the cache can be
         * stale, so the provider remains the authority and its rejection is
         * the real answer. Worth doing anyway: it turns the common mistake
         * into an instant, clear message rather than a round trip.
         */
        if (kind === 'wdl' && Number(card.balance.toString()) < value) {
            return err(
                cardError('INSUFFICIENT_FUNDS', 'That is more than the card holds.'),
            );
        }

        const reference = idempotencyKey ?? newReference(kind);
        const amountMoney: Money = money(amount, card.currency);
        const fn = kind === 'topup' ? provider.topUp! : provider.withdraw!;

        const res = await fn.call(provider, card.providerCardId, amountMoney, reference);
        if (!res.ok) return res;

        clog.info(kind === 'topup' ? 'Card top-up accepted' : 'Card withdrawal accepted', {
            userId,
            cardId,
            reference,
            // The amount is fine to log. It is the card number that is not.
            amount,
            currency: card.currency,
        });

        return ok(undefined);
    }

    /* ── History ───────────────────────────────────────────────────── */

    /**
     * From OUR table, always.
     *
     * Not from the provider, even where it can filter by card. This table is
     * built from the webhook stream and is the only source that works across
     * providers: the previous one could only return the entire business
     * ledger, so serving a user's history from it meant paging every
     * transaction the company had ever made.
     *
     * `canFilterTransactionsByCard` exists for reconciliation — comparing our
     * rows against theirs on a schedule, where paging is acceptable because
     * nobody is waiting.
     */
    async listTransactions(
        userId: string,
        cardId: string,
        opts?: { limit?: number; before?: Date },
    ): Promise<Result<CardTransaction[]>> {
        const owned = await this.own(userId, cardId);
        if (!owned.ok) return owned;

        const rows = await prisma.cardTransaction.findMany({
            where: {
                cardId,
                ...(opts?.before ? { occurredAt: { lt: opts.before } } : {}),
            },
            orderBy: { occurredAt: 'desc' },
            take: Math.min(opts?.limit ?? 50, 100),
        });

        return ok(
            rows.map((r: any) => ({
                id: r.id,
                cardId: r.cardId,
                direction: r.direction,
                status: r.status,
                amount: money(r.amount.toString(), r.currency),
                fee: money(r.fee.toString(), r.currency),
                chargedAmount: r.chargedAmount
                    ? money(r.chargedAmount.toString(), r.currency)
                    : null,
                description: r.description,
                reason: r.reason,
                reference: r.reference,
                occurredAt: r.occurredAt,
            })),
        );
    }

    /** Provider-side history, for the reconciler. Never for a screen. */
    async providerTransactions(
        cardId: string,
        cursor?: string,
    ): Promise<Result<TransactionPage>> {
        const row = (await prisma.card.findUnique({ where: { id: cardId } })) as CardRow | null;
        if (!row) return err(cardError('CARD_NOT_FOUND', 'We could not find that card.'));

        const provider = getProvider(row.provider);
        if (!provider.capabilities.canFilterTransactionsByCard) {
            return unsupported(provider.name, 'listTransactions(byCard)');
        }

        return provider.listTransactions!(row.providerCardId ?? row.reference, cursor);
    }

    /* ── Events ────────────────────────────────────────────────────── */

    /**
     * Apply a verified, deduplicated event. Called only by the webhook
     * handler, which has already stored the raw payload and claimed the
     * eventId.
     *
     * Returns what happened, so the handler can record it:
     *
     *   applied   the card was updated
     *   no_card   nothing here matches — kept, not an error (see below)
     *
     * `no_card` is a real and expected outcome. An event can arrive for a
     * card issued outside this system, for a reference whose pending row was
     * removed after a definite rejection, or before our own create response
     * has been written. The payload is already stored, so none of those lose
     * anything.
     */
    async applyEvent(
        providerName: ProviderName,
        event: NormalizedCardEvent,
        balanceAfter?: string | null,
    ): Promise<'applied' | 'no_card'> {
        /**
         * Resolved on either handle.
         *
         * On Kora `providerCardId` IS our reference, so both columns match
         * and either would do. On a provider that mints its own id, an event
         * arriving before our create response is written has only the
         * reference to go on — so both are tried, and in that order.
         */
        const card = (await prisma.card.findFirst({
            where: {
                provider: providerName,
                OR: [{ providerCardId: event.providerCardId }, { reference: event.providerCardId }],
            },
        })) as CardRow | null;

        if (!card) return 'no_card';

        const status = nextStatus(card.status, event);
        const now = new Date();

        const update: Record<string, unknown> = {};

        if (status && status !== card.status) {
            update.status = status;
            update.statusSyncedAt = now;

            if (status === 'ACTIVE' && card.status === 'PENDING') {
                update.issuedAt = now;
                update.failureReason = null;
            }
            if (status === 'FROZEN') update.frozenAt = now;
            if (status === 'ACTIVE') update.frozenAt = null;
            if (status === 'TERMINATED' || status === 'EXPIRED') {
                update.terminatedAt = now;
                update.terminationReason =
                    event.reason ??
                    (event.type === 'card.issued'
                        ? 'Issuance failed'
                        : event.type === 'card.expired'
                          ? 'Expired'
                          : 'Terminated by provider');
            }
        }

        /**
         * Expiry, the BIN and the last four arrive on the issuance event and
         * nowhere else — Kora's create response carries none of them. This is
         * the only chance to fill them without an extra call.
         */
        if (event.type === 'card.issued' && event.status === 'SUCCESS') {
            const raw = (event.raw as { data?: Record<string, unknown> } | undefined)?.data ?? {};
            const firstSix = raw.first_six ?? raw.firstSix;
            const last4 = raw.last_four ?? raw.last4;
            if (typeof firstSix === 'string' && firstSix) update.firstSix = firstSix;
            if (typeof last4 === 'string' && last4) update.last4 = last4;
        }

        /**
         * ── Balance ───────────────────────────────────────────────────
         *
         * Three cases, in strict order of trust.
         *
         *   The provider stated the balance after the event. Set it, and
         *   stamp balanceSyncedAt — this figure is theirs, so a missed
         *   delivery before it is now harmless. Kora's `card_balance`.
         *
         *   It did not, but the event moved a known amount. Adjust, and leave
         *   balanceSyncedAt alone, so the row keeps saying when it was last
         *   actually confirmed. Safe only because the handler has already
         *   claimed this eventId — an arithmetic adjustment applied twice is
         *   wrong forever.
         *
         *   The card died. Both providers return the remainder to the issuing
         *   float, so the card itself holds nothing; the amount that left is
         *   recorded on the ledger row below, where it can be accounted for.
         */
        const terminal = isTerminalEvent(event.type) && event.status === 'SUCCESS';
        const balanceBefore = card.balance.toString();

        if (terminal) {
            update.balance = new Prisma.Decimal(0);
            update.balanceSyncedAt = now;
        } else if (balanceAfter !== undefined && balanceAfter !== null) {
            update.balance = new Prisma.Decimal(balanceAfter);
            update.balanceSyncedAt = now;
        } else if (event.status === 'SUCCESS' && event.amount && isLedgered(event.type)) {
            const delta = new Prisma.Decimal(event.amount.amount);
            update.balance =
                directionOf(event.type) === 'CREDIT' ? { increment: delta } : { decrement: delta };
        }

        const ledgerRow = this.ledgerRowFor(card, event, {
            balanceAfter,
            balanceBefore,
            terminal,
        });

        await prisma.$transaction(async (tx: any) => {
            if (Object.keys(update).length > 0) {
                await tx.card.update({ where: { id: card.id }, data: update });
            }
            if (ledgerRow) {
                /**
                 * Upsert, not create.
                 *
                 * The handler's eventId claim is the primary defence, and this
                 * is the second: a provider can send the same transaction
                 * under two different delivery ids — a charge and its
                 * settlement, a retry under a new envelope — and the compound
                 * unique on (cardId, reference, eventType) is what keeps that
                 * one row rather than two.
                 */
                await tx.cardTransaction.upsert({
                    where: {
                        cardId_reference_eventType: {
                            cardId: card.id,
                            reference: ledgerRow.reference,
                            eventType: ledgerRow.eventType,
                        },
                    },
                    create: { cardId: card.id, ...ledgerRow },
                    update: {
                        status: ledgerRow.status,
                        balanceAfter: ledgerRow.balanceAfter,
                        reason: ledgerRow.reason,
                    },
                });
            }
        });

        clog.info('Card event applied', {
            provider: providerName,
            cardId: card.id,
            event: event.type,
            eventStatus: event.status,
            ...(status ? { status } : {}),
        });

        return 'applied';
    }

    private ledgerRowFor(
        card: CardRow,
        event: NormalizedCardEvent,
        ctx: { balanceAfter?: string | null; balanceBefore: string; terminal: boolean },
    ) {
        if (!isLedgered(event.type)) return null;

        /**
         * A reference is required — it is half of the idempotency key.
         *
         * Falling back to the eventId rather than inventing one: it is unique
         * per delivery and already deduplicated upstream, so a lifecycle
         * event with no transaction of its own still gets exactly one row.
         */
        const reference = event.reference ?? event.eventId;

        /**
         * On a termination the amount is the money that LEFT the card, which
         * the event may state (`balanceBeforeTermination`) and otherwise is
         * our last known balance. Zero would be the convenient answer and a
         * false one: it would show a card closing with nothing on it.
         */
        const amountStr = ctx.terminal
            ? (event.balanceBeforeTermination?.amount ?? ctx.balanceBefore)
            : (event.amount?.amount ?? '0');

        const currency = event.amount?.currency ?? card.currency;

        return {
            eventType: event.type as string,
            direction: directionOf(event.type),
            status: ledgerStatus(event.status),
            amount: new Prisma.Decimal(amountStr),
            fee: new Prisma.Decimal('0'),
            currency,
            chargedAmount: event.chargedAmount
                ? new Prisma.Decimal(event.chargedAmount.amount)
                : null,
            balanceAfter: ctx.terminal
                ? new Prisma.Decimal(0)
                : ctx.balanceAfter !== undefined && ctx.balanceAfter !== null
                  ? new Prisma.Decimal(ctx.balanceAfter)
                  : null,
            description: event.description ?? null,
            reason: event.reason ?? null,
            reference,
            occurredAt: event.occurredAt,
        };
    }
}

export const cardService = new CardService();

/* ═══════════════════════════════════════════════════════════════════════
   Config this file reads
   ═══════════════════════════════════════════════════════════════════════

   MAX_CARDS_PER_USER    optional, defaults to 3. Ours, not a provider's.

   Everything else it needs comes through the registry: CARD_PROVIDER picks
   who issues, and each adapter reads its own keys.
   ══════════════════════════════════════════════════════════════════════ */