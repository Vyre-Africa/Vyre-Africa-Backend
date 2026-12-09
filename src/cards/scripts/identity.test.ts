/* eslint-disable no-console */
// src/cards/scripts/identity.test.ts
//
// The Didit → Kora conversions. No network, no key, no database.
//
//   npx ts-node src/cards/scripts/identity.test.ts
//
// These are pure functions feeding a regulated identity submission, where a
// plausible wrong answer is worse than a missing one — so the assertions are
// mostly about what the code REFUSES to invent.

import { toAlpha2 } from '../service/countryCodes';
import { identityFromDidit, type DiditIdDocument } from '../service/identityFromDidit';

declare const process: { exit(code?: number): never };

let bad = 0;
const check = (label: string, pass: boolean, detail = '') => {
    if (!pass) bad++;
    console.log(`${pass ? 'PASS' : 'FAIL'}  ${label}${detail ? `  ${detail}` : ''}`);
};

/* ── 1. alpha-3 is not "the first two letters" ────────────────────── */

{
    /**
     * Each of these, truncated, is a DIFFERENT REAL COUNTRY. That is what
     * makes the shortcut dangerous rather than merely sloppy: the result is
     * well-formed, passes validation, and names somewhere else.
     */
    const traps: Array<[string, string, string]> = [
        ['COD', 'CD', 'CO is Colombia'],
        ['TCD', 'TD', 'TC is Turks and Caicos'],
        ['LBR', 'LR', 'LB is Lebanon'],
        ['CHN', 'CN', 'CH is Switzerland'],
        ['ARE', 'AE', 'AR is Argentina'],
        ['IRL', 'IE', 'IR is Iran'],
        ['PAK', 'PK', 'PA is Panama'],
        ['PRT', 'PT', 'PR is Puerto Rico'],
        ['SWZ', 'SZ', 'SW is not a country'],
        ['COM', 'KM', 'shares no prefix at all'],
    ];

    for (const [alpha3, want, why] of traps) {
        const got = toAlpha2(alpha3);
        check(`${alpha3} -> ${want}`.padEnd(22), got === want, `${why}; got ${got}`);
    }

    check('NGA -> NG', toAlpha2('NGA') === 'NG');
    check('alpha-2 passes through, uppercased', toAlpha2('ng') === 'NG');
    check('null in, null out', toAlpha2(null) === null && toAlpha2(undefined) === null);

    // Null rather than a guess. An unmapped code must fail visibly.
    check('an unmapped alpha-3 is null, not invented', toAlpha2('XYZ') === null);
    check('a country NAME is null', toAlpha2('NIGERIA') === null);
    check('empty is null', toAlpha2('') === null);
}

/* ── 2. The full-document case ────────────────────────────────────── */

const account = {
    email: 'user@example.com',
    phoneNumber: '+2348000000000',
};

const complete: DiditIdDocument = {
    first_name: 'Ada',
    last_name: 'Okafor',
    gender: 'F',
    date_of_birth: '1995-04-12',
    document_type: 'Identity Card',
    document_subtype: 'ID_CARD_GENERIC',
    document_number: 'A01234567',
    personal_number: '12345678901',
    issuing_state: 'NGA',
    front_image: 'https://cdn.didit.me/x/front.jpg',
    back_image: 'https://cdn.didit.me/x/back.jpg',
    parsed_address: {
        street_1: '12 Admiralty Way',
        city: 'Lekki',
        region: 'Lagos',
        country: 'NG',
        postal_code: '106104',
    },
};

{
    const res = identityFromDidit(complete, account);
    check('a complete document builds an identity', res.ok);

    if (res.ok) {
        const { identity, missing } = res.value;
        check('nothing left to ask', missing.length === 0, missing.join(', '));
        check('F maps to female', identity.gender === 'female');
        check('an ID card is a NIN', identity.idType === 'NIN');
        /**
         * The two numbers go to two different Kora fields.
         *
         * This used to assert that `personal_number` won for `identity.number`
         * — which sent a Nigerian passport holder's NIN where Kora asked for
         * their passport number. `document_number` is "the identity document
         * number" by definition; `personal_number` is the registry number and
         * belongs in `country_identity`.
         */
        check(
            'document_number is the identity number',
            identity.idNumber === 'A01234567',
            `got ${identity.idNumber}`,
        );
        check(
            'personal_number becomes the country identity',
            identity.nin === '12345678901',
            `got ${identity.nin}`,
        );
        check('issuing_state becomes alpha-2', identity.documentCountry === 'NG');
        check('region fills state', identity.address.state === 'Lagos');
        check('postal_code fills zipCode', identity.address.zipCode === '106104');
    }
}

/* ── 3. The distinction Kora's field table makes ──────────────────── */

{
    // A Nigerian resident holding a UK passport. identity.country and
    // address.country are different fields with different answers, and
    // sending the address country for both was the bug this caught.
    const res = identityFromDidit(
        { ...complete, document_type: 'Passport', issuing_state: 'GBR' },
        { ...account, address: { country: 'NG' } },
    );

    check('a foreign passport is read as a passport', res.ok && res.value.identity.idType === 'PASSPORT');
    check(
        'document country is the ISSUER, not the address',
        res.ok && res.value.identity.documentCountry === 'GB',
        res.ok ? `got ${res.value.identity.documentCountry}` : '',
    );
    check(
        'address country stays where the person lives',
        res.ok && res.value.identity.address.country === 'NG',
    );
}

/* ── 4. What it refuses to invent ─────────────────────────────────── */

{
    // Didit's U means the document showed no gender. Kora has no third
    // value, so there is nothing to map and it has to be asked.
    const res = identityFromDidit({ ...complete, gender: 'U' }, account);
    check(
        'gender U is asked for, not guessed',
        res.ok && res.value.missing.includes('gender') && res.value.identity.gender === undefined,
    );
}

{
    const { parsed_address, ...noAddress } = complete;
    const res = identityFromDidit(noAddress, account);

    if (res.ok) {
        const { identity, missing } = res.value;
        check(
            'a missing postcode is asked for, never placeholdered',
            missing.includes('postcode') && identity.address.zipCode === '',
            `zipCode=${JSON.stringify(identity.address.zipCode)}`,
        );
        check('street, city and state are asked for too',
            ['street address', 'city', 'state'].every((f) => missing.includes(f)),
            missing.join(', '),
        );
        // issuing_state still resolves the country even with no address.
        check('country falls back to the document', identity.address.country === 'NG');
    }
}

{
    // Kora requires the ID itself to show a date of birth. A plain NIN slip
    // often does not, and the fix is the NINAuth digital slip rather than a
    // value from somewhere else.
    const res = identityFromDidit({ ...complete, date_of_birth: null }, account);
    check(
        'a document with no date of birth is flagged',
        res.ok && res.value.missing.some((m) => m.startsWith('date of birth')),
    );
}

{
    const res = identityFromDidit(complete, { ...account, email: '' });
    check('no email is a hard failure, not a question', !res.ok);
}

{
    const res = identityFromDidit(
        { ...complete, document_type: 'Something Unheard Of', document_subtype: null },
        account,
    );
    check(
        'an unrecognised document type is asked for, not defaulted to NIN',
        res.ok &&
            res.value.identity.idType === undefined &&
            res.value.missing.includes('ID document type'),
    );
}

{
    // A BVN on the account is the documented path and wins over the NIN.
    const res = identityFromDidit(complete, { ...account, bvn: '22222222222' });
    check(
        'a BVN takes precedence over the NIN',
        res.ok && res.value.identity.bvn === '22222222222' && res.value.identity.nin === undefined,
    );
}

/* ── 6. country_identity needs a REGISTRY number ──────────────────── */

{
    /**
     * The case that got through.
     *
     * A real passport-verified user came back with `missing: []` — a promise
     * that the payload was complete — and the adapter refused it one step
     * later for the one field this function exists to check. The old test
     * covered a NIN document and a BVN and never a passport, so it passed
     * throughout.
     */
    const passport: DiditIdDocument = {
        ...complete,
        document_type: 'Passport',
        document_number: 'A01234567',
        personal_number: null,
    };

    const res = identityFromDidit(passport, account);

    check(
        'a passport with no BVN or NIN is reported as INCOMPLETE',
        res.ok && res.value.missing.some((m) => m.startsWith('BVN or NIN')),
        res.ok ? `missing=[${res.value.missing.join(', ')}]` : 'failed',
    );
    check(
        'and the passport number is NOT passed as a country identity',
        res.ok && res.value.identity.nin === undefined && res.value.identity.bvn === undefined,
        res.ok ? `nin=${res.value.identity.nin} bvn=${res.value.identity.bvn}` : '',
    );
    check(
        'the message names why the document number does not count',
        res.ok && res.value.missing.some((m) => m.includes('passport')),
        res.ok ? res.value.missing.find((m) => m.startsWith('BVN or NIN')) ?? '' : '',
    );

    // A BVN on the account rescues the same passport user.
    const rescued = identityFromDidit(passport, { ...account, bvn: '22222222222' });
    check(
        'a BVN on the account completes a passport holder',
        rescued.ok && rescued.value.missing.length === 0,
        rescued.ok ? `missing=[${rescued.value.missing.join(', ')}]` : '',
    );

    // So does a NIN held on the account rather than read off a document.
    const withNin = identityFromDidit(passport, { ...account, nin: '12345678901' });
    check(
        'an account NIN also completes a passport holder',
        withNin.ok &&
            withNin.value.missing.length === 0 &&
            withNin.value.identity.nin === '12345678901',
        withNin.ok ? `missing=[${withNin.value.missing.join(', ')}]` : '',
    );

    // A NIN card still works as before — the document number IS the registry
    // number in that one case.
    const ninCard = identityFromDidit(complete, account);
    check(
        'a NIN document still satisfies country_identity on its own',
        ninCard.ok && ninCard.value.missing.length === 0 && ninCard.value.identity.nin === '12345678901',
        ninCard.ok ? `nin=${ninCard.value.identity.nin}` : '',
    );
}

/* ── 7. The NIN inside a Nigerian passport's MRZ ──────────────────── */

{
    /**
     * Field-for-field from a real Didit decision on a Nigerian e-passport.
     *
     * The MRZ optional-data field holds the holder's NIN, which Didit
     * surfaces as both `personal_number` and `mrz.optional_data`. That is a
     * detail of Nigerian passports rather than anything in Didit's docs, and
     * it means a passport holder needs no separate BVN capture at all.
     */
    const ngPassport: DiditIdDocument = {
        first_name: 'Harvey Onyeka',
        last_name: 'Anafuwe',
        gender: 'M',
        date_of_birth: '2000-03-15',
        document_type: 'Passport',
        document_subtype: 'EPASSPORT',
        document_number: 'B00562859',
        personal_number: '11665069530',
        mrz: { optional_data: '11665069530', document_number: 'B00562859' },
        issuing_state: 'NGA',
        nationality: 'NGA',
        front_image: 'https://example.s3.amazonaws.com/front.jpg',
        // A real passport decision carries neither — the address comes from
        // our own user row, which is why identityFromDidit takes it.
        parsed_address: null,
        address: null,
    };

    const withAddress = {
        ...account,
        address: { line1: '1 Admiralty Way', city: 'Lekki', state: 'Lagos', country: 'NG', zipCode: '106104' },
    };

    const res = identityFromDidit(ngPassport, withAddress);

    check(
        'a Nigerian passport yields a complete identity with no BVN on file',
        res.ok && res.value.missing.length === 0,
        res.ok ? `missing=[${res.value.missing.join(', ')}]` : 'failed',
    );
    check(
        'the NIN comes from the MRZ, not the document number',
        res.ok && res.value.identity.nin === '11665069530',
        res.ok ? `nin=${res.value.identity.nin}` : '',
    );
    check(
        'identity.number stays the PASSPORT number',
        res.ok && res.value.identity.idNumber === 'B00562859',
        res.ok ? `idNumber=${res.value.identity.idNumber}` : '',
    );
    check('M maps to male', res.ok && res.value.identity.gender === 'male');
    check('NGA becomes NG', res.ok && res.value.identity.documentCountry === 'NG');

    // The guard: a foreign passport's personal_number is NOT a Nigerian NIN.
    const ukPassport = { ...ngPassport, issuing_state: 'GBR', nationality: 'GBR' };
    const foreign = identityFromDidit(ukPassport, withAddress);
    check(
        'a UK passport’s personal_number is NOT read as a NIN',
        foreign.ok &&
            foreign.value.identity.nin === undefined &&
            foreign.value.missing.some((m) => m.startsWith('BVN or NIN')),
        foreign.ok ? `nin=${foreign.value.identity.nin}` : '',
    );

    // And a value of the wrong shape is not a NIN either.
    const oddNumber = { ...ngPassport, personal_number: 'X123', mrz: { optional_data: 'X123' } };
    const odd = identityFromDidit(oddNumber, withAddress);
    check(
        'a non-11-digit personal_number is rejected as a NIN',
        odd.ok && odd.value.identity.nin === undefined,
        odd.ok ? `nin=${odd.value.identity.nin}` : '',
    );
}

console.log(bad === 0 ? '\nall identity conversions hold' : `\n${bad} failed`);
process.exit(bad ? 1 : 0);