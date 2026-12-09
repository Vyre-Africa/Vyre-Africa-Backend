// src/cards/service/identityImages.ts
//
// Turns the document images Didit already holds into the base64 string
// Kora's cardholder payload wants.
//
// ── What this does and does not solve ─────────────────────────────────
//
// Kora's cardholder payload has FOUR image-shaped fields and only one of
// them takes bytes:
//
//   identity.image                base64 — THIS FILE
//   selfie_reference              a handle to something uploaded elsewhere
//   identity.id_front_reference   a handle
//   identity.id_back_reference    a handle
//
// So base64 covers `image` completely and the three references not at all.
// Their documentation marks all four Required, which is worth being
// suspicious of: it would mean sending the same front-of-document twice, once
// inline and once as a handle. Plausible that `image` is the older path and
// the references the newer one, or that only one pair is enforced — and that
// is a question one deliberately incomplete call answers for free, exactly
// how Payshiga's real schema was found.
//
// ── These bytes are a photograph of somebody's government ID ──────────
//
// Treated like a PAN, and for the same reasons. Never logged, never written
// to disk, never cached, never stored in a column. Note in particular that an
// axios error object carries the full request config INCLUDING the body — the
// mechanism that printed a secret key into a terminal earlier in this project
// — so the Kora client logs only a status and a message, and nothing here
// should ever be handed to a logger or an exception.

import { createHash } from 'crypto';
import config from '../../config/env.config';
import clog from '../core/log';
import { cardError, err, ok, type Result } from '../core/errors';

/**
 * Declared locally, as `probe.ts` does. This repo's tsconfig narrows `types`,
 * so Node's globals are only visible where an import happens to pull
 * @types/node in transitively — and relying on that is relying on an
 * accident. `declare const` at module scope shadows the global rather than
 * clashing with it, so this is safe either way.
 */
declare const process: { env: Record<string, string | undefined> };

/**
 * Hosts a document image may be fetched from. Entirely from config.
 *
 * An allowlist rather than "any https URL", because this function takes a URL
 * and makes the server request it. A `documentUrl` that reached us through a
 * request body and pointed at an internal address would otherwise turn this
 * into a way to read our own infrastructure from outside — the ordinary shape
 * of a server-side request forgery, and the reason the check is here rather
 * than assumed to be somebody else's job.
 *
 * ── Why no hardcoded default ──────────────────────────────────────────
 *
 * `didit.me` used to be baked in, which was a guess dressed as a baseline:
 * Didit's signed image links point at whatever CDN or bucket actually serves
 * them, and that host is in none of their documentation. A default that is
 * probably wrong is worse than none, because it makes the allowlist look
 * configured when it is not.
 *
 * So it starts empty and the first real URL names the host it needs. Empty
 * means every fetch is refused — fail closed, which is the right direction
 * for a control whose failure mode is fetching arbitrary addresses.
 *
 * ── filter(Boolean) is load-bearing ───────────────────────────────────
 *
 * Not tidiness. An empty entry surviving into this list makes `allowed` an
 * empty string, and the suffix test below becomes `host.endsWith('.')` —
 * which a fully-qualified hostname with a trailing dot satisfies.
 * `https://attacker.com./x` is a valid, resolvable URL, so one stray trailing
 * comma in the env var would open the allowlist to anything.
 */
/**
 * `config` first, then `process.env` directly.
 *
 * Normally reading config alone would be right — it is this codebase's
 * convention and the single source for environment values. The fallback is
 * here because of a two-place trap that is invisible under
 * `--transpile-only`:
 *
 *   `env.config.ts` is a typed object literal, so a variable that is not
 *   declared there does not exist on `config` at all. Adding
 *   DIDIT_IMAGE_HOSTS to `.env` and nothing else leaves
 *   `config.DIDIT_IMAGE_HOSTS` undefined — and with type-checking off,
 *   there is no error to notice. The symptom is a setting that was added
 *   and appears to be ignored.
 *
 * So both are consulted. Still add the key to `env.config.ts`: config is
 * where the next person will look for it, and `tsc` needs it there.
 */
const rawHosts =
    String(config.kora.DIDIT_IMAGE_HOSTS ?? '').trim() ||
    String(process.env.DIDIT_IMAGE_HOSTS ?? '').trim();

const ALLOWED_HOSTS: string[] = rawHosts
    .split(',')
    .map((h) => h.trim().toLowerCase())
    .filter(Boolean);

/**
 * How much base64 we are willing to put in one cardholder request.
 *
 * ⚠ A GUESS, and marked as one. Kora publishes no limit, so this is a sane
 * ceiling rather than a known one — about 1.5 MB on the wire, which a
 * recompressed document photograph fits inside comfortably.
 *
 * It matters because the failure is unhelpful in both directions: too
 * generous and a 4 MB phone photo becomes a 5.3 MB JSON body rejected by
 * something between us and Kora, with a message about the request rather than
 * the image; too tight and legitimate documents are refused. Establish the
 * real number against sandbox and set KORA_MAX_IMAGE_BASE64_BYTES.
 */
const MAX_BASE64_BYTES = Number(config.kora.KORA_MAX_IMAGE_BASE64_BYTES ?? 1_500_000);

/** Nothing larger than this is downloaded at all. */
const MAX_DOWNLOAD_BYTES = Number(config.kora.KORA_MAX_IMAGE_DOWNLOAD_BYTES ?? 12_000_000);

const FETCH_TIMEOUT_MS = 15_000;

function hostAllowed(hostname: string): boolean {
    const host = hostname.toLowerCase();
    return ALLOWED_HOSTS.some((allowed) => host === allowed || host.endsWith(`.${allowed}`));
}

/**
 * Download an image and return it as raw base64.
 *
 * `label` is for logs and is the only thing about the image that reaches
 * them. Note what is NOT logged: the URL. Didit's image links are signed and
 * time-limited, which means the query string IS a credential — a signed URL
 * in a log file is a log file that grants access to somebody's ID photograph
 * for as long as the signature lasts.
 */
export async function fetchImageAsBase64(
    url: string,
    label: 'id_front' | 'id_back' | 'selfie',
): Promise<Result<string>> {
    let parsed: URL;
    try {
        parsed = new URL(url);
    } catch {
        return err(
            cardError('INVALID_REQUEST', 'We could not read your document image.', {
                providerMessage: `${label}: not a URL`,
            }),
        );
    }

    if (parsed.protocol !== 'https:') {
        return err(
            cardError('INVALID_REQUEST', 'We could not read your document image.', {
                providerMessage: `${label}: refusing non-https (${parsed.protocol})`,
            }),
        );
    }

    if (!hostAllowed(parsed.hostname)) {
        /**
         * Two different situations, logged differently, because they have
         * different fixes and the first one is expected exactly once.
         *
         * Nothing configured: this is the discovery run. The host Didit
         * actually serves images from is not in their documentation, so this
         * log IS how we learn it — hence the ready-to-paste env line rather
         * than a description of what to do.
         *
         * Configured but this host is not in it: either Didit changed CDN or
         * the URL did not come from Didit at all, and the second possibility
         * is the one the allowlist exists for. Worth a different message so
         * the two are never confused in a log search.
         *
         * Hostname only, never the full URL. Didit's links are signed, so the
         * query string is a credential — enough here to fix the config, and
         * nothing that grants access to somebody's ID photograph.
         */
        /**
         * The hostname goes in the MESSAGE, not the metadata.
         *
         * This log's entire purpose is to convey one value, and it previously
         * put it in a meta object — which this app's logger format does not
         * print. The result was "Set it to the host below." with nothing
         * below it: a message that described information it then withheld.
         *
         * Interpolated into the string, it survives any log format. The meta
         * stays for a structured sink that does render it.
         */
        if (ALLOWED_HOSTS.length === 0) {
            clog.error(
                `DIDIT_IMAGE_HOSTS is not set, so the ${label} fetch was refused. ` +
                    `Set it to:  DIDIT_IMAGE_HOSTS=${parsed.hostname}`,
                { label, hostname: parsed.hostname },
            );
        } else {
            clog.error(
                `Refusing to fetch ${label} from an unlisted host: ${parsed.hostname}. ` +
                    `Currently allowed: [${ALLOWED_HOSTS.join(', ')}]. ` +
                    'Add it only if this host is genuinely Didit.',
                { label, hostname: parsed.hostname, allowed: ALLOWED_HOSTS },
            );
        }

        return err(
            cardError('INVALID_REQUEST', 'We could not read your document image.', {
                providerMessage: `${label}: host not allowed`,
            }),
        );
    }

    let bytes: Uint8Array;

    try {
        /**
         * Plain fetch, no axios.
         *
         * Deliberate: an axios error carries the whole request and response
         * config, and a response config for this call holds the image. The
         * one place in this project where that behaviour caused real harm was
         * a secret printed into a terminal, and an ID photograph in a crash
         * dump is the same mistake with a worse subject.
         */
        const res = await fetch(parsed.toString(), {
            redirect: 'error', // A redirect would escape the allowlist check.
            signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
        });

        if (!res.ok) {
            /**
             * A 403 here is the expected failure, not a mystery: these links
             * expire. Fetch them at the moment of use and never store them.
             */
            clog.warn('Document image fetch failed', {
                label,
                hostname: parsed.hostname,
                status: res.status,
                hint: res.status === 403 ? 'signed URL has probably expired' : undefined,
            });
            return err(
                cardError('INVALID_REQUEST', 'Your document image could not be read. Please re-verify.', {
                    providerMessage: `${label}: fetch returned ${res.status}`,
                }),
            );
        }

        const declared = Number(res.headers.get('content-length') ?? 0);
        if (declared && declared > MAX_DOWNLOAD_BYTES) {
            return err(
                cardError('INVALID_REQUEST', 'That document image is too large.', {
                    providerMessage: `${label}: ${declared} bytes declared`,
                }),
            );
        }

        bytes = new Uint8Array(await res.arrayBuffer());

        // Checked again after the fact: content-length is a claim, and a
        // missing one is common.
        if (bytes.byteLength > MAX_DOWNLOAD_BYTES) {
            return err(
                cardError('INVALID_REQUEST', 'That document image is too large.', {
                    providerMessage: `${label}: ${bytes.byteLength} bytes received`,
                }),
            );
        }
    } catch (e: unknown) {
        // Message only. Not the error object, which holds the request.
        clog.warn('Document image fetch threw', {
            label,
            hostname: parsed.hostname,
            error: (e as Error)?.message,
        });
        return err(
            cardError('PROVIDER_UNAVAILABLE', 'We could not read your document image just now.', {
                providerMessage: `${label}: ${(e as Error)?.message ?? 'fetch failed'}`,
            }),
        );
    }

    /**
     * ── Is this actually an image? ───────────────────────────────────
     *
     * Checked by magic bytes, because a real Didit decision carries
     * `full_front_image` as a **PDF**. Point this at the wrong field and you
     * get a perfectly valid base64 string that Kora rejects as "Invalid
     * image" — or worse, one that gets labelled `image/jpeg` by the data-url
     * wrapper and fails somewhere less obvious.
     *
     * The header is read rather than the Content-Type trusted, because a
     * signed S3 URL commonly serves `application/octet-stream` regardless of
     * what it holds.
     */
    const head4 = Array.from(bytes.subarray(0, 4));
    const is = (...sig: number[]) => sig.every((b, i) => head4[i] === b);

    const kind = is(0xff, 0xd8, 0xff)
        ? 'jpeg'
        : is(0x89, 0x50, 0x4e, 0x47)
          ? 'png'
          : is(0x25, 0x50, 0x44, 0x46)
            ? 'pdf'
            : is(0x47, 0x49, 0x46)
              ? 'gif'
              : 'unknown';

    if (kind !== 'jpeg' && kind !== 'png') {
        clog.error(`Document image for ${label} is not a JPEG or PNG — detected: ${kind}`, {
            label,
            kind,
            hostname: parsed.hostname,
            hint:
                kind === 'pdf'
                    ? 'this looks like Didit\'s full_front_image, which is a PDF. Use front_image.'
                    : 'the provider accepts png and jpeg only',
        });
        return err(
            cardError('INVALID_REQUEST', 'That document image could not be used.', {
                providerMessage: `${label}: expected jpeg or png, got ${kind}`,
            }),
        );
    }

    const base64 = Buffer.from(bytes).toString('base64');

    if (base64.length <= MAX_BASE64_BYTES) {
        clog.info('Document image prepared', {
            label,
            // A fingerprint, not the image. Enough to tell whether two
            // submissions carried the same photograph — which is how a
            // duplicate-account check would use it — and nothing that can be
            // turned back into a picture.
            digest: createHash('sha256').update(bytes).digest('hex').slice(0, 16),
            base64Bytes: base64.length,
        });
        return ok(base64);
    }

    return recompress(bytes, base64.length, label);
}

/**
 * Shrink an oversized image until its base64 fits the budget.
 *
 * Only reached when an image is too big, which is why `sharp` is imported
 * here and not at the top: the common path — a document Didit has already
 * processed — needs no image library at all, and a hard dependency would
 * make every deployment carry a native build for a branch most calls never
 * take.
 *
 * If it is missing, this says so plainly rather than sending an oversized
 * body and letting Kora reject it for a reason nobody would connect to an
 * image.
 */
async function recompress(
    bytes: Uint8Array,
    originalBase64Bytes: number,
    label: string,
): Promise<Result<string>> {
    /**
     * Only the four methods used, declared locally.
     *
     * Rather than `typeof import('sharp')`, which is a trap here: sharp uses
     * `export =`, so that type is callable with the real package and not with
     * anything that re-exports it as a default — and the mismatch only
     * surfaces in whichever build resolves the module differently. Four
     * method signatures are the whole surface this file touches.
     */
    type SharpPipeline = {
        rotate(): SharpPipeline;
        resize(opts: { width?: number; withoutEnlargement?: boolean }): SharpPipeline;
        jpeg(opts: { quality?: number; mozjpeg?: boolean }): SharpPipeline;
        toBuffer(): Promise<Buffer>;
    };

    let sharp: (input: Uint8Array) => SharpPipeline;

    try {
        /**
         * A variable specifier, not the literal `import('sharp')`.
         *
         * Deliberate. With the literal, TypeScript resolves the module at
         * COMPILE time and `tsc` fails with "Cannot find module 'sharp'"
         * unless it is installed — which would make an optional dependency
         * mandatory for the build, so every deployment would carry a native
         * image library for a branch most requests never reach.
         *
         * With a non-literal specifier TypeScript cannot resolve it, so the
         * build does not require it and the import is what it should be:
         * attempted at runtime, and handled when it is not there. Install it
         * (`npm i sharp`) only when oversized documents actually need
         * shrinking; until then this path reports honestly instead.
         */
        const moduleName = 'sharp';
        const mod: unknown = await import(moduleName);
        // Both shapes, because which one arrives depends on the module
        // system doing the resolving rather than on sharp's version.
        const candidate = (mod as { default?: unknown })?.default ?? mod;
        sharp = candidate as (input: Uint8Array) => SharpPipeline;

        if (typeof sharp !== 'function') throw new Error('sharp did not resolve to a function');
    } catch {
        clog.error(
            'Document image is too large and sharp is not installed — run `npm i sharp`',
            { label, base64Bytes: originalBase64Bytes, budget: MAX_BASE64_BYTES },
        );
        return err(
            cardError('INVALID_REQUEST', 'That document image is too large.', {
                providerMessage: `${label}: ${originalBase64Bytes} base64 bytes exceeds ${MAX_BASE64_BYTES} and sharp is unavailable`,
            }),
        );
    }

    /**
     * Width first, then quality.
     *
     * In that order because resolution is what a document photograph has too
     * much of — 4000px wide for a card that is legible at 1600 — while
     * quality is what OCR and a human reviewer actually need. Dropping
     * quality to 40 on a full-resolution image produces a large file that is
     * also hard to read, which fails the verification for a second reason.
     */
    const attempts: Array<{ width: number; quality: number }> = [
        { width: 1600, quality: 85 },
        { width: 1600, quality: 70 },
        { width: 1200, quality: 70 },
        { width: 1000, quality: 60 },
    ];

    for (const attempt of attempts) {
        try {
            const out = await sharp(bytes)
                .rotate() // Honour EXIF orientation before it is stripped.
                .resize({ width: attempt.width, withoutEnlargement: true })
                .jpeg({ quality: attempt.quality, mozjpeg: true })
                .toBuffer();

            const base64 = out.toString('base64');

            if (base64.length <= MAX_BASE64_BYTES) {
                clog.info('Document image recompressed', {
                    label,
                    from: originalBase64Bytes,
                    to: base64.length,
                    ...attempt,
                });
                return ok(base64);
            }
        } catch (e: unknown) {
            clog.warn('Recompression attempt failed', {
                label,
                ...attempt,
                error: (e as Error)?.message,
            });
        }
    }

    return err(
        cardError('INVALID_REQUEST', 'We could not use that document image. Please re-verify with a clearer photo.', {
            providerMessage: `${label}: could not get under ${MAX_BASE64_BYTES} base64 bytes`,
        }),
    );
}

/* ═══════════════════════════════════════════════════════════════════════
   From a Didit decision
   ═══════════════════════════════════════════════════════════════════════ */

/**
 * The fields of a Didit id_verification this needs.
 *
 * Confirmed against Didit's ID verification report: `front_image`,
 * `back_image` and `portrait_image` are URL strings, and the document fields
 * are `document_number` with `personal_number` carrying a national
 * identification number where it differs from the document's own.
 *
 * All of the image URLs are signed and time-limited. Read them off a fresh
 * decision and use them immediately; a stored one is a 403 waiting to happen.
 */
export interface DiditIdVerification {
    front_image?: string | null;
    back_image?: string | null;
    portrait_image?: string | null;
    front_image_camera_front?: string | null;
    document_number?: string | null;
    personal_number?: string | null;
    date_of_birth?: string | null;
}

export interface PreparedIdentityImages {
    /** Goes straight into Kora's `identity.image`. */
    identityImageBase64: string;
    /**
     * Held for the moment the upload endpoint is known. Base64 of the back of
     * the document and of the selfie, which have no inline field today — only
     * `id_back_reference` and `selfie_reference`, both handles.
     */
    idBackBase64?: string;
    selfieBase64?: string;
}

/**
 * Prepare what Kora can be sent today.
 *
 * Only the FRONT is required to succeed. The back and the selfie are fetched
 * when they are there and their absence is not an error, because the fields
 * that would carry them are references we cannot yet produce — so failing the
 * whole cardholder creation over a missing selfie would be refusing to do the
 * part that works.
 */
export async function prepareIdentityImages(
    verification: DiditIdVerification,
    opts?: {
        /**
         * `decision.liveness_checks[0].reference_image`.
         *
         * Passed in because it does not live on the id_verification — it is a
         * sibling array on the decision — and this function is given the
         * document, not the whole decision. Supplying it is what makes the
         * selfie an actual selfie rather than a crop of the document.
         */
        livenessReferenceImage?: string | null;
    },
): Promise<Result<PreparedIdentityImages>> {
    const frontUrl = verification.front_image;

    if (!frontUrl) {
        return err(
            cardError('INVALID_REQUEST', 'We need a photo of your ID before issuing a card.', {
                providerMessage: 'didit id_verification carried no front_image',
            }),
        );
    }

    const front = await fetchImageAsBase64(frontUrl, 'id_front');
    if (!front.ok) return front;

    const out: PreparedIdentityImages = { identityImageBase64: front.value };

    if (verification.back_image) {
        const back = await fetchImageAsBase64(verification.back_image, 'id_back');
        if (back.ok) out.idBackBase64 = back.value;
    }

    /**
     * ── Three candidates, in descending order of being a real selfie ──
     *
     *   livenessReferenceImage      the frame captured during the liveness
     *                               check. An actual live photograph of the
     *                               person, which is what a selfie_reference
     *                               means. Lives on `liveness_checks[]`, NOT
     *                               on the id_verification — so a caller has
     *                               to pass it in, which is why it is a
     *                               parameter rather than read from `doc`.
     *
     *   front_image_camera_front    a frame from the user's own camera during
     *                               document capture. Live, but incidental,
     *                               and null in practice more often than not.
     *
     *   portrait_image              the face cropped out of the DOCUMENT. Not
     *                               a selfie at all — it is a photograph of a
     *                               photograph, and using it for a liveness-
     *                               backed field defeats the purpose of the
     *                               field. Last resort only.
     */
    const selfieUrl =
        opts?.livenessReferenceImage ??
        verification.front_image_camera_front ??
        verification.portrait_image;

    if (selfieUrl) {
        const selfie = await fetchImageAsBase64(selfieUrl, 'selfie');
        if (selfie.ok) out.selfieBase64 = selfie.value;
    }

    return ok(out);
}

/* ═══════════════════════════════════════════════════════════════════════
   Config this file reads
   ═══════════════════════════════════════════════════════════════════════

   DIDIT_IMAGE_HOSTS                 REQUIRED, comma-separated. The hosts
                                     document images may be fetched from.
                                     There is no default and no hardcoded
                                     host: unset means every fetch is
                                     refused, and the refusal logs the exact
                                     line to set. Run the flow once and copy
                                     it from the log. Matching is on the
                                     hostname, including subdomains, so one
                                     entry covers a CDN's shards.

   KORA_MAX_IMAGE_BASE64_BYTES       optional, defaults to 1_500_000. A GUESS
                                     until the real limit is known.

   KORA_MAX_IMAGE_DOWNLOAD_BYTES     optional, defaults to 12_000_000.

   Needs `sharp` only when an image arrives over budget.
   ══════════════════════════════════════════════════════════════════════ */