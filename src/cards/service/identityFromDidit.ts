// src/cards/service/identityFromDidit.ts
//
// A completed Didit verification into a CustomerIdentity.
//
// The point of this file is that nobody gets asked anything twice. Kora's
// cardholder payload wants nineteen fields; a user who has finished Didit has
// already supplied almost all of them, and the only reason to ask again would
// be that the two vocabularies do not line up. They do not, in three specific
// ways, and all three are handled here:
//
//   gender          Didit says M / F / U, Kora takes male / female
//   issuing country Didit says alpha-3, Kora wants alpha-2
//   address         Didit has no `state`; the value is parsed_address.region
//
// What CANNOT be filled from Didit is listed by `missing` on the way out, so
// the screen that asks can ask for exactly that and nothing more.

import clog from '../core/log';
import { cardError, err, ok, type Result } from '../core/errors';
import type { CustomerIdentity } from '../core/types';
import { toAlpha2 } from './countryCodes';
import type { DiditIdVerification } from './identityImages';

/**
 * The fields of a Didit `id_verifications[]` entry this reads.
 *
 * Extends the image-only shape in identityImages.ts rather than redeclaring
 * those URLs, so there is one definition of where a document photo lives.
 *
 * Everything is optional because OCR of a photographed document is a
 * best-effort business: a field is present when the document showed it and
 * the capture was good enough, and a type that insists otherwise would just
 * be lying in a more confident tone.
 */
export interface DiditIdDocument extends DiditIdVerification {
    first_name?: string | null;
    last_name?: string | null;
    full_name?: string | null;

    /** `M`, `F` or `U`. `U` means the document did not show one. */
    gender?: string | null;

    /** Three-letter. The document's issuing country. */
    issuing_state?: string | null;

    /**
     * The machine-readable zone, parsed.
     *
     * `optional_data` is where a Nigerian e-passport keeps the holder's NIN,
     * and it duplicates `personal_number`. Read as a cross-check: two fields
     * agreeing on eleven digits is better evidence than one.
     */
    mrz?: {
        optional_data?: string | null;
        personal_number?: string | null;
        document_number?: string | null;
    } | null;
    nationality?: string | null;

    document_type?: string | null;
    document_subtype?: string | null;

    parsed_address?: {
        street_1?: string | null;
        street_2?: string | null;
        city?: string | null;
        /** Didit has no `state` field. This is it. */
        region?: string | null;
        country?: string | null;
        postal_code?: string | null;
    } | null;

    address?: string | null;
    extra_fields?: Record<string, unknown> | null;
}

/**
 * What we hold that Didit does not.
 *
 * Email and phone come from the account, not the document — no ID card
 * carries them — and the address is here as a fallback because a document's
 * address is often the one from when it was issued rather than where somebody
 * lives now.
 */
export interface AccountDetails {
    email: string;
    phoneNumber: string;
    firstName?: string;
    lastName?: string;
    address?: Partial<CustomerIdentity['address']>;
    /** Only where the user has actually given one. Never derived. */
    gender?: 'male' | 'female';

    /**
     * Nigerian registry numbers held on the account, not read off a document.
     *
     * `nin` is here as well as `bvn` because the two are interchangeable for
     * `country_identity` and a user may have supplied either. A NIN read off
     * a NIN card satisfies this too; a passport number does not, which is the
     * distinction that matters below.
     */
    bvn?: string;
    nin?: string;
}

export interface IdentityDraft {
    identity: CustomerIdentity;
    /**
     * Field names a screen still has to collect, in plain words.
     *
     * Empty means the cardholder can be created right now. Non-empty is not
     * an error — it is a list of questions, and the difference matters because
     * the caller's response should be a form rather than a failure.
     */
    missing: string[];
}

/** Kora takes two values. Didit's `U` maps to neither, on purpose. */
function toGender(raw: unknown): 'male' | 'female' | null {
    const v = String(raw ?? '').trim().toUpperCase();
    if (v === 'M' || v === 'MALE') return 'male';
    if (v === 'F' || v === 'FEMALE') return 'female';
    // `U` — unknown — and anything unrecognised. Returning a guess here
    // would put a coin-flip into a KYC submission.
    return null;
}

/**
 * Didit's document families onto the four values Kora accepts.
 *
 * Matched loosely because `document_type` is a human-ish label ("Identity
 * Card", "Passport") rather than an enum, and `document_subtype` carries
 * codes like `ID_CARD_GENERIC`. A Nigerian identity card is a NIN card, which
 * is why that is where the generic case lands rather than in a rejection.
 */
function toIdType(doc: DiditIdDocument): CustomerIdentity['idType'] | null {
    const hay = `${doc.document_type ?? ''} ${doc.document_subtype ?? ''}`.toLowerCase();

    if (hay.includes('passport')) return 'PASSPORT';
    if (hay.includes('driv')) return 'DRIVER_LICENSE';
    if (hay.includes('vot')) return 'VOTER_CARD';
    if (hay.includes('id_card') || hay.includes('identity') || hay.includes('nin')) return 'NIN';

    clog.warn('Unrecognised Didit document type', {
        document_type: doc.document_type,
        document_subtype: doc.document_subtype,
    });
    return null;
}

/**
 * Build the identity, and say what is still needed.
 *
 * Never throws and never invents. A field it cannot establish is named in
 * `missing` rather than filled with something plausible, because every one of
 * these goes into a regulated identity submission where a plausible wrong
 * answer is worse than an absent one.
 */
export function identityFromDidit(
    doc: DiditIdDocument,
    account: AccountDetails,
): Result<IdentityDraft> {
    if (!account.email) {
        return err(
            cardError('INVALID_REQUEST', 'We need your email before issuing a card.', {
                providerMessage: 'identityFromDidit: no account email',
            }),
        );
    }

    const missing: string[] = [];
    const parsed = doc.parsed_address ?? {};

    /**
     * The name from the DOCUMENT wins over the one on the account.
     *
     * Because it is the name that will be embossed on the card and the one a
     * merchant's address check compares against. An account name somebody
     * typed themselves — a shortened first name, a missing middle name — is
     * the more comfortable choice and the one that gets a card declined.
     */
    const firstName = doc.first_name ?? account.firstName ?? '';
    const lastName = doc.last_name ?? account.lastName ?? '';

    if (!firstName) missing.push('first name');
    if (!lastName) missing.push('last name');

    const dateOfBirth = doc.date_of_birth ?? '';
    if (!dateOfBirth) {
        /**
         * Kora requires the ID itself to show a date of birth, and Didit only
         * reports one it could read. So an absent value here is usually a
         * document that genuinely does not carry one — a plain NIN slip, most
         * commonly — which Kora's own guidance says to replace with the
         * digital slip from the NINAuth app rather than to work around.
         */
        missing.push('date of birth (the ID itself must show it)');
    }

    const gender = account.gender ?? toGender(doc.gender);
    if (!gender) missing.push('gender');

    const idType = toIdType(doc);
    if (!idType) missing.push('ID document type');

    /**
     * `document_number` is the document's own number; `personal_number` is the
     * national identification number where it differs. For a NIN card the
     * second is the NIN — and they are two DIFFERENT fields serving two
     * different Kora fields, which is the correction below.
     *
     * `identity.number` is "the identity document number", so it takes
     * `document_number`: a passport's own number. This previously preferred
     * `personal_number`, which for a Nigerian passport meant sending the
     * NIN where Kora asked for the passport number.
     */
    const idNumber = doc.document_number ?? doc.personal_number ?? '';
    if (!idNumber) missing.push('ID document number');

    /** Alpha-3 on the way in, alpha-2 on the way out. */
    const documentCountry = toAlpha2(doc.issuing_state ?? doc.nationality);

    /**
     * ── A Nigerian passport carries the NIN in its MRZ ────────────────
     *
     * The machine-readable zone's optional-data field holds the holder's NIN
     * on a Nigerian e-passport, and Didit surfaces it twice: as
     * `personal_number` and as `mrz.optional_data`. Confirmed against a real
     * decision, where both read the same 11 digits while `document_number`
     * was the passport number.
     *
     * That is the whole BVN problem solved for passport holders. It was
     * sitting in the payload the entire time, being read as a document number
     * and then rejected for not being a registry number.
     *
     * ── Guarded to Nigeria, and to the right shape ───────────────────
     *
     * `personal_number` means different things on different countries'
     * documents — it is a national id in some, a social security number in
     * others, and empty in many. Treating it as a NIN wherever it appears
     * would put a foreign identifier into a Nigerian registry field.
     *
     * So: the issuing state must be Nigeria, and the value must be exactly
     * eleven digits, which is what a NIN is. Anything else falls through to
     * the account's own BVN or NIN and, failing that, to `missing`.
     */
    const NIN_PATTERN = /^\d{11}$/;
    const mrzOptional =
        typeof (doc.mrz as { optional_data?: unknown } | undefined)?.optional_data === 'string'
            ? ((doc.mrz as { optional_data: string }).optional_data as string)
            : undefined;

    const documentNin =
        documentCountry === 'NG' &&
        [doc.personal_number, mrzOptional].some(
            (v) => typeof v === 'string' && NIN_PATTERN.test(v),
        )
            ? [doc.personal_number, mrzOptional].find(
                  (v): v is string => typeof v === 'string' && NIN_PATTERN.test(v),
              )
            : undefined;

    const addressCountry =
        toAlpha2(account.address?.country) ?? toAlpha2(parsed.country) ?? documentCountry ?? '';

    const street = account.address?.line1 ?? parsed.street_1 ?? '';
    const city = account.address?.city ?? parsed.city ?? '';

    /**
     * Didit has no `state`. The sub-national value is `parsed_address.region`,
     * with `extra_fields.state` as a documented fallback on some document
     * types.
     */
    const state =
        account.address?.state ??
        parsed.region ??
        (typeof doc.extra_fields?.state === 'string' ? doc.extra_fields.state : '') ??
        '';

    /**
     * Kora marks zip_code Required, and Nigerian addresses are the awkward
     * case: postcodes exist and almost nobody knows theirs, so Didit's OCR
     * rarely finds one on a Nigerian document either.
     *
     * Named in `missing` rather than filled with a placeholder. A made-up
     * postcode is a false statement on an identity submission, and "000000"
     * is the version of that which looks deliberate.
     */
    const zipCode = account.address?.zipCode ?? parsed.postal_code ?? '';

    if (!street) missing.push('street address');
    if (!city) missing.push('city');
    if (!state) missing.push('state');
    if (!zipCode) missing.push('postcode');
    if (!addressCountry) missing.push('country');

    /**
     * ── country_identity needs a REGISTRY number, not any id number ───
     *
     * This read `if (!account.bvn && !idNumber)`, which was wrong in the way
     * that matters: it treated any document number as sufficient. A
     * passport-verified user then came through with `missing: []` — a
     * promise of completeness — and the adapter refused the payload a moment
     * later for the field this was supposed to have caught.
     *
     * A passport number is not a BVN and not a national id. Kora's
     * `country_identity.type` accepts `bvn` or `national_id` and nothing
     * else, so a passport holder with neither on file genuinely cannot have a
     * cardholder created, and saying so here is the whole point of this
     * function.
     */
    const countryIdentity =
        account.bvn ??
        account.nin ??
        // The NIN read out of a Nigerian passport's MRZ. See documentNin.
        documentNin ??
        (idType === 'NIN' && idNumber ? idNumber : undefined);

    if (!countryIdentity) {
        missing.push(
            idType && idType !== 'NIN'
                ? `BVN or NIN (a ${idType.toLowerCase().replace('_', ' ')} number does not satisfy country_identity, and no NIN was found in the document)`
                : 'BVN or NIN',
        );
    }

    const identity: CustomerIdentity = {
        email: account.email,
        firstName,
        lastName,
        phoneNumber: account.phoneNumber,
        dateOfBirth,
        address: { line1: street, city, state, country: addressCountry, zipCode },
        ...(gender ? { gender } : {}),
        ...(idType ? { idType } : {}),
        ...(idNumber ? { idNumber } : {}),
        ...(documentCountry ? { documentCountry } : {}),
        ...(doc.front_image ? { documentUrl: doc.front_image } : {}),
        ...(doc.back_image ? { documentBackUrl: doc.back_image } : {}),
        ...(doc.portrait_image ? { profileImageUrl: doc.portrait_image } : {}),
        ...(account.bvn ? { bvn: account.bvn } : {}),
        // Whatever satisfied country_identity above, carried through — an
        // account NIN, or one read off a NIN card. Never a passport number.
        ...(!account.bvn && countryIdentity ? { nin: countryIdentity } : {}),
    };

    if (missing.length) {
        clog.info('Cardholder identity incomplete after Didit', {
            missing,
            // Never the values. Which fields are absent is operational; what
            // is in them is somebody's identity document.
            count: missing.length,
        });
    }

    return ok({ identity, missing });
}