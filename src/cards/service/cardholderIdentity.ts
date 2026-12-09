// src/cards/service/cardholderIdentity.ts
//
// Assembles a CustomerIdentity for a Vyre user, from what we already hold.
//
// ── Why this is its own file ─────────────────────────────────────────
//
// It is the one place that knows about BOTH Vyre's user row and Didit's
// decision shape. `card.service.ts` is about cards; `identityFromDidit` is a
// pure mapper with no database; the adapters know nothing about either. This
// is the seam, and keeping it in one file means a change to the KYC provider
// touches one module rather than the card service.
//
// ── What it does NOT do ──────────────────────────────────────────────
//
// It does not decide whether the identity is good enough for a particular
// provider. It reports what Vyre holds and what is absent; the adapter
// applies its own rules on top — Kora, for instance, requires a BVN and
// rejects a NIN, which is a Kora fact and lives in the Kora adapter.

import clog from '../core/log';
import prisma from '../../config/prisma.client';
import { cardError, err, ok, type Result } from '../core/errors';
import type { CustomerIdentity } from '../core/types';
import { identityFromDidit, type DiditIdDocument } from './identityFromDidit';

/**
 * Read a column under any of several names, confirmed ones first.
 *
 * The confirmed set comes from the Didit webhook handler, which writes
 * `legalFirstName`, `legalLastName`, `legalDateOfBirth`, `legalGender`,
 * `address`, `city`, `state`, `country` and `postalCode`. The alternatives
 * stay as a safety net for columns that handler never touches — a phone
 * number, for one, which it has no reason to write.
 */
function pick(row: Record<string, unknown>, names: string[]): string | undefined {
    for (const n of names) {
        const v = row[n];
        if (typeof v === 'string' && v.trim()) return v.trim();
        // Dates arrive as Date objects, not strings.
        if (v instanceof Date && !Number.isNaN(v.getTime())) return v.toISOString().slice(0, 10);
    }
    return undefined;
}

/**
 * `legalGender` holds lowercase `m` / `f` — the Didit handler lowercases
 * Didit's `M`/`F` before storing it. Mapped back to the two words a provider
 * wants, and never guessed: an absent value stays absent so it appears in
 * `missing` rather than becoming a coin flip on somebody's record.
 */
function toGender(raw: unknown): 'male' | 'female' | undefined {
    const v = String(raw ?? '').trim().toLowerCase();
    if (v === 'm' || v === 'male') return 'male';
    if (v === 'f' || v === 'female') return 'female';
    return undefined;
}

export interface CardholderIdentityDraft {
    identity: CustomerIdentity;
    /**
     * Field names a screen still has to collect, in plain words.
     *
     * Empty means Vyre holds everything the domain needs. It does NOT mean
     * the active provider will accept it — see the note at the top.
     */
    missing: string[];
}

/**
 * Build the identity for a user.
 *
 * ── The Didit decision is fetched LIVE, deliberately ─────────────────
 *
 * The full decision is already stored on the user's `kycVerification` row as
 * `dojahData`, and every non-image field in it is perfectly good there. The
 * images are not: Didit's URLs are signed with `X-Amz-Expires=14400`, so a
 * stored one is dead four hours after the session. Since a cardholder cannot
 * be created without the document image, a live fetch is required regardless
 * — and having fetched it, there is no reason to read the stale copy for
 * anything else.
 *
 * The stored decision is still worth having: it is what lets support answer
 * "what did we send" after the URLs expire.
 */
export async function buildCardholderIdentity(
    userId: string,
): Promise<Result<CardholderIdentityDraft>> {
    // No `select`: the column set is not fully known here and `pick` finds
    // what it can. A card is issued once per user, so the cost of a wide read
    // is irrelevant next to getting the fields wrong.
    const row = (await prisma.user.findUnique({ where: { id: userId } })) as Record<
        string,
        unknown
    > | null;

    if (!row) {
        return err(cardError('INVALID_REQUEST', 'We could not find your account.', {
            providerMessage: `no user ${userId}`,
        }));
    }

    const email = pick(row, ['email']);
    if (!email) {
        return err(
            cardError('INVALID_REQUEST', 'We need your email address before issuing a card.', {
                providerMessage: 'user row has no email',
            }),
        );
    }

    /**
     * Identity verification must have happened. Not a tier check — the route
     * does that — but a check that the DATA exists, which is a different
     * question: a user can sit at the identity tier because of a manual
     * review and still have no Didit session.
     */
    const sessionId = pick(row, ['diditSessionId', 'didit_session_id']);

    if (!sessionId) {
        return err(
            cardError(
                'CARDHOLDER_REQUIRED',
                'Please complete identity verification before requesting a card.',
                { providerMessage: 'user has no diditSessionId' },
            ),
        );
    }

    // Imported here rather than at the top so that this module does not drag
    // the Didit service into anything that merely reads a card.
    const { getDiditDecision } = await import('../../services/didit.service');

    const decision = await getDiditDecision(sessionId);

    if (!decision.success) {
        clog.error('Could not fetch the Didit decision for a cardholder', {
            userId,
            sessionId,
            error: decision.error,
        });
        return err(
            cardError(
                'PROVIDER_UNAVAILABLE',
                'We could not read your verification just now. Please try again shortly.',
                { providerMessage: `didit: ${decision.error ?? 'fetch failed'}` },
            ),
        );
    }

    const doc = (decision.id_verifications ?? [])[0] as DiditIdDocument | undefined;

    if (!doc) {
        /**
         * An approved session with no document. Real, and worth its own
         * message: the address-only workflow produces exactly this, with
         * `id_verifications: null` and `poa_verifications` populated instead.
         * A user who did proof-of-address but never identity lands here.
         */
        return err(
            cardError(
                'CARDHOLDER_REQUIRED',
                'Please complete identity verification with a government ID before requesting a card.',
                { providerMessage: 'didit decision carried no id_verifications' },
            ),
        );
    }

    const built = identityFromDidit(doc, {
        email,
        phoneNumber: pick(row, ['phoneNumber', 'phone_number', 'phone', 'mobile']) ?? '',

        // From the verified document, via the Didit webhook handler. The name
        // on the card should be the name on the ID.
        firstName: pick(row, ['legalFirstName', 'firstName', 'first_name']),
        lastName: pick(row, ['legalLastName', 'lastName', 'last_name']),

        gender: toGender(row.legalGender ?? row.gender),

        // Collected by /user/bvn/submit, which already exists.
        bvn: pick(row, ['bvn', 'BVN']),
        nin: pick(row, ['nin', 'NIN', 'ninNumber', 'nin_number']),

        address: {
            // Written by the address workflow from poa_parsed_address.
            line1: pick(row, ['address', 'addressLine1', 'street']),
            city: pick(row, ['city']),
            state: pick(row, ['state', 'region']),
            country: pick(row, ['country', 'countryCode']),
            zipCode: pick(row, ['postalCode', 'zipCode', 'postal_code']),
        },
    });

    if (!built.ok) return built;

    if (built.value.missing.length) {
        // Field NAMES only. Which fields are absent is operational; what is in
        // them is somebody's identity document.
        clog.info('Cardholder identity incomplete', {
            userId,
            missing: built.value.missing,
        });
    }

    return ok(built.value);
}

/**
 * What a screen needs to ask for, including the active provider's own rules.
 *
 * Separate from the draft above because the two answer different questions.
 * `buildCardholderIdentity` says what VYRE holds; this says what the user
 * must do next, which depends on who is issuing — Kora requires a BVN and
 * rejects a NIN, so a passport-verified Nigerian with a NIN on file is
 * complete by the domain's reckoning and blocked by Kora's.
 *
 * Returned by GET /cards/config so the app can route to the right screen
 * before showing an issue button that cannot work.
 */
export async function cardholderRequirements(
    userId: string,
    providerNeedsBvnForNg: boolean,
): Promise<{ missing: string[]; canProceed: boolean }> {
    const draft = await buildCardholderIdentity(userId);

    if (!draft.ok) {
        // The error message is already written for a person.
        return { missing: [draft.error.message], canProceed: false };
    }

    const missing = [...draft.value.missing];
    const identity = draft.value.identity;

    if (
        providerNeedsBvnForNg &&
        identity.address.country?.toUpperCase() === 'NG' &&
        !identity.bvn
    ) {
        const already = missing.some((m) => m.toLowerCase().includes('bvn'));
        if (!already) missing.push('your BVN');
    }

    return { missing, canProceed: missing.length === 0 };
}