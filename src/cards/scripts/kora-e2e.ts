// Side-effect import, first. A standalone script has no entry point loading
// .env for it — the same omission that made the probe report KORA_SECRET_KEY
// as unset while it sat in the file.
import 'dotenv/config';

/* eslint-disable no-console */
// src/cards/scripts/kora-e2e.ts
//
// The whole card lifecycle, once, through OUR adapter.
//
//   npx ts-node src/cards/scripts/kora-e2e.ts --run
//
// ── How this differs from kora-probe.ts ──────────────────────────────
//
// The probe speaks raw HTTP and asks "what does this API actually do". It
// answers questions about Kora.
//
// This speaks to `getProvider('kora')` and asks "does our integration work".
// Every call goes through the client, the mapper and the adapter, so what it
// verifies is OUR code: that `toCard` reads the right field names, that
// `toStatus` maps their vocabulary to ours, that `toExpiry` widens a
// two-digit year, that a Result<T> carries the error we expect. None of that
// can be checked by reading their documentation, and today proved the
// documentation is not where the answers are.
//
// It does NOT touch the database. The service layer needs a migration; the
// adapter needs nothing, so this runs today and isolates provider problems
// from schema problems.
//
// ── What it costs ────────────────────────────────────────────────────
//
// A cardholder (possibly a KYC fee), a card, and whatever `--amount` is —
// drawn from the issuing float. The float is returned when the card is
// terminated, which the script does at the end unless told `--keep`.
//
// ── Resuming ─────────────────────────────────────────────────────────
//
// Stages take minutes because issuance is asynchronous. Every stage that
// produces a handle prints it, and the handles can be fed back in so a
// failure halfway does not mean starting over and paying again:
//
//   --holder <ref>   skip cardholder creation
//   --card <ref>     skip issuance, resume at provisioning

import { getProvider } from '../core/registry';
// Registers the adapters. This script talks to the adapter directly and never
// reaches card.service, so it cannot rely on that module's registration.
import { registerCardProviders } from '../index';
import { issuingBalance } from '../providers/kora/client';
import { money, type Card, type CustomerIdentity } from '../core/types';
import type { Result } from '../core/errors';

/**
 * Globals, declared locally.
 *
 * This repo's tsconfig narrows `types`, so Node's globals are only visible
 * where an import happens to pull @types/node in transitively — which is why
 * `probe.ts` already declares `process` this way rather than relying on it.
 *
 * `declare function` and `declare const` at module scope SHADOW the global
 * rather than clashing with it, so these are safe whether or not @types/node
 * is in scope. Verified under both `types: []` and `types: ["node"]`.
 */
declare const process: {
    argv: string[];
    env: Record<string, string | undefined>;
    exit(code?: number): never;
};
declare const console: { log(...a: unknown[]): void; error(...a: unknown[]): void };
declare function setTimeout(handler: () => void, ms: number): unknown;

/* ═══════════════════════════════════════════════════════════════════════
   Arguments and reporting
   ═══════════════════════════════════════════════════════════════════════ */

const argv = process.argv.slice(2);
const has = (f: string) => argv.includes(f);

function valueAfter(flag: string): string | undefined {
    const i = argv.indexOf(flag);
    if (i === -1) return undefined;
    const next = argv[i + 1];
    return next && !next.startsWith('--') ? next : undefined;
}

const KEY = (process.env.KORA_SECRET_KEY ?? '').trim();
const LIVE_KEY = /(^|[_-])live([_-]|$)/i.test(KEY);
const FORCE = has('--force');
const KEEP = has('--keep');

const AMOUNT = valueAfter('--amount') ?? '5';
const TIMEOUT_MS = Number(valueAfter('--timeout') ?? 180_000);

interface Step {
    name: string;
    ok: boolean;
    detail: string;
}

const steps: Step[] = [];

const line = (s = '') => console.log(s);

function record(name: string, ok: boolean, detail = ''): boolean {
    steps.push({ name, ok, detail });
    line(`  ${ok ? '✓' : '✗'} ${name.padEnd(44)} ${detail}`);
    return ok;
}

function head(s: string) {
    line();
    line(`─── ${s} ${'─'.repeat(Math.max(0, 60 - s.length))}`);
}

/** Unwrap a Result, recording the failure rather than throwing. */
function take<T>(name: string, r: Result<T>): T | null {
    if (r.ok) return r.value;
    record(name, false, `${r.error.code}: ${r.error.providerMessage ?? r.error.message}`);
    return null;
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/* ═══════════════════════════════════════════════════════════════════════
   The test identity
   ═══════════════════════════════════════════════════════════════════════ */

/**
 * A 64x64 grey JPEG, embedded.
 *
 * Deliberately NOT a 1x1 pixel: Kora may reject something that cannot
 * plausibly be a document, and a rejection for that reason would look like a
 * rejection of the field. Deliberately not a real document either — no actual
 * person's ID belongs in a repository.
 *
 * If Kora rejects it as unreadable, that is a finding rather than a bug:
 * point `--image <path>` at a real photograph and the script will use it.
 */
const FALLBACK_JPEG_BASE64 =
    '/9j/4AAQSkZJRgABAQEAYABgAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0a' +
    'HBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPDIzMv/bAEMBCQkJDAsMGA0NGDIhHCEyMjIyMjIy' +
    'MjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjL/wAARCABAAEADASIAAhEB' +
    'AxEB/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9' +
    'AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6' +
    'Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ip' +
    'qrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/9oACAEBAAA/' +
    'APf6KKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiii' +
    'gAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigD//2Q==';

/**
 * Kora's own published sandbox identity, not an invented one.
 *
 * Their "Sandbox test documents" page pairs a NAME with a DOCUMENT NUMBER and
 * a specific image file, and sandbox verification only accepts that test
 * data. A plausible-looking identity of our own invention — which is what
 * this used to send — would be rejected, and the rejection would look like a
 * problem with the payload rather than with the values.
 *
 * ── Why the passport rather than the driver's licence ─────────────────
 *
 * Their rules: "For passports, submit the biodata image as document_front.
 * The cover or back image is not required," while a driver's licence needs
 * front AND back, and "if a required back image is omitted, the verification
 * request will fail."
 *
 * The cardholder payload has exactly ONE image field, `identity.image`. So a
 * passport is the only test document that fits it without needing the upload
 * endpoint Kora has never documented. That is a convenient accident worth
 * exploiting rather than discovering.
 *
 * Nigeria's test set has a passport and a driver's licence — no NIN — so the
 * document is a passport and `idType` follows.
 *
 * ── Still unknown ────────────────────────────────────────────────────
 *
 * `country_identity.number` (the BVN or national id) has no published
 * sandbox value. The probe found it needs at least 6 characters and nothing
 * more, so the placeholder below may pass on length alone. If the cardholder
 * call fails naming country_identity, that is the field, and PROBE_BVN or
 * PROBE_NIN overrides it.
 */
const KORA_SANDBOX_NG = {
    firstName: 'Adeyemi',
    lastName: 'Okoro',
    idType: 'PASSPORT' as const,
    idNumber: 'A48261903',
    image: 'nigeria-passport-biodata-test.jpg',
};

/* ═══════════════════════════════════════════════════════════════════════
   --user: a real identity from our own database
   ═══════════════════════════════════════════════════════════════════════ */

/**
 * Read a field under any of several plausible names.
 *
 * The User model's exact column names are not visible from here, and today
 * already demonstrated the cost of assuming one: Kora's documented `phone`
 * turned out to be `phone_number`, and every cardholder create would have
 * failed on a field we believed we were sending.
 *
 * So each value is looked for under the names it is plausibly stored as, and
 * what is genuinely absent is reported as absent rather than silently empty.
 */
function pick(row: Record<string, unknown>, names: string[]): string | undefined {
    for (const n of names) {
        const v = row[n];
        if (typeof v === 'string' && v.trim()) return v.trim();
    }
    return undefined;
}

/**
 * Build the identity from a verified user and their Didit decision.
 *
 * ── Why this is the better test ──────────────────────────────────────
 *
 * It exercises `identityFromDidit`, which has never run against a real
 * decision — the gender mapping (M/F/U), the alpha-3 to alpha-2 conversion on
 * `issuing_state`, and the fact that Didit has no `state` field and the value
 * lives in `parsed_address.region`. All three were written from
 * documentation. This is where they are confirmed.
 *
 * It also hits the document-image fetch, so the host Didit actually serves
 * signed image URLs from gets named by the allowlist refusal — the one value
 * that cannot be known from their docs.
 *
 * ── Whose identity ───────────────────────────────────────────────────
 *
 * Use your own user row. This creates a real cardholder record at Kora in the
 * name supplied and sends that person's document to them; doing it with a
 * customer who has not asked for a card is a data-protection question you do
 * not need while a payments partner is mid-way through assessing you.
 */
async function identityFromDatabase(
    lookup: string,
): Promise<{ identity: CustomerIdentity; missing: string[] } | null> {
    // Imported here, not at the top: the rest of this script has no database
    // dependency on purpose, so a schema problem cannot masquerade as a
    // provider problem.
    const prisma = (await import('../../config/prisma.client')).default as any;
    const { getDiditDecision } = await import('../../services/didit.service');
    const { identityFromDidit } = await import('../service/identityFromDidit');

    /**
     * `id` is the Clerk id on this schema — confirmed against the live
     * database, where a `user_38OI…` lookup matched the primary key.
     *
     * This briefly tried an OR across `clerkId`, `clerk_id` and `externalId`
     * in case the Clerk id lived in its own column. Prisma rejects a query
     * naming a column the model does not have, so that logged a loud
     * "Unknown argument `clerkId`" error event before the fallback found the
     * right one — noise that looked like a failure in the middle of a
     * successful run. Now that the answer is known, the guess is gone.
     */
    const where = lookup.includes('@') ? { email: lookup.toLowerCase() } : { id: lookup };

    // No `select`. The column names are not all known from here, so the whole
    // row is read and `pick` finds what it can.
    const row = (await prisma.user.findFirst({ where })) as Record<string, unknown> | null;

    if (!row) {
        record('load user', false, `no user matching ${lookup}`);
        return null;
    }

    record('load user', true, `id=${String(row.id).slice(0, 12)}…`);

    const sessionId = pick(row, ['diditSessionId', 'didit_session_id']);
    if (!sessionId) {
        record('user has a Didit session', false, 'no diditSessionId on the row');
        line('      Only a verified user has the document data this needs.');
        return null;
    }

    const decision = await getDiditDecision(sessionId);
    if (!decision.success) {
        record('fetch Didit decision', false, decision.error ?? 'failed');
        return null;
    }

    const docs = decision.id_verifications ?? [];
    record('Didit decision has id_verifications', docs.length > 0, `${docs.length} document(s)`);
    if (!docs.length) {
        line('      The decision carried no document. Was this an address-only workflow?');
        return null;
    }

    const built = identityFromDidit(docs[0], {
        email: pick(row, ['email']) ?? '',
        phoneNumber: pick(row, ['phoneNumber', 'phone_number', 'phone', 'mobile']) ?? '',
        /**
         * `legalFirstName` / `legalLastName` — the confirmed columns.
         *
         * The Didit handler writes them from `id_verifications[0]`, so they
         * are the name as it appears on the verified document rather than
         * whatever the user typed at signup. That is the right name for a
         * card, and it is why the camelCase guesses this used to make
         * (`firstName`, `first_name`) found nothing.
         *
         * The earlier run still reported a complete identity because
         * identityFromDidit prefers the DOCUMENT name over the account name —
         * so this fallback was never exercised and its failure was invisible.
         */
        firstName: pick(row, ['legalFirstName', 'firstName', 'first_name']),
        lastName: pick(row, ['legalLastName', 'lastName', 'last_name']),
        /**
         * The row first, then the environment.
         *
         * `country_identity` needs a Nigerian registry number, and a
         * passport-verified user has none on file — which is a real product
         * gap, not a test problem. The env fallback exists so the remaining
         * stages can be exercised before that screen is built; it is not a
         * production path and nothing reads these variables outside scripts.
         *
         * Supplying a NIN here also settles an open question: whether Kora
         * accepts `national_id` as country_identity for a Nigerian
         * cardholder. Their docs scope it to non-Nigerians and never forbid
         * it, and a 422 naming the field is a free answer.
         */
        /**
         * The BVN column, which this codebase already populates.
         *
         * There is a `/user/bvn/submit` route backed by
         * `userController.submitBvn`, so BVN capture exists as a flow
         * already — the card product does not need a new screen, it needs to
         * require the existing one before issuing.
         */
        bvn: pick(row, ['bvn', 'BVN']) ?? (process.env.PROBE_BVN || undefined),
        nin:
            pick(row, ['nin', 'NIN', 'ninNumber', 'nin_number']) ??
            (process.env.PROBE_NIN || undefined),
        address: {
            line1: pick(row, ['addressLine1', 'address_line1', 'address', 'street']),
            city: pick(row, ['city']),
            state: pick(row, ['state', 'region']),
            country: pick(row, ['country', 'countryCode']) ?? 'NG',
            // `postalCode` is the real column — written by the address
            // workflow from poa_parsed_address.postal_code.
            zipCode: pick(row, ['postalCode', 'zipCode', 'postal_code']),
        },
    });

    if (!built.ok) {
        record('identityFromDidit', false, built.error.providerMessage ?? built.error.message);
        return null;
    }

    const fromEnv =
        (!pick(row, ['bvn', 'BVN']) && process.env.PROBE_BVN) ||
        (!pick(row, ['nin', 'NIN', 'ninNumber', 'nin_number']) && process.env.PROBE_NIN);

    if (fromEnv) {
        // Said out loud. A run that passes on an env-supplied number has NOT
        // shown that the database holds what production will need.
        record('country identity came from the ENVIRONMENT, not the row', true, '');
    }

    record('identityFromDidit', true, `${built.value.missing.length} field(s) still missing`);
    return built.value;
}

function buildIdentity(): CustomerIdentity {
    const bvn = process.env.PROBE_BVN;
    const nin = process.env.PROBE_NIN ?? '00000000001';

    return {
        email: process.env.PROBE_EMAIL ?? 'probe@example.com',
        firstName: process.env.PROBE_FIRST_NAME ?? KORA_SANDBOX_NG.firstName,
        lastName: process.env.PROBE_LAST_NAME ?? KORA_SANDBOX_NG.lastName,
        phoneNumber: process.env.PROBE_PHONE ?? '+2348000000000',
        dateOfBirth: process.env.PROBE_DOB ?? '1990-01-01',
        gender: 'male',
        address: {
            // Each clears the undocumented minimums the probe found:
            // street/city/state need two characters, identity numbers six.
            line1: '1 Probe Street',
            city: 'Lagos',
            state: 'Lagos',
            country: 'NG',
            zipCode: '100001',
        },
        idType: (process.env.PROBE_ID_TYPE as CustomerIdentity['idType']) ?? KORA_SANDBOX_NG.idType,
        idNumber: process.env.PROBE_ID_NUMBER ?? KORA_SANDBOX_NG.idNumber,
        documentCountry: 'NG',
        documentImageBase64: readImage(),
        ...(bvn ? { bvn } : { nin }),
    };
}

/**
 * A real document image, from the environment, or the embedded fallback.
 *
 * From an env var rather than a `--image <path>` flag reading the file
 * itself: that needed `require('fs')`, and `require` is the one global that
 * genuinely clashes with @types/node when declared locally. Base64-ing a file
 * is a shell one-liner, so the flag bought nothing and cost a portability
 * problem:
 *
 *   PROBE_IMAGE_BASE64=$(base64 -i ~/id-front.jpg | tr -d '\n') \
 *     npx ts-node src/cards/scripts/kora-e2e.ts --run
 *
 * `tr -d '\n'` matters on macOS, where `base64` wraps at 76 columns and the
 * newlines would travel into the JSON payload.
 */
function readImage(): string {
    const supplied = (process.env.PROBE_IMAGE_BASE64 ?? '').replace(/\s+/g, '');
    if (supplied) return supplied;

    /**
     * The embedded JPEG is a valid 64x64 image and nothing more. Sandbox
     * verification accepts only Kora's own test documents, so this will
     * probably be rejected — which is why the message names the exact file to
     * fetch rather than suggesting "a real document".
     */
    line(`  ⚠ no PROBE_IMAGE_BASE64 — using the embedded placeholder JPEG.`);
    line(`    Sandbox accepts only Kora's test documents. Download their pack and use:`);
    line(`      ${KORA_SANDBOX_NG.image}`);
    line(`      PROBE_IMAGE_BASE64=$(base64 -i ${KORA_SANDBOX_NG.image} | tr -d '\\n') \\`);
    line(`        npx ts-node src/cards/scripts/kora-e2e.ts --run`);
    return FALLBACK_JPEG_BASE64;
}

/* ═══════════════════════════════════════════════════════════════════════
   Assertions about a mapped card
   ═══════════════════════════════════════════════════════════════════════ */

/**
 * Check the DOMAIN object, not the JSON.
 *
 * This is the part a probe cannot do. A raw response tells you Kora's field
 * names; these assertions tell you whether `toCard` read them correctly —
 * which is where a typo lives silently until a balance shows as zero or an
 * expiry as NaN.
 */
function assertCardShape(card: Card, expect: { status?: string; currency?: string }): void {
    record('card.id / providerCardId present', Boolean(card.providerCardId), card.providerCardId);
    record('card.provider is kora', card.provider === 'kora', card.provider);

    if (expect.status) {
        record(`card.status is ${expect.status}`, card.status === expect.status, card.status);
    }

    record(
        'card.brand mapped to our enum',
        ['VISA', 'MASTERCARD', 'VERVE'].includes(card.brand),
        card.brand,
    );
    record('card.type mapped', ['VIRTUAL', 'PHYSICAL'].includes(card.type), card.type);

    // A decimal STRING, not a number. The whole point of Money.amount.
    record(
        'balance.amount is a decimal string',
        typeof card.balance.amount === 'string' && /^-?\d+(\.\d+)?$/.test(card.balance.amount),
        JSON.stringify(card.balance.amount),
    );
    record(
        `balance.currency is ${expect.currency ?? 'USD'}`,
        card.balance.currency === (expect.currency ?? 'USD'),
        card.balance.currency,
    );

    record(
        'createdAt is a valid Date',
        card.createdAt instanceof Date && !Number.isNaN(card.createdAt.getTime()),
        String(card.createdAt),
    );
}

/**
 * Expiry, checked because their docs show this field two different ways.
 *
 * The card-details response shows `"expiry_year": "2023"` while the creation
 * webhook shows `"25"` for the same field. `toExpiry` widens by century, so a
 * year below 100 reaching the domain object means the widening did not run.
 */
function assertExpiry(card: Card): void {
    if (card.expiryMonth === null && card.expiryYear === null) {
        record('expiry absent (expected while PENDING)', true, '');
        return;
    }

    record(
        'expiryMonth is 1–12',
        card.expiryMonth !== null && card.expiryMonth >= 1 && card.expiryMonth <= 12,
        String(card.expiryMonth),
    );
    record(
        'expiryYear widened to four digits',
        card.expiryYear !== null && card.expiryYear >= 2000 && card.expiryYear <= 2100,
        String(card.expiryYear),
    );
}

/* ═══════════════════════════════════════════════════════════════════════
   The run
   ═══════════════════════════════════════════════════════════════════════ */

async function main(): Promise<void> {
    line();
    line('Kora end-to-end — through the adapter, not raw HTTP');
    line(`  key      ${KEY ? `${KEY.slice(0, 7)}…${KEY.slice(-4)}` : '(unset)'}`);
    const envBase = (process.env.KORA_BASE_URL ?? '').trim();
    line(`  base     ${envBase || 'https://api.korapay.com/merchant  (client default)'}`);
    line(`  amount   ${AMOUNT} USD`);

    if (!KEY) {
        line();
        line('  ✗ KORA_SECRET_KEY is not set.');
        process.exit(1);
    }

    if (!has('--run')) {
        line();
        line('  This creates real records and moves real money. Add --run to proceed.');
        line();
        line('    --run                 do it');
        line('    --amount 5            opening balance, drawn from the issuing float');
        line('    --user <email|id>     build the identity from a verified user in our DB');
        line('    --holder <ref>        reuse an existing cardholder');
        line('    --card <ref>          resume at provisioning for an existing card');
        line('    --keep                do not terminate the card at the end');
        line('    --timeout 180000      how long to wait for provisioning');
        line('    --force               proceed with a LIVE key');
        line();
        line('    PROBE_IMAGE_BASE64=$(base64 -i id.jpg | tr -d \'\\n\')   a real document photo');
        line();
        return;
    }

    if (!envBase) {
        // Not fatal any more — the client defaults to the confirmed base. Said
        // anyway, because a value that lives only as a code default is one
        // nobody can change without a deploy.
        line();
        line('  ⚠ KORA_BASE_URL is unset. The client defaults to the confirmed base, so this');
        line('    will work — but put it in .env so it is configurable:');
        line('      KORA_BASE_URL=https://api.korapay.com/merchant');
    }

    /**
     * ── A live key with sandbox test data is money for nothing ────────
     *
     * The identity defaults are Kora's PUBLISHED SANDBOX values — a named
     * test person with a known passport number. Live KYC will reject them,
     * because they are documented as test data and every provider checks for
     * exactly that.
     *
     * So a forced live run on the defaults produces a rejected cardholder, a
     * possible KYC fee for the privilege, and an error that reads like a
     * payload problem. Refusing is cheaper than explaining afterwards.
     *
     * Not a question of permission — it is the user's account. It is that
     * this particular combination cannot work, and the script knows it before
     * the call rather than after.
     */
    const usingSandboxIdentity =
        !valueAfter('--user') &&
        !process.env.PROBE_ID_NUMBER &&
        !process.env.PROBE_FIRST_NAME &&
        !process.env.PROBE_LAST_NAME;

    if (LIVE_KEY && FORCE && usingSandboxIdentity) {
        line();
        line('  ✗ Live key, but the identity is still Kora\'s SANDBOX test data:');
        line(`      ${KORA_SANDBOX_NG.firstName} ${KORA_SANDBOX_NG.lastName}, ${KORA_SANDBOX_NG.idType} ${KORA_SANDBOX_NG.idNumber}`);
        line();
        line('    Live KYC rejects published test values, so this would cost a KYC fee and');
        line('    return a rejection that looks like a bad payload. Supply a real identity:');
        line();
        line('      PROBE_FIRST_NAME=   PROBE_LAST_NAME=   PROBE_DOB=YYYY-MM-DD');
        line('      PROBE_ID_TYPE=PASSPORT|NIN|DRIVER_LICENSE|VOTER_CARD');
        line('      PROBE_ID_NUMBER=    PROBE_PHONE=+234…   PROBE_EMAIL=');
        line('      PROBE_BVN=          (or PROBE_NIN= for country_identity)');
        line('      PROBE_IMAGE_BASE64= $(base64 -i the-real-document.jpg | tr -d \'\\n\')');
        line();
        line('    The name and document number must match the document in the image, or the');
        line('    provider checks them against each other and fails you for the mismatch.');
        process.exit(1);
    }

    if (LIVE_KEY && FORCE) {
        line();
        line('  ⚠ LIVE RUN. This will:');
        line(`      create a real cardholder (a KYC fee may apply)`);
        line(`      issue a real card and debit ${AMOUNT} USD from the issuing float`);
        line(`      top it up by 1 USD`);
        line(
            KEEP
                ? '      LEAVE THE CARD OPEN (--keep), holding float and a slot in the 100-card cap'
                : '      terminate the card at the end, returning the balance to the float',
        );
        line();
    }

    if (LIVE_KEY && !FORCE) {
        line();
        line('  ✗ This is a LIVE key. It would create a real cardholder and debit the real');
        line('    issuing float. Use a test key, or pass --force if you mean it.');
        process.exit(1);
    }

    registerCardProviders();
    const kora = getProvider('kora');

    /* ── 1. The float ──────────────────────────────────────────────── */

    head('ISSUING FLOAT');

    const bal = await issuingBalance();

    if (!bal.ok) {
        record('read issuing balance', false, bal.error.providerMessage ?? bal.error.message);
    } else if (bal.value === null) {
        record('read issuing balance', false, 'no USD.issuing_balance in the response');
    } else {
        const funded = Number(bal.value) >= Number(AMOUNT);
        record(`issuing balance covers ${AMOUNT}`, funded, `${bal.value} USD`);

        if (!funded) {
            line();
            line('  Stopping here. Card creation would fail with a 422 that reads like a bad');
            line('  payload rather than an empty pot. Top the float up from the Kora');
            line('  dashboard — there is no API for it.');
            summary();
            return;
        }
    }

    /* ── 2. Cardholder ─────────────────────────────────────────────── */

    head('CARDHOLDER');

    let holder = valueAfter('--holder');

    if (holder) {
        record('reusing --holder', true, holder);
    } else {
        const fromDb = valueAfter('--user');
        let identity: CustomerIdentity;

        if (fromDb) {
            const built = await identityFromDatabase(fromDb);
            if (!built) {
                summary();
                return;
            }

            if (built.missing.length) {
                record('identity complete enough to send', false, built.missing.join(', '));
                line();
                line('  These are the fields the identity screen will have to ask for. That list');
                line('  IS the product requirement — it comes from real data rather than a guess.');
                summary();
                return;
            }

            identity = built.identity;
            record('identity assembled from the database', true, '');
            line(`  document: ${identity.idType} issued in ${identity.documentCountry ?? '?'}`);
        } else {
            identity = buildIdentity();
        }

        /**
         * What is USABLE, not what is present.
         *
         * This printed "national_id (NIN)" whenever a NIN existed, which read
         * as a working country_identity right up until the adapter refused
         * it. Kora rejects `national_id` outright — confirmed against the
         * live API — so a NIN is present-but-useless here and the line should
         * say so.
         */
        const ng = identity.address.country.toUpperCase() === 'NG';
        line(
            `  country_identity: ${
                identity.bvn
                    ? 'bvn'
                    : ng && identity.nin
                      ? 'UNUSABLE — a NIN is on file but Kora requires a BVN for NG'
                      : identity.nin
                        ? 'national_id (NIN)'
                        : 'NONE — no BVN and no NIN'
            }`,
        );
        line(
            identity.documentImageBase64
                ? `  image: ${identity.documentImageBase64.length} base64 chars (supplied)`
                : `  image: will be fetched from the document URL`,
        );

        if (!identity.documentImageBase64 && !(process.env.DIDIT_IMAGE_HOSTS ?? '').trim()) {
            line();
            line('  ⚠ DIDIT_IMAGE_HOSTS is unset, so the image fetch will be refused — by design.');
            line('    The refusal logs the exact host to allow. Set it and re-run; that is the');
            line('    only way to learn which CDN Didit serves signed image URLs from.');
        }
        line();

        // The Result is kept, not just unwrapped: `take` records the failure
        // and returns null, so the error itself has to be held onto here for
        // the hints below to key off what actually went wrong.
        const attempt = await kora.ensureCustomer(identity);
        const customer = take('ensureCustomer', attempt);

        if (!customer) {
            /**
             * Hints tied to what actually failed.
             *
             * These printed unconditionally, so a refused image fetch came
             * with confident advice about country_identity and the image
             * references — neither of which had been reached. A diagnostic
             * that volunteers the wrong cause is worse than one that says
             * nothing, because it gets believed.
             */
            const why = (
                attempt.ok ? '' : (attempt.error.providerMessage ?? attempt.error.message ?? '')
            ).toLowerCase();
            line();

            if (/host not allowed|host_not_allowed|didit_image_hosts/.test(why)) {
                line('  The document image could not be fetched — the host is not allowed yet.');
                line('  The log line above names the exact value to set. Nothing was sent to Kora,');
                line('  so no cardholder was created and no KYC fee was charged.');
            } else if (/country_identity|national_id|bvn/.test(why)) {
                line('  FINDING: national_id is NOT accepted as country_identity for a Nigerian');
                line('  cardholder. A BVN is required, which means a capture screen.');
            } else if (/selfie_reference|id_front_reference|id_back_reference/.test(why)) {
                line('  FINDING: the image reference fields ARE enforced. The upload endpoint is a');
                line('  hard dependency — ask Kora for it.');
            } else if (/does not have access|contact support|not entitled/.test(why)) {
                line('  FINDING: the integration is CORRECT — the payload passed validation and');
                line('  reached Kora. Card issuing is simply not enabled on the merchant account.');
                line('  Nothing further can be tested until Kora turns it on. Ask them to enable');
                line('  card issuance, referencing the 100-card pre-certification allowance they');
                line('  already agreed to.');
            } else if (/expir/.test(why)) {
                line('  The document may have expired. Didit recorded an expiry date on this');
                line('  decision; an expired passport is usually refused for cardholder KYC.');
            } else {
                line('  Unrecognised failure. Worth checking against Kora\'s field table before');
                line('  changing the payload — their docs have been wrong on four fields so far.');
            }

            summary();
            return;
        }

        record('ensureCustomer', true, `status=${customer.status}`);
        record('providerCustomerId returned', Boolean(customer.providerCustomerId), customer.providerCustomerId);
        record(
            'cardholder reference ≥ 15 chars (their undocumented minimum)',
            customer.providerCustomerId.length >= 15,
            `${customer.providerCustomerId.length} chars`,
        );
        holder = customer.providerCustomerId;
    }

    if (!holder) {
        summary();
        return;
    }

    /* ── 3. Issue ──────────────────────────────────────────────────── */

    head('ISSUE');

    let cardRef = valueAfter('--card');

    if (cardRef) {
        record('reusing --card', true, cardRef);
    } else {
        const reference = `e2e_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
        line(`  our reference: ${reference}`);
        line();

        const issued = take(
            'issueCard',
            await kora.issueCard({
                providerCustomerId: holder,
                initialAmount: money(AMOUNT, 'USD'),
                reference,
                label: 'E2E probe card',
                brand: 'VISA',
                type: 'VIRTUAL',
            }),
        );

        if (!issued) {
            summary();
            return;
        }

        record('issueCard accepted', true, `status=${issued.status}`);

        /**
         * PENDING is the expected answer, not a problem.
         *
         * Kora answers a create with "Card creation pending" and no card
         * number. An ACTIVE here would be the surprise, and worth noticing
         * rather than quietly accepting — it would mean the asynchronous
         * assumption the service is built on does not hold.
         */
        if (issued.status !== 'PENDING') {
            record(
                'NOTE: issuance was NOT pending',
                true,
                `got ${issued.status} — the async assumption may not hold`,
            );
        }

        assertCardShape(issued, { status: undefined, currency: 'USD' });
        cardRef = issued.providerCardId || reference;
        line();
        line(`  resume with: --holder ${holder} --card ${cardRef}`);
    }

    if (!cardRef) {
        summary();
        return;
    }

    /* ── 4. Provisioning ───────────────────────────────────────────── */

    head('PROVISIONING');
    line(`  polling getCard until ACTIVE, up to ${Math.round(TIMEOUT_MS / 1000)}s`);
    line();

    const started = Date.now();
    let live: Card | null = null;

    while (Date.now() - started < TIMEOUT_MS) {
        const res = await kora.getCard(cardRef);

        if (!res.ok) {
            line(`    … ${res.error.code}: ${res.error.providerMessage ?? res.error.message}`);
        } else {
            const elapsed = Math.round((Date.now() - started) / 1000);
            line(`    … ${res.value.status} at ${elapsed}s`);

            if (res.value.status !== 'PENDING') {
                live = res.value;
                break;
            }
        }

        await sleep(10_000);
    }

    if (!live) {
        record('card provisioned', false, `still PENDING after ${Math.round(TIMEOUT_MS / 1000)}s`);
        line();
        line('  Not necessarily broken — provisioning can be slow. Resume with:');
        line(`    --holder ${holder} --card ${cardRef}`);
        summary();
        return;
    }

    record('card provisioned', live.status === 'ACTIVE', live.status);
    assertCardShape(live, { status: 'ACTIVE', currency: 'USD' });
    assertExpiry(live);
    record('last4 present once active', Boolean(live.last4), live.last4 ?? '(none)');
    record('firstSix present once active', Boolean(live.firstSix), live.firstSix ?? '(none)');

    /* ── 5. Reveal ─────────────────────────────────────────────────── */

    head('REVEAL  (shape only — no digit of this is printed)');

    if (!kora.capabilities.canReveal) {
        record('canReveal declared', false, 'adapter says no');
    } else {
        const secrets = take('revealCard', await kora.revealCard(cardRef));

        if (secrets) {
            const pan = secrets.pan.replace(/\s+/g, '');
            record('revealCard returned secrets', true, '');
            record('pan is 15–19 digits', /^\d{15,19}$/.test(pan), `${pan.length} digits`);
            record('cvv is 3–4 digits', /^\d{3,4}$/.test(secrets.cvv), `${secrets.cvv.length} digits`);
            record(
                'pan BIN matches card.firstSix',
                !live.firstSix || pan.startsWith(live.firstSix),
                live.firstSix ? 'matches' : 'no firstSix to compare',
            );
            record(
                'pan tail matches card.last4',
                !live.last4 || pan.endsWith(live.last4),
                live.last4 ? 'matches' : 'no last4 to compare',
            );
            record(
                'expiry agrees with getCard',
                secrets.expiryMonth === live.expiryMonth && secrets.expiryYear === live.expiryYear,
                `${secrets.expiryMonth}/${secrets.expiryYear}`,
            );
        }
    }

    /* ── 6. Freeze and unfreeze ────────────────────────────────────── */

    head('FREEZE / UNFREEZE');

    const frozen = await kora.freezeCard(cardRef);
    if (frozen.ok) {
        record('freezeCard', true, '');
        const after = await kora.getCard(cardRef);
        record(
            'status reads FROZEN afterwards',
            after.ok && after.value.status === 'FROZEN',
            after.ok ? after.value.status : 'read failed',
        );
    } else {
        record('freezeCard', false, `${frozen.error.code}: ${frozen.error.providerMessage ?? ''}`);
        line('      If this 400s, try KORA_SUSPEND_ACTION=suspend — their enum and their');
        line('      own sample request disagree about the verb.');
    }

    const thawed = await kora.unfreezeCard(cardRef);
    if (thawed.ok) {
        record('unfreezeCard', true, '');
        const after = await kora.getCard(cardRef);
        record(
            'status reads ACTIVE afterwards',
            after.ok && after.value.status === 'ACTIVE',
            after.ok ? after.value.status : 'read failed',
        );
    } else {
        record('unfreezeCard', false, `${thawed.error.code}: ${thawed.error.providerMessage ?? ''}`);
    }

    /* ── 7. Fund ───────────────────────────────────────────────────── */

    head('FUND');

    if (!kora.capabilities.canTopUp) {
        record('canTopUp declared', false, 'adapter says no');
    } else {
        const before = live.balance.amount;
        const topUp = await kora.topUp!(cardRef, money('1', 'USD'), `e2e_topup_${Date.now()}`);

        if (!topUp.ok) {
            record('topUp', false, `${topUp.error.code}: ${topUp.error.providerMessage ?? ''}`);
        } else {
            record('topUp accepted', true, 'balance change arrives asynchronously');

            // One look, not a poll. The authoritative figure comes on the
            // funding webhook; this only reports whether the read moved yet.
            await sleep(8000);
            const after = await kora.getCard(cardRef);
            record(
                'balance observed after 8s',
                true,
                after.ok ? `${before} → ${after.value.balance.amount}` : 'read failed',
            );
        }
    }

    /* ── 8. History ────────────────────────────────────────────────── */

    head('HISTORY');

    if (!kora.capabilities.canListTransactions) {
        record('canListTransactions declared', false, 'adapter says no');
    } else {
        const page = await kora.listTransactions!(cardRef);
        if (!page.ok) {
            record('listTransactions', false, `${page.error.code}: ${page.error.providerMessage ?? ''}`);
            line('      If this 404s, try KORA_STATUS_PATH=/api/v1 — the events endpoint is');
            line('      documented under /api/i/ while everything else is /api/v1/.');
        } else {
            record('listTransactions', true, `${page.value.transactions.length} row(s)`);
            // Lifecycle only. Amounts come from the webhook stream, so zeroes
            // here are correct rather than a mapping failure.
            const withAmounts = page.value.transactions.filter((t) => Number(t.amount.amount) > 0);
            record(
                'amounts are zero (lifecycle events carry none)',
                withAmounts.length === 0,
                `${withAmounts.length} row(s) had a non-zero amount`,
            );
        }
    }

    /* ── 9. Terminate ──────────────────────────────────────────────── */

    head('TERMINATE');

    if (KEEP) {
        record('skipped (--keep)', true, `card ${cardRef} left open`);
        line('      Remember it holds float and counts against the 100-card cap.');
    } else if (!kora.capabilities.canTerminate) {
        record('canTerminate declared', false, 'adapter says no');
    } else {
        const done = await kora.terminateCard!(cardRef);
        if (!done.ok) {
            record('terminateCard', false, `${done.error.code}: ${done.error.providerMessage ?? ''}`);
        } else {
            record('terminateCard', true, '');
            const after = await kora.getCard(cardRef);
            record(
                'status reads TERMINATED afterwards',
                after.ok && after.value.status === 'TERMINATED',
                after.ok ? after.value.status : 'read failed',
            );

            const back = await issuingBalance();
            record(
                'issuing float readable after termination',
                back.ok,
                back.ok ? `${back.value} USD` : 'read failed',
            );
        }
    }

    line();
    line(`  card reference: ${cardRef}`);
    line(`  cardholder:     ${holder}`);

    summary();
}

function summary(): void {
    const failed = steps.filter((s) => !s.ok);

    line();
    line('─'.repeat(68));
    line(`  ${steps.length - failed.length} passed, ${failed.length} failed`);

    if (failed.length) {
        line();
        for (const f of failed) line(`  ✗ ${f.name} — ${f.detail}`);
        line();
        line('  A failure here is about OUR code as often as theirs: a mapper reading the');
        line('  wrong field name looks exactly like a provider that did not send it.');
    }

    line();
    process.exit(failed.length ? 1 : 0);
}

/**
 * Top-level catch, and not optional.
 *
 * An unhandled rejection prints the whole error — and for an axios failure
 * that includes the request config and the Authorization header. That is how
 * a secret key reached this project's shell history once already.
 */
main().catch((e: any) => {
    console.error(`e2e failed: ${String(e?.message ?? e)}`);
    process.exit(1);
});