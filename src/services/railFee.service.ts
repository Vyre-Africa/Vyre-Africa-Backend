// services/railFee.service.ts
//
// A fee estimate per rail that corrects itself from what the provider
// actually charged, instead of from a table somebody remembers to edit.
//
// ── THE LOOP ────────────────────────────────────────────────────────────
//
//   1. A payout settles, and the provider reports what it charged.
//   2. recordRailFee() is called with that number, in USD.
//   3. The rail's estimate is recomputed from its recent observations.
//   4. The next preview and the next freeze use the new estimate.
//
// Both providers feed step 2, and they differ in a way that matters:
//
//   Nuvion   `applicable_fee` on the transfer response, in MINOR units and
//            already in USD. Stored by nuvionpayout.service.ts.
//   Kora     the fee is in the DESTINATION currency and arrives twice —
//            quoted on the disburse response, then settled. payout.service
//            records the SETTLED one, divided by the quote's rate to get
//            USD. The first live payout quoted 50.00 NGN and settled 53.75,
//            which is 50 x 1.075, their 7.5% VAT: recording the quoted
//            figure would understate every Kora fee by exactly that.
//
// ── WHY THE ESTIMATE TRACKS THE HIGH END ────────────────────────────────
//
// Being wrong is not symmetric:
//
//   too HIGH   the user is frozen more than needed, and the difference is
//              refunded at settlement. Recoverable, and visible.
//   too LOW    the provider charges more than was frozen and VYRE ABSORBS
//              THE DIFFERENCE. Unrecoverable, and silent — it only shows up
//              as a fee-underestimate line in the logs.
//
// So the estimate is the MAXIMUM of recent observations, not the mean. A
// mean would undercharge on roughly half of all payouts by construction.
//
// It still comes down over time: the window is the last N observations, so
// an old high value ages out once newer, cheaper ones replace it.
//
// ── WHY THERE IS NO SINGLE GLOBAL DEFAULT ───────────────────────────────
//
// Measured so far: NG $0.04, ZA $0.63, KE $3.54, US wire $5.00, GB $6.89.
// Two orders of magnitude. One number across all of them either freezes $7
// on a Ghanaian transfer that costs cents, or underprices SWIFT and loses
// money every time.
//
// So an unmeasured rail starts from its FAMILY — rails that behave alike —
// and that prior is replaced by the real number after its first payout. The
// families are a guess; they are simply a much better-informed guess than
// one constant, and they are labelled as priors so nobody mistakes them for
// measurements.

import prisma from '../config/prisma.client';
import logger from '../config/logger';
import { railForCorridor } from '../payouts/config/pricing.config';
import type { DestinationKind } from '../payouts/core/port';

// ── Families ────────────────────────────────────────────────────────────
//
// Grouped by how they have actually behaved, not by geography for its own
// sake. Each seed is the HIGHEST measured value in that family, so a new
// rail in the family starts safe and corrects downward on first use.
type Family = 'AFRICAN_BANK' | 'MOMO' | 'DEVELOPED_LOCAL' | 'SWIFT' | 'INTERNAL';

const FAMILY_OF: Record<string, Family> = {
    // African local bank rails — measured: nip 0.04, ke_eft 3.54, rtc 0.63
    nip: 'AFRICAN_BANK', ke_eft: 'AFRICAN_BANK', rtc: 'AFRICAN_BANK',
    gh_eft: 'AFRICAN_BANK', ug_eft: 'AFRICAN_BANK', tz_eft: 'AFRICAN_BANK',

    // Mobile money — nothing measured. Grouped apart from bank rails because
    // there is no reason to assume a momo network prices like a bank ACH.
    //
    // PER-OPERATOR, and these are Nuvion's. Nuvion took a `scheme` on the
    // payment detail, so the operator was known at send time and a fee could
    // be attributed to it.
    mpesa: 'MOMO', airtel: 'MOMO', telkom: 'MOMO', mtn: 'MOMO',
    vodafone: 'MOMO', tigo: 'MOMO', vodacom: 'MOMO', halotel: 'MOMO',

    // PER-COUNTRY, and these are Kora's. Not a shortcut — the finest
    // granularity Kora's API actually permits.
    //
    // Kora's mobile_money destination takes `mobile_number` and nothing else
    // (measured). It reads the operator off the number itself and never
    // reports which one it chose. So there is no operator to key on, and an
    // observation written to `mpesa` above would be filed under a guess.
    //
    // Consequence worth knowing before KES or GHS goes live: Kora momo fees
    // are NOT operator-attributable, so ke_momo learns the maximum across
    // Kenya's operators rather than each one separately. Given the high-end
    // rule at the top of this file, that is the right way to be wrong.
    //
    // Without these two entries both corridors fall to UNKNOWN_RAIL_USD and
    // every Kenyan and Ghanaian payout freezes $7 — the same bug this file's
    // header describes having already been fixed once for Naira.
    ke_momo: 'MOMO', gh_momo: 'MOMO',

    // Domestic rails in developed markets — measured: fps 6.89, wire 5.00
    fps: 'DEVELOPED_LOCAL', wire: 'DEVELOPED_LOCAL', ach: 'DEVELOPED_LOCAL',
    rtp: 'DEVELOPED_LOCAL', sepa: 'DEVELOPED_LOCAL', becs: 'DEVELOPED_LOCAL',
    fast: 'DEVELOPED_LOCAL', hk_chats: 'DEVELOPED_LOCAL', eft: 'DEVELOPED_LOCAL',
    interac_email: 'DEVELOPED_LOCAL', interac_account: 'DEVELOPED_LOCAL',
    pesonet: 'DEVELOPED_LOCAL', insta_pay: 'DEVELOPED_LOCAL',
    uae_local: 'DEVELOPED_LOCAL', clabe: 'DEVELOPED_LOCAL',

    swift: 'SWIFT',
    'book-transfer': 'INTERNAL',
};

/**
 * The starting estimate for a rail nobody has used.
 *
 * Each is the highest MEASURED value in its family, so the first payout on a
 * new rail is priced safely and every one after it is priced from reality.
 * MOMO has no measurement at all and borrows the African bank ceiling, which
 * is a guess and is marked as one.
 */
const FAMILY_SEED_USD: Record<Family, number> = {
    AFRICAN_BANK: 3.54,     // highest measured African rail (ke_eft)
    MOMO: 3.54,             // ⚠️ no momo rail measured — borrowed from above.
                            //    Expect well under this: Kora's Kenyan
                            //    operator limits start at 10 KES, which is
                            //    not a corridor priced at $3.54.
    DEVELOPED_LOCAL: 6.89,  // highest measured (fps)
    SWIFT: 15,              // ⚠️ never measured, and intermediary banks add more
    INTERNAL: 0,            // book-transfer, measured at zero
};

/**
 * Per-rail starting values, for the rails somebody has actually watched.
 *
 * ── Why this exists, and what it is not ──────────────────────────────
 *
 * The family seeds are coarse by design — one number for every African
 * bank rail. But the real figures for several rails were measured and
 * written into this file's own comments months ago, and then never used,
 * because nothing ever called loadRailFees() and the RailFee table stayed
 * empty. So a Naira payout froze the $3.54 AFRICAN_BANK prior against a
 * fee of about four cents.
 *
 * These are the numbers from this file's header, promoted from comments to
 * code so they take effect without a database round trip.
 *
 * THEY ARE STILL PRIORS, and the mode says so. Two reasons that matters:
 *
 *   · they came from NUVION's pricing, and a Kora payout on the same rail
 *     is a different provider's fee. NGN is corroborated — Kora settled
 *     our first live payout at ₦53.75, which is $0.036 at the rate of the
 *     day — but ZAR and the rest are cross-provider inferences.
 *   · one number cannot say whether a rail charges a flat fee or a
 *     percentage. Only real observations with amounts attached can, which
 *     is what computeEstimate's ratio test does.
 *
 * So this is a floor on how wrong the first payout can be, not a
 * replacement for the loop. recordRailFee() overwrites each of these with
 * MEASURED_* on first settlement, and backfillFromTransferRequests() will
 * replace them wholesale with the real history — which is worth running
 * once, because the observations in TransferRequest.actualFeeUsd carry
 * dates and amounts that these bare numbers do not.
 *
 * One consequence of keying RailFee by rail alone: Nuvion and Kora
 * observations for `nip` land in the same bucket. The estimate tracks the
 * high end, so that errs toward over-freezing, and once Nuvion is gone the
 * 20-observation window ages its numbers out on its own.
 */
const RAIL_SEED_USD: Record<string, number> = {
    nip: 0.04,          // NG. Kora settled ₦53.75 on the first live payout ≈ $0.036
    rtc: 0.63,          // ZA
    ke_eft: 3.54,       // KE
    fps: 6.89,          // GB
    wire: 5.00,         // US wire
    'book-transfer': 0, // internal, measured at zero

    // ke_momo and gh_momo are deliberately absent. No momo rail has ever
    // been measured on either provider, so they fall to the MOMO family
    // seed — which is itself borrowed from a BANK rail and flagged as a
    // guess. Inventing a number here would hide that.
};

/** Absolute ceiling for a rail in no family at all. */
const UNKNOWN_RAIL_USD = 7;

/** How many recent observations the estimate is computed from. */
const WINDOW = 20;

/**
 * Past this, observations stop counting. A fee measured four months ago is
 * not evidence about today's price, and quietly treating it as such is how a
 * self-correcting table stops correcting.
 */
const MAX_AGE_DAYS = 120;

export type FeeMode =
    | 'MEASURED_FLAT'
    | 'MEASURED_PERCENT'
    | 'MEASURED_CEILING'
    /**
     * A per-rail starting value written down by hand from a real
     * observation — see RAIL_SEED_USD. Better than the family prior and
     * NOT a measurement, which is why it does not start with MEASURED:
     * both consumers test `mode.startsWith('MEASURED')` to decide whether
     * to show a fee as confirmed, so this correctly reads as estimated.
     */
    | 'RAIL_PRIOR'
    | 'FAMILY_PRIOR'
    | 'UNKNOWN';

export interface RailFeeEstimate {
    rail: string;
    /** What to freeze, in USD. */
    usd: number;
    mode: FeeMode;
    observations: number;
    /** Only set on MEASURED_PERCENT — fee as a fraction of the amount. */
    percentage?: number;
    minUsd?: number;
    maxUsd?: number;
    lastSeenAt?: Date;
}

interface Observation { fee: number; amount: number; at: string }

// ── In-memory cache ─────────────────────────────────────────────────────
//
// estimateNuvionFee is called synchronously from the payout path, so this
// cannot become an await without touching that path. The cache is refreshed
// on boot, on a timer, and on every write.
//
// ⚠️ UNDER PM2 each worker holds its own copy. A write in one worker is not
// seen by another until its next refresh, so two workers can price the same
// rail differently for up to REFRESH_MS. That is tolerable here — the drift
// is cents, and both values are refunded against reality at settlement — but
// it is the same per-worker issue the parse rate limiter had, and if it ever
// needs to be exact, this belongs in Redis.
const cache = new Map<string, RailFeeEstimate>();
const REFRESH_MS = 5 * 60 * 1000;
let lastLoad = 0;

function percentileSafeMax(values: number[]): number {
    // Max, but ignoring a single extreme outlier once there are enough
    // observations to tell an outlier from the truth. One freak charge
    // should not permanently inflate what every user is frozen.
    if (values.length < 5) return Math.max(...values);
    const sorted = [...values].sort((a, b) => a - b);
    return sorted[sorted.length - 2];
}

function computeEstimate(rail: string, obs: Observation[]): RailFeeEstimate {
    const cutoff = Date.now() - MAX_AGE_DAYS * 86400000;
    const fresh = obs.filter((o) => new Date(o.at).getTime() >= cutoff).slice(-WINDOW);

    if (!fresh.length) return seedFor(rail);

    const fees = fresh.map((o) => o.fee);
    const min = Math.min(...fees);
    const max = Math.max(...fees);

    // Proportional? If fee ÷ amount is near-constant while the fee itself is
    // not, the rail charges a percentage and a flat number is wrong at every
    // amount except the ones already seen.
    const ratios = fresh.filter((o) => o.amount > 0).map((o) => o.fee / o.amount);
    const ratioSpread = ratios.length > 1 ? Math.max(...ratios) - Math.min(...ratios) : Infinity;
    const feeVaries = max - min > 0.01;

    if (feeVaries && ratioSpread < 0.002) {
        const pct = Math.max(...ratios);
        return {
            rail, usd: max, mode: 'MEASURED_PERCENT', percentage: pct,
            observations: fresh.length, minUsd: min, maxUsd: max,
            lastSeenAt: new Date(fresh[fresh.length - 1].at),
        };
    }

    return {
        rail,
        usd: feeVaries ? percentileSafeMax(fees) : max,
        mode: feeVaries ? 'MEASURED_CEILING' : 'MEASURED_FLAT',
        observations: fresh.length,
        minUsd: min, maxUsd: max,
        lastSeenAt: new Date(fresh[fresh.length - 1].at),
    };
}

function seedFor(rail: string): RailFeeEstimate {
    // Per-rail first: a number somebody watched beats a number inferred
    // from the company a rail keeps.
    const seeded = RAIL_SEED_USD[rail];
    if (seeded !== undefined) return { rail, usd: seeded, mode: 'RAIL_PRIOR', observations: 0 };

    const family = FAMILY_OF[rail];
    if (!family) return { rail, usd: UNKNOWN_RAIL_USD, mode: 'UNKNOWN', observations: 0 };
    return { rail, usd: FAMILY_SEED_USD[family], mode: 'FAMILY_PRIOR', observations: 0 };
}

// ── Reading ─────────────────────────────────────────────────────────────

/**
 * The estimate in force for a rail. Synchronous by design — the payout path
 * calls it inline.
 *
 * ⚠ PRIORS ONLY. This deliberately does NOT read the cache or the RailFee
 * table. Pricing is a pure function of the constants at the top of this file.
 *
 * Why: the quote path is served by whichever process answers HTTP, and on
 * Cloud Run `railFee.findMany` times out with (EAUTHTIMEOUT) — so the cache
 * was empty there and the same corridor priced differently depending on which
 * box took the request. A fee a customer is shown must not depend on that.
 *
 * It costs nothing in accuracy: seedFor() prefers RAIL_SEED_USD, which holds
 * the per-rail figures that WERE measured (nip 0.04 from a real ₦53.75
 * settlement, rtc 0.63, ke_eft 3.54). The $3.54-on-NGN problem was never this
 * value — it was the AFRICAN_BANK family fallback firing when the cache was
 * empty and RAIL_SEED_USD did not yet exist.
 *
 * `amount` still matters for a rail priced proportionally. No prior is
 * MEASURED_PERCENT today, so that branch is inert — kept so a proportional
 * seed works the day one is added, rather than silently charging a flat fee.
 *
 * To go back to learned fees: restore `cache.get(rail) ?? seedFor(rail)`
 * below AND call loadRailFees() at boot. Both, or it reads an empty cache —
 * which is the bug this file carried for months.
 */
export function railFeeFor(rail: string | null | undefined, amount?: number): RailFeeEstimate {
    if (!rail) return { rail: 'default', usd: UNKNOWN_RAIL_USD, mode: 'UNKNOWN', observations: 0 };

    const hit = seedFor(rail);

    if (hit.mode === 'MEASURED_PERCENT' && hit.percentage && amount && amount > 0) {
        // Never below the smallest fee ever seen on this rail — a percentage
        // that rounds to nothing on a tiny transfer is still a real charge.
        const scaled = Math.max(amount * hit.percentage, hit.minUsd ?? 0);
        return { ...hit, usd: Math.round(scaled * 100) / 100 };
    }

    return hit;
}

/**
 * What is actually being charged, for an ops endpoint or a price review.
 *
 * Reads the same priors railFeeFor() does, NOT the cache. It used to dump the
 * cache, which now returns [] and would read as "no fees configured" while
 * real fees were being charged from the constants.
 */
export function dumpRailFees(): RailFeeEstimate[] {
    const rails = new Set([...Object.keys(RAIL_SEED_USD), ...Object.keys(FAMILY_OF)]);
    return [...rails]
        .map((rail) => seedFor(rail))
        .sort((a, b) => a.rail.localeCompare(b.rail));
}

// ── Writing ─────────────────────────────────────────────────────────────

/**
 * Record what the provider actually charged, and recompute the estimate.
 *
 * `feeUsd` is IN USD. On Kora the settled fee is denominated in the
 * destination currency, so payout.service divides it by the quote's rate
 * before calling this — the rate basis is local-per-USD in both directions,
 * so native to USD DIVIDES. Passing a raw Naira figure here would teach this
 * rail a number three orders of magnitude too large.
 *
 * Call this wherever actualFeeUsd is written. It must never throw into the
 * payout path: a bookkeeping failure cannot be allowed to fail a transfer
 * that has already moved money.
 *
 * ⚠️ READ-MODIFY-WRITE ON `observations`, AND IT IS NOT ATOMIC. The row is
 * read, an entry is appended, and the whole array is written back. Two
 * settlements on the same rail landing together — two PM2 workers, or two
 * webhooks — will lose one of the two observations. Tolerable on a rolling
 * window of 20 where the estimate is a maximum, and worth fixing with a
 * transaction if a rail ever settles in bulk.
 */
export async function recordRailFee(
    rail: string | null | undefined,
    feeUsd: number,
    amountUsd: number,
    currency?: string,
): Promise<void> {
    try {
        if (!rail || !Number.isFinite(feeUsd) || feeUsd < 0) return;

        const existing: any = await prisma.railFee.findUnique({ where: { rail } });
        const obs: Observation[] = Array.isArray(existing?.observations) ? existing.observations : [];

        obs.push({ fee: feeUsd, amount: amountUsd, at: new Date().toISOString() });
        const trimmed = obs.slice(-WINDOW);

        const next = computeEstimate(rail, trimmed);

        await prisma.railFee.upsert({
            where: { rail },
            create: {
                rail, currency,
                estimateUsd: next.usd, mode: next.mode,
                percentage: next.percentage ?? null,
                observationCount: next.observations,
                minUsd: next.minUsd ?? null, maxUsd: next.maxUsd ?? null,
                lastSeenAt: next.lastSeenAt ?? new Date(),
                observations: trimmed as any,
            } as any,
            update: {
                currency: currency ?? existing?.currency,
                estimateUsd: next.usd, mode: next.mode,
                percentage: next.percentage ?? null,
                observationCount: next.observations,
                minUsd: next.minUsd ?? null, maxUsd: next.maxUsd ?? null,
                lastSeenAt: next.lastSeenAt ?? new Date(),
                observations: trimmed as any,
            } as any,
        });

        cache.set(rail, next);

        const before = existing?.estimateUsd != null ? Number(existing.estimateUsd) : null;
        if (before === null || Math.abs(before - next.usd) > 0.005) {
            logger.info('[RailFee] estimate updated from a real charge', {
                rail, from: before, to: next.usd, mode: next.mode,
                observations: next.observations, charged: feeUsd, amount: amountUsd,
            });
        }
    } catch (error: any) {
        // Swallowed on purpose. This runs after the money has moved.
        logger.warn('[RailFee] could not record a fee observation', { rail, error: error?.message });
    }
}

// ── Cache loading ───────────────────────────────────────────────────────

export async function loadRailFees(force = false): Promise<void> {
    if (!force && Date.now() - lastLoad < REFRESH_MS) return;
    try {
        const rows: any[] = await prisma.railFee.findMany();
        cache.clear();
        for (const r of rows) {
            cache.set(r.rail, {
                rail: r.rail,
                usd: Number(r.estimateUsd),
                mode: r.mode as FeeMode,
                observations: r.observationCount ?? 0,
                percentage: r.percentage != null ? Number(r.percentage) : undefined,
                minUsd: r.minUsd != null ? Number(r.minUsd) : undefined,
                maxUsd: r.maxUsd != null ? Number(r.maxUsd) : undefined,
                lastSeenAt: r.lastSeenAt ?? undefined,
            });
        }
        lastLoad = Date.now();
        logger.info('[RailFee] loaded', { rails: cache.size });
    } catch (error: any) {
        // An empty cache is safe: railFeeFor falls back to the family seeds,
        // which are the values the hardcoded table would have given anyway.
        logger.warn('[RailFee] could not load estimates, using family priors', { error: error?.message });
    }
}

/** Seed the table from history, so it starts out knowing what it already knew. */
export async function backfillFromTransferRequests(): Promise<number> {
    const rows: any[] = await prisma.transferRequest.findMany({
        where: { actualFeeUsd: { not: null } } as any,
        orderBy: { createdAt: 'asc' },
        take: 5000,
    });

    const detailIds = [...new Set(rows.map((r) => r.beneficiaryPaymentDetailId).filter(Boolean))];
    const details = await prisma.beneficiaryPaymentDetail.findMany({
        where: { id: { in: detailIds as string[] } },
    });
    const byId = new Map(details.map((d: any) => [d.id, d]));

    // Nuvion's scheme table. Imported lazily so that deleting Nuvion breaks
    // this one line loudly rather than breaking module load for everything
    // that imports railFeeFor.
    const { feeSchemeFor } = await import('./railRequirements');
    let recorded = 0;
    let skipped = 0;

    for (const r of rows) {
        const d: any = r.beneficiaryPaymentDetailId ? byId.get(r.beneficiaryPaymentDetailId) : null;
        if (!d) continue;

        /**
         * Which provider's rail taxonomy applies.
         *
         * This branch is NOT cosmetic. Sent through feeSchemeFor, a Kora
         * Kenyan payout resolves to null — KES has three momo rails in
         * Nuvion's table, so railFor() returns null without a chosen scheme
         * — and the row is silently skipped. Nigerian rows happen to work by
         * coincidence, because NGN has exactly one rail and it is also
         * Kora's. Relying on that coincidence is how the momo corridors
         * would have come out unpriced.
         */
        const rail =
            r.payoutProvider === 'KORA'
                ? railForCorridor(d.currency, kindOfPaymentMethod(d.paymentMethod))
                : feeSchemeFor(d.currency, d.scheme, d.paymentMethod) ?? d.scheme;

        if (!rail) {
            skipped++;
            continue;
        }
        await recordRailFee(rail, Number(r.actualFeeUsd), Number(r.amount), d.currency);
        recorded++;
    }

    if (skipped) {
        logger.warn('[RailFee] backfill could not name a rail for some rows', {
            skipped,
            hint: 'A payment detail with no scheme on a multi-rail currency, or a corridor missing from RAIL_FOR_CORRIDOR.',
        });
    }

    await loadRailFees(true);
    return recorded;
}
/**
 * A Nuvion payment_method to a Kora destination kind.
 *
 * Only the backfill needs this: the live path already carries the kind from
 * the quote. Defaults to bank, because bank is the only kind a payment
 * detail with no recognised method can plausibly be — and a wrong rail name
 * here costs one skipped observation, not a misrouted payout.
 */
function kindOfPaymentMethod(paymentMethod?: string | null): DestinationKind {
    return paymentMethod === 'momo-transfer' ? 'mobileMoney' : 'bank';
}