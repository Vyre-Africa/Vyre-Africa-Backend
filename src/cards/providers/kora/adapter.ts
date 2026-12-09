// src/cards/providers/kora/adapter.ts
//
// Kora, behind the port.
//
// Everything Kora-shaped stops here. Above this file there is a CardProvider
// and nothing else.

import config from '../../../config/env.config';
import clog from '../../core/log';
import { NO_CAPABILITIES, type ProviderCapabilities } from '../../core/capabilities';
import { cardError, err, ok, unsupported, type Result } from '../../core/errors';
import type { NormalizedCardEvent } from '../../core/events';
import type {
    CardProvider,
    IssueCardInput,
    TransactionPage,
    WebhookVerification,
} from '../../core/provider';
import type {
    Card,
    CardBrand,
    CardSecrets,
    CardType,
    CustomerIdentity,
    Money,
    ProviderCustomer,
} from '../../core/types';
import * as api from './client';
import { parseKoraWebhook, verifyKoraWebhook } from './events';
import { toAlpha2 } from '../../service/countryCodes';
import { fetchImageAsBase64 } from '../../service/identityImages';
import { toCard, toCardEvent, toCardholder, toCardholderPayload, toSecrets } from './mapper';

/**
 * ── What Kora can do ──────────────────────────────────────────────────
 *
 * Markedly more than the previous provider, and the two that matter most
 * are the ones it could not do at all:
 *
 *   canFilterTransactionsByCard — per-card history over the API, so a
 *   card's record can be RECONCILED rather than merely accumulated from
 *   webhooks. A missed delivery stops being a permanently missing row.
 *
 *   canTerminate — a documented, irreversible end, with the remaining
 *   balance returned to the issuing float. Previously a user's only way to
 *   stop a card was to freeze it.
 *
 * `canLabel` is the one regression, and a small one: Kora has no label
 * concept, so labels live on our own row and the provider never needs to
 * know.
 */
const CAPABILITIES: ProviderCapabilities = {
    ...NO_CAPABILITIES,

    canReveal: true,
    canTopUp: true,
    canWithdraw: true,
    canTerminate: true,
    canListTransactions: true,
    canFilterTransactionsByCard: true,

    // No label endpoint. Stored on our row instead.
    canLabel: false,

    // "only virtual cards can be issued for now" — their words.
    canIssuePhysical: false,

    /**
     * ⚠ Declared true, and the verification fails CLOSED.
     *
     * Kora signs webhooks by convention, but the card documentation does not
     * say so and the scheme in events.ts is therefore unconfirmed. If it is
     * wrong, every delivery is rejected — loud and immediate — rather than
     * forged ones being accepted on an endpoint that credits a card.
     *
     * Confirm against the first real delivery, then this needs no change.
     */
    hasSignedWebhooks: true,

    /**
     * CONFIRMED against the live API: `country_identity.type: national_id is
     * not a valid option`. A Nigerian cardholder needs a BVN, and a NIN —
     * however obtained, including out of a passport's MRZ — does not
     * substitute.
     */
    requiresBvnForNigeria: true,

    /**
     * 100 until PCI DSS certification completes — agreed with Kora, not a
     * documented API limit.
     *
     * Checked before issuing so that card 101 is a waitlist message and an
     * alert to us, rather than a 4xx in front of a customer who was just
     * told their card was on its way. Configurable, because the number is a
     * commercial arrangement and will change.
     */
    maxActiveCards: Number(config.kora.KORA_MAX_ACTIVE_CARDS ?? 100),
};

/** Kora issues USD and nothing else — stated plainly in their overview. */
const SUPPORTED_CURRENCIES = new Set(['USD']);

/** No VERVE. Lowercase on the wire. */
const WIRE_BRAND: Partial<Record<CardBrand, 'visa' | 'mastercard'>> = {
    VISA: 'visa',
    MASTERCARD: 'mastercard',
};

class KoraAdapter implements CardProvider {
    readonly name = 'kora' as const;
    readonly capabilities = CAPABILITIES;

    /* ── Cardholder ────────────────────────────────────────────────── */

    async ensureCustomer(identity: CustomerIdentity): Promise<Result<ProviderCustomer>> {
        // Kora's requirements are strictly heavier than the previous
        // provider's, and all three of these are REQUIRED rather than
        // optional. Caught here because a missing one produces a 400 listing
        // field names, which is not a sentence to show a user — and because
        // the fix for each is a different product change.
        const missing: string[] = [];
        if (!identity.idType) missing.push('identity document type');
        if (!identity.idNumber) missing.push('identity document number');

        /**
         * Required, confirmed against the live validator — which calls it
         * `phone_number` and rejects the documented `phone` outright.
         *
         * Guarded here rather than left to Kora so the failure names
         * something a screen can ask for.
         */
        if (!identity.phoneNumber) missing.push('phone number');

        /**
         * Live validator minimums, none of them documented:
         *
         *   identity.number            ≥ 6 characters
         *   country_identity.number    ≥ 6 characters
         *   address.street/city/state  ≥ 2 characters each
         *   card_holder_reference      ≥ 15 characters
         *
         * A NIN is 11 digits and a BVN 11, so both clear the ≥6 comfortably.
         * The ≥2 on address parts is the one that will bite: a city recorded
         * as a single letter, or a state abbreviated to one, fails a
         * validation nobody would predict.
         */
        if (identity.idNumber && identity.idNumber.length < 6) {
            missing.push('a longer ID document number (minimum 6 characters)');
        }
        for (const [label, value] of [
            ['street address', identity.address.line1],
            ['city', identity.address.city],
            ['state', identity.address.state],
        ] as const) {
            if (value && value.trim().length < 2) missing.push(`a longer ${label} (minimum 2 characters)`);
        }

        /**
         * Required, and no longer defaulted.
         *
         * This used to fall back to 'male' so that a payload could be
         * assembled, which was the wrong trade: a guessed gender is wrong
         * about a person, and it contradicts the submitted document in
         * roughly half of the cases where it is guessed — which is precisely
         * the sort of inconsistency an identity check exists to catch. A
         * rejection for that reason is far harder to debug than a missing
         * field named here.
         *
         * Didit supplies it as M/F, so in practice this is only ever asked of
         * somebody whose document did not show one (Didit's `U`).
         */
        if (!identity.gender) missing.push('gender');

        /**
         * ── country_identity: BVN or NIN ──────────────────────────────
         *
         * Kora's `country_identity.type` accepts `bvn` and `national_id`, and
         * the documentation marks the second "for non-Nigerian cardholder".
         * It never says BVN is mandatory for Nigeria, which is the gap this
         * code sits in.
         *
         * BVN is preferred when we have one, because it is the documented
         * path. NIN is used when we do not, because it is the one we can
         * actually obtain — Didit's verification already carries the document
         * number, so a cardholder can be created from data the user has
         * already given rather than from a new screen asking for a BVN.
         *
         * ⚠ UNCONFIRMED for country NG, and it fails LOUDLY rather than
         * quietly: Kora either accepts it or answers 400 naming the field, at
         * which point the only options are to collect a BVN or to ask Kora to
         * enable national_id for Nigerian cardholders. Settle it with one
         * sandbox call before a customer meets it — a rejection here is a
         * person told their card is coming and then told it is not.
         */
        const country = identity.address.country.toUpperCase();

        /**
         * ── CONFIRMED: Nigeria requires a BVN ────────────────────────
         *
         * Settled against the live API, which answered:
         *
         *   country_identity.type: national_id is not a valid option
         *
         * That is an enum rejection, not a country rule — so `national_id`
         * is not accepted here at all, whatever their field table says about
         * it being "for non-Nigerian cardholder".
         *
         * This used to send the NIN as `national_id` and warn that a 400
         * would settle it. It did. So the guess is replaced by the answer:
         * a Nigerian cardholder needs a BVN, and a NIN — however it was
         * obtained, including out of a passport's MRZ — does not substitute.
         *
         * Sending the NIN under `type: 'bvn'` would pass the enum check and
         * is not an option: it would assert to a regulated counterparty that
         * an eleven-digit NIN is a BVN, and the verification would fail
         * against the wrong registry anyway.
         */
        const useBvn = Boolean(identity.bvn);
        const countryIdentityNumber = identity.bvn ?? identity.nin;

        if (!identity.bvn) {
            missing.push(
                identity.nin
                    ? 'a BVN (Kora rejects national_id — a NIN cannot be used for country_identity)'
                    : 'a BVN',
            );
        }

        if (missing.length) {
            return err(
                cardError('INVALID_REQUEST', 'We need a few more details before issuing a card.', {
                    providerMessage: `kora cardholder requires: ${missing.join(', ')}`,
                }),
            );
        }



        /**
         * ── Three image REFERENCES, which base64 does NOT solve ───────
         *
         * selfie_reference, id_front_reference and id_back_reference are
         * handles to something uploaded through an endpoint that is not in
         * the public documentation — their sidebar links an "Uploading
         * Supporting Documents" page that is not reachable. All three are
         * marked Required, which is worth doubting: it would mean sending the
         * front of the document twice, once inline as `identity.image` and
         * once as a handle.
         *
         * ── Checked BEFORE the image is fetched ───────────────────────
         *
         * Order matters. Downloading and recompressing somebody's ID
         * photograph and then failing on a field we were never going to have
         * is wasted work on the one object in this flow that should be touched
         * as little as possible, and it holds those bytes in memory for no
         * reason whatsoever.
         *
         * ── Named, not silently empty ─────────────────────────────────
         *
         * This replaced `refs.x ?? ''` reading off a cast to a shape
         * CustomerIdentity did not have — so nothing could ever populate it,
         * and three Required fields went out empty on every call. Kora would
         * reject that as a validation error about a field name, and the one
         * thing such an error does not say is that the upload step was never
         * built.
         *
         * `identityImages.ts` already prepares base64 for the back and the
         * selfie, so nothing has to be re-photographed on the day the
         * endpoint is known.
         *
         * To find out whether Kora enforces these when `identity.image` is
         * populated, pass empty strings explicitly through `imageReferences`
         * from the probe. Deliberate there; accidental here.
         */
        const refs = identity.imageReferences ?? {};
        const suppliedRefs = (['selfie', 'idFront', 'idBack'] as const).filter(
            (k) => refs[k] !== undefined,
        );

        /**
         * Not a blocker. This used to return early when any reference was
         * missing, which made the base64-only shape unreachable — and since
         * the references cannot be produced yet, that meant no cardholder
         * could be created at all. Blocking the one shape we CAN send, on
         * account of a field their own table contradicts itself about, is the
         * wrong trade.
         *
         * So it proceeds and says what it sent. Kora's answer is the real
         * test, and a 400 naming a reference field is now a finding rather
         * than a mystery: it would mean the references are genuinely enforced
         * and the upload endpoint is a hard dependency.
         */
        if (suppliedRefs.length === 0) {
            /**
             * ── Evidence that this is fine ────────────────────────────
             *
             * A live cardholder create with no reference fields at all came
             * back 422 listing, in detail: gender, address.street,
             * address.city, address.state, country_identity.type,
             * country_identity.number, identity.type, identity.number and
             * "identity.image is not allowed to be empty".
             *
             * It did NOT mention selfie_reference, id_front_reference or
             * id_back_reference — while complaining about their immediate
             * siblings inside the same `identity` object. A validator that
             * reports `identity.number` and `identity.image` in the same
             * breath is traversing that object; the two reference fields
             * beside them being absent drew no complaint at all.
             *
             * So `identity.image` is required and the three references are
             * not, whatever their field table says. Logged at info rather
             * than warn accordingly.
             *
             * Still short of certain: a validator can stop early, and a
             * reference could be enforced after validation during actual
             * provisioning. Only a successful create settles it, which is why
             * the shape is still reported.
             */
            clog.info(
                'Kora cardholder: sending the base64-only shape (identity.image, no references). ' +
                    'Live validation did not require the reference fields.',
            );
        } else if (suppliedRefs.length < 3) {
            clog.warn('Kora cardholder: only some image references supplied', {
                supplied: suppliedRefs,
            });
        }

        /**
         * ── identity.image ────────────────────────────────────────────
         *
         * Base64, and the one image field Kora will take as bytes — so this
         * is converted here, from the document URL the domain carries.
         *
         * Done in the adapter rather than by the caller because it is a
         * translation and nothing else: Kora wants base64, the rest of the
         * system has a URL, and no other provider needs to know that. The
         * fetch enforces an https allowlist and a size budget, and never logs
         * the URL — Didit's links are signed, which makes the query string a
         * credential.
         */
        let identityImageBase64 = '';

        if (identity.documentImageBase64) {
            // Already in hand. No fetch, no allowlist, no round trip — and
            // it is what makes this call runnable from an end-to-end script.
            identityImageBase64 = identity.documentImageBase64;
        } else if (identity.documentUrl) {
            const image = await fetchImageAsBase64(identity.documentUrl, 'id_front');
            if (!image.ok) return image;
            identityImageBase64 = image.value;
        } else {
            // Required by Kora, so this will fail upstream. Said here, where
            // the reason is legible, rather than arriving as a 400 naming a
            // field nobody recognises.
            clog.warn('Kora cardholder: no documentUrl — identity.image will be empty');
        }

        /**
         * Assembled by `toCardholderPayload`, which is pure and tested.
         *
         * The conditional fields are the point: a reference left undefined is
         * omitted from the JSON, a reference supplied is sent as given — so
         * one adapter serves both of the shapes their table describes, and
         * `scripts/cardholder-payload.test.ts` asserts that without making a
         * call.
         *
         * `documentCountry` runs through toAlpha2 because Didit's
         * issuing_state is alpha-3 while Kora wants alpha-2; it passes
         * alpha-2 through untouched, and falls back to the address country,
         * which is right far more often than not.
         */
        const res = await api.createCardholder(
            toCardholderPayload(identity, {
                imageBase64: identityImageBase64,
                useBvn,
                countryIdentityNumber: countryIdentityNumber!,
                addressCountry: country,
                documentCountry: toAlpha2(identity.documentCountry) ?? country,
                koraIdType: KORA_ID_TYPE[identity.idType!] ?? 'nin',
            }),
        );

        if (!res.ok) return res;

        const customer = toCardholder(res.value);

        if (!customer.providerCustomerId) {
            // The documented response echoes the submitted fields and shows
            // no reference anywhere. Reported rather than stored empty: a
            // cardholder we cannot address is one we would create again on
            // the next attempt.
            return err(
                cardError('UNKNOWN', 'We could not finish setting up cards for this account.', {
                    providerMessage: 'cardholder response carried no reference — check the real shape',
                }),
            );
        }

        return ok(customer);
    }

    /* ── Lifecycle ─────────────────────────────────────────────────── */

    async issueCard(input: IssueCardInput): Promise<Result<Card>> {
        const currency = input.initialAmount.currency.toUpperCase();
        if (!SUPPORTED_CURRENCIES.has(currency)) {
            return err(
                cardError('INVALID_REQUEST', `Cards are only available in US dollars.`, {
                    providerMessage: `kora issues USD only; asked for ${currency}`,
                }),
            );
        }

        const type: CardType = input.type ?? 'VIRTUAL';
        if (type !== 'VIRTUAL') {
            return err(
                cardError('INVALID_REQUEST', 'Physical cards are not available yet.', {
                    providerMessage: 'kora: "only virtual cards can be issued for now"',
                }),
            );
        }

        const brand = WIRE_BRAND[input.brand ?? 'VISA'];
        if (!brand) {
            return err(
                cardError('INVALID_REQUEST', `${input.brand} cards are not available.`, {
                    providerMessage: 'kora brands: visa, mastercard',
                }),
            );
        }

        const amount = Number(input.initialAmount.amount);
        if (!Number.isFinite(amount) || amount <= 0) {
            return err(
                cardError('INVALID_REQUEST', 'A new card needs an opening balance.', {
                    providerMessage: `initialAmount was "${input.initialAmount.amount}"`,
                }),
            );
        }

        const res = await api.createCard({
            currency,
            amount,
            card_holder_reference: input.providerCustomerId,
            // Ours, generated before the call and stored with the pending
            // row. Reused verbatim on retry — a fresh one would turn a
            // timeout that actually succeeded into two cards and two debits
            // of the issuing float.
            reference: input.reference,
            type: 'virtual',
            brand,
        });

        if (!res.ok) return res;

        // Expected to come back pending. Kora says so in the message itself
        // — "Card creation pending" — and the real card arrives on the
        // issuing.card_creation.success webhook with the expiry, the BIN and
        // the last four. Nothing here waits or polls: holding an HTTP
        // request open for an unknown duration is worse than a row that says
        // PENDING and a screen that says "setting up".
        return ok(toCard(res.value, { userId: '', vyreCardId: '' }));
    }

    /**
     * Masked card. Safe to log, safe to cache, safe to store.
     *
     * Kora has ONE card endpoint and it returns `pan` and `cvv` in the same
     * body as everything else — no masked variant, no decrypt flag. So the
     * separation the port relies on is enforced here, in the mapper: toCard
     * reads only the safe fields and never copies the secrets.
     *
     * Without this the distinction between getCard and revealCard would be
     * nominal, and a PAN would reach every log line that prints a card.
     */
    async getCard(providerCardId: string): Promise<Result<Card>> {
        const res = await api.getCardRaw(providerCardId);
        if (!res.ok) return res;
        return ok(toCard(res.value, { userId: '', vyreCardId: '' }));
    }

    async revealCard(providerCardId: string): Promise<Result<CardSecrets>> {
        // The audit line carries the card reference and nothing else. It
        // exists because "who revealed which card, and when" is the one
        // question that cannot be reconstructed afterwards, and it must
        // never grow a second field.
        clog.info('Kora card reveal requested', { cardReference: providerCardId });

        const res = await api.getCardRaw(providerCardId);
        if (!res.ok) return res;

        const secrets = toSecrets(res.value);
        if (!secrets) {
            return err(
                cardError('UNKNOWN', 'That card is not ready yet.', {
                    providerMessage: 'card details carried no pan/cvv/expiry — likely still pending',
                }),
            );
        }
        return ok(secrets);
    }

    async freezeCard(providerCardId: string): Promise<Result<void>> {
        // "deactivate" is the documented enum value; their own sample sends
        // "suspend". Overridable without a deploy until a real call settles
        // which one the API actually accepts.
        const action = config.kora.KORA_SUSPEND_ACTION ?? 'deactivate';
        const res = await api.setCardStatus(providerCardId, action, 'Frozen by cardholder');
        return res.ok ? ok(undefined) : res;
    }

    async unfreezeCard(providerCardId: string): Promise<Result<void>> {
        const res = await api.setCardStatus(providerCardId, 'activate', 'Unfrozen by cardholder');
        return res.ok ? ok(undefined) : res;
    }

    /* ── Money ─────────────────────────────────────────────────────── */

    async topUp(providerCardId: string, amount: Money, reference: string): Promise<Result<void>> {
        const res = await api.fundCard(providerCardId, {
            reference,
            amount: Number(amount.amount),
            description: 'Card top-up',
        });
        // Returns `status: "processing"`. The money is not on the card until
        // issuing.card_funding.success arrives, so callers must not show it
        // as available on the strength of this response.
        return res.ok ? ok(undefined) : res;
    }

    async withdraw(providerCardId: string, amount: Money, reference: string): Promise<Result<void>> {
        const res = await api.withdrawFromCard(providerCardId, {
            reference,
            amount: Number(amount.amount),
            description: 'Card withdrawal',
        });
        return res.ok ? ok(undefined) : res;
    }

    async terminateCard(providerCardId: string): Promise<Result<void>> {
        // Irreversible, and it moves money: the remaining balance returns to
        // the issuing float. The caller must ledger that rather than letting
        // the card's balance silently become zero.
        const res = await api.terminateCard(providerCardId, 'Terminated by cardholder', 'Vyre');
        return res.ok ? ok(undefined) : res;
    }

    /* ── History ───────────────────────────────────────────────────── */

    /**
     * Per-card lifecycle events.
     *
     * Note what this is NOT: these rows carry no amount and no currency, so
     * they are "what happened to this card" rather than "what was spent on
     * it". Spending comes from the transaction webhooks, which do carry
     * amount, fee and card_balance.
     *
     * A complete history therefore needs both — and this endpoint's real
     * value is that it makes the webhook stream CHECKABLE rather than
     * authoritative.
     */
    async listTransactions(providerCardId: string, cursor?: string): Promise<Result<TransactionPage>> {
        const page = cursor ? Number(cursor) : 1;
        const res = await api.listCardEvents(providerCardId, { page, limit: 50 });
        if (!res.ok) return res;

        const payload = res.value ?? {};
        const rows: any[] = Array.isArray(payload.data) ? payload.data : [];
        const paging = payload.paging ?? {};

        const transactions = rows
            .map((r) => toCardEvent(r, ''))
            .filter((t): t is NonNullable<typeof t> => t !== null);

        // Kora pages with { total_items, page_size, current, count }. There
        // is no "next" flag, so it has to be derived — and `current` is
        // 1-based.
        const current = Number(paging.current ?? page);
        const total = Number(paging.total_items ?? rows.length);
        const size = Number(paging.page_size ?? rows.length ?? 1);
        const more = size > 0 && current * size < total;

        return ok({ transactions, nextCursor: more ? String(current + 1) : null });
    }

    async setLabel(): Promise<Result<void>> {
        // Kora has no label concept. Declared false in capabilities, so
        // reaching here means a caller skipped the check.
        return unsupported('kora', 'setLabel');
    }

    /* ── Webhooks ──────────────────────────────────────────────────── */

    verifyWebhook(
        raw: Uint8Array,
        headers: Record<string, string | string[] | undefined>,
    ): WebhookVerification {
        return verifyKoraWebhook(raw, headers);
    }

    parseWebhook(body: unknown): NormalizedCardEvent | null {
        return parseKoraWebhook(body);
    }
}

/** Our identity vocabulary into Kora's. */
const KORA_ID_TYPE: Record<string, 'nin' | 'voters_card' | 'drivers_license' | 'passport'> = {
    NIN: 'nin',
    VOTER_CARD: 'voters_card',
    DRIVER_LICENSE: 'drivers_license',
    PASSPORT: 'passport',
};

export const koraAdapter = new KoraAdapter();