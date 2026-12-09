/* eslint-disable no-console */
// src/cards/scripts/cardholder-payload.test.ts
//
// The cardholder payload, in all three image shapes. No network, no key.
//
//   npx ts-node src/cards/scripts/cardholder-payload.test.ts
//
// Kora's field table marks `identity.image` AND three `_reference` fields all
// Required, which cannot both be the live rule. Until they say which, the
// adapter has to be able to send either shape — and "has to be able to" is
// worth asserting rather than believing, because the difference between an
// omitted key and an empty string is invisible in a diff and decides whether
// a request validates.

import { toCardholderPayload, toImageDataUrl } from '../providers/kora/mapper';
import type { CustomerIdentity } from '../core/types';

declare const process: { exit(code?: number): never };

let bad = 0;
const check = (label: string, pass: boolean, detail = '') => {
    if (!pass) bad++;
    console.log(`${pass ? 'PASS' : 'FAIL'}  ${label}${detail ? `  ${detail}` : ''}`);
};

const base: CustomerIdentity = {
    email: 'ada@example.com',
    firstName: 'Ada',
    lastName: 'Okafor',
    phoneNumber: '+2348000000000',
    dateOfBirth: '1995-04-12',
    gender: 'female',
    address: {
        line1: '12 Admiralty Way',
        city: 'Lekki',
        state: 'Lagos',
        country: 'NG',
        zipCode: '106104',
    },
    idType: 'NIN',
    idNumber: '12345678901',
    nin: '12345678901',
};

const args = {
    imageBase64: 'QUJD',
    useBvn: false,
    countryIdentityNumber: '12345678901',
    addressCountry: 'NG',
    documentCountry: 'NG',
    koraIdType: 'nin' as const,
};

/* ── 1. Base64-only: the references must be ABSENT, not empty ─────── */

{
    const p = toCardholderPayload(base, args);
    const json = JSON.parse(JSON.stringify(p));

    /**
     * A DATA URL, not raw base64.
     *
     * This asserted `=== 'QUJD'` and passed, while the live API answered
     * "Invalid image, must be a valid base64 string with data url format".
     * Their field table says "String - Base64", so the test encoded the
     * documentation and the documentation was wrong.
     */
    check(
        'identity.image is a data URL, not raw base64',
        p.identity.image === 'data:image/jpeg;base64,QUJD',
        p.identity.image,
    );

    // `in` rather than a truthiness check, which is the whole point: an
    // empty string is falsy and present, and those are different requests.
    check(
        'selfie_reference is absent from the JSON',
        !('selfie_reference' in json),
        JSON.stringify(json.selfie_reference),
    );
    check(
        'id_front_reference is absent from the JSON',
        !('id_front_reference' in json.identity),
    );
    check('id_back_reference is absent from the JSON', !('id_back_reference' in json.identity));
}

/* ── 2. References supplied: sent as given, base64 still there ────── */

{
    const p = toCardholderPayload(
        {
            ...base,
            imageReferences: { selfie: 'DV-selfie1', idFront: 'DV-front1', idBack: 'DV-back1' },
        },
        args,
    );

    check('selfie_reference is sent', p.selfie_reference === 'DV-selfie1');
    check('id_front_reference is sent', p.identity.id_front_reference === 'DV-front1');
    check('id_back_reference is sent', p.identity.id_back_reference === 'DV-back1');

    // Both shapes at once. Whichever field their validator reads, this
    // request satisfies it — the cheapest answer to a question the docs
    // do not settle.
    check(
        'the image is sent ALONGSIDE the references',
        p.identity.image === 'data:image/jpeg;base64,QUJD',
        p.identity.image,
    );
}

/* ── 3. Explicit empty strings survive as empty strings ───────────── */

{
    // The deliberate experiment: are the references enforced at all when
    // identity.image is populated? Only answerable if '' reaches the wire
    // instead of being normalised away.
    const p = toCardholderPayload(
        { ...base, imageReferences: { selfie: '', idFront: '', idBack: '' } },
        args,
    );
    const json = JSON.parse(JSON.stringify(p));

    check(
        'an explicit empty selfie_reference is PRESENT and empty',
        'selfie_reference' in json && json.selfie_reference === '',
    );
    check(
        'an explicit empty id_front_reference is PRESENT and empty',
        'id_front_reference' in json.identity && json.identity.id_front_reference === '',
    );
}

/* ── 4. Partial references ────────────────────────────────────────── */

{
    const p = toCardholderPayload(
        { ...base, imageReferences: { idFront: 'DV-front1' } },
        args,
    );
    const json = JSON.parse(JSON.stringify(p));

    check('a supplied reference is sent', json.identity.id_front_reference === 'DV-front1');
    check('an unsupplied one stays absent', !('id_back_reference' in json.identity));
    check('and so does the selfie', !('selfie_reference' in json));
}

/* ── 5. The rest of the payload, since it is now in one place ─────── */

{
    const p = toCardholderPayload(base, args);

    check('gender is carried, never defaulted', p.gender === 'female');
    check('street maps from line1', p.address.street === '12 Admiralty Way');
    check('zip_code maps from zipCode', p.address.zip_code === '106104');
    check('country_identity is national_id without a BVN', p.country_identity.type === 'national_id');

    const withBvn = toCardholderPayload(
        { ...base, bvn: '22222222222' },
        { ...args, useBvn: true, countryIdentityNumber: '22222222222' },
    );
    check('a BVN switches the type', withBvn.country_identity.type === 'bvn');
    check('and the number', withBvn.country_identity.number === '22222222222');
}

{
    // A Nigerian resident with a UK passport: two countries, two fields.
    const p = toCardholderPayload(base, {
        ...args,
        addressCountry: 'NG',
        documentCountry: 'GB',
        koraIdType: 'passport',
    });

    check('identity.country is the document issuer', p.identity.country === 'GB');
    check('address.country is where they live', p.address.country === 'NG');
    check('country_identity follows the address', p.country_identity.country === 'NG');
}

{
    /**
     * `phone_number`, not `phone`.
     *
     * Their field table says `phone`, Optional. The live validator rejects an
     * empty body with "phone_number is required" and ignores `phone`
     * entirely, so this test previously asserted the documented behaviour and
     * would have passed while every real create failed.
     */
    const p = toCardholderPayload(base, args);
    const json = JSON.parse(JSON.stringify(p));

    check('phone goes out as phone_number', json.phone_number === '+2348000000000');
    check('the documented `phone` is NOT sent', !('phone' in json));
}

/* ── 6. The data-url wrapper ──────────────────────────────────────── */

{
    // Real magic bytes, so this tests detection rather than my assumption
    // about what the prefixes look like.
    const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0]).toString('base64');
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).toString('base64');

    check('a JPEG is detected', toImageDataUrl(jpeg).startsWith('data:image/jpeg;base64,'), jpeg.slice(0, 8));
    check('a PNG is detected', toImageDataUrl(png).startsWith('data:image/png;base64,'), png.slice(0, 12));

    // Idempotent, so a caller that already wrapped it is not double-prefixed.
    const already = 'data:image/png;base64,iVBORw0KGgo';
    check('an existing data URL is untouched', toImageDataUrl(already) === already);

    check('whitespace is stripped', !toImageDataUrl('/9j/ ab\ncd').includes(' '));
    check('empty stays empty', toImageDataUrl('   ') === '');
}

console.log(bad === 0 ? '\nboth image shapes hold' : `\n${bad} failed`);
process.exit(bad ? 1 : 0);