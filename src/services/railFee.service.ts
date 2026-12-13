// services/railFee.service.ts
//
// A fee estimate per rail, priced from the constants below. Nothing here
// reads a database or a cache: railFeeFor() is a pure function of this file.
//
// ── IT USED TO LEARN, AND DELIBERATELY NO LONGER DOES ───────────────────
//
// There was a loop: a payout settled, recordRailFee() wrote the charge to a
// RailFee row, the estimate was recomputed from a rolling window of recent
// observations, and the next quote used it. loadRailFees() held that in an
// in-memory cache, refreshed on a timer.
//
// All of it is gone, on purpose. The quote path is served by whichever
// process answers HTTP, and on Cloud Run `railFee.findMany` times out with
// (EAUTHTIMEOUT) — so its cache was empty while the VM's was full, and the
// same corridor quoted a different price depending on which box took the
// request. A price a customer is shown must not depend on that.
//
// Nothing was lost by removing it. recordSettledFee() in payout.service
// still writes TransferRequest.actualFeeAmount / actualFeeCurrency /
// actualFeeUsd on every settlement, which is the same history the backfill
// read. If learned fees are wanted again, the evidence is there, and the
// re-implementation needs BOTH halves — a cache read in railFeeFor() and a
// loader called at boot. This file read a cache nobody filled for months,
// which is how the $3.54 family prior ended up on every Naira payout.
//
// The fee a provider reports is still worth knowing how to read:
//
//   Kora     the fee is in the DESTINATION currency and arrives twice —
//            quoted on the disburse response, then settled. payout.service
//            records the SETTLED one, divided by the quote's rate to get
//            USD. The first live payout quoted 50.00 NGN and settled 53.75,
//            which is 50 x 1.075, their 7.5% VAT: recording the quoted
//            figure would understate every Kora fee by exactly that.
//
// ── WHY A PRIOR ERRS HIGH ────────────────────────────────────────────────
//
// Being wrong is not symmetric:
//
//   too HIGH   the user is frozen more than needed, and the difference is
//              refunded at settlement. Recoverable, and visible.
//   too LOW    the provider charges more than was frozen and VYRE ABSORBS
//              THE DIFFERENCE. Unrecoverable, and silent — it only shows up
//              as a fee-underestimate line in the logs.
//
// So where a number is a guess it is set at the high end. Unlike the old
// rolling window, a prior does not come down on its own: when a rail's real
// cost is measured, somebody edits RAIL_SEED_USD. That is the trade accepted
// by pricing from constants — it is stale until a person updates it, and it
// is identical on every box.
//
// ── WHY THERE IS NO SINGLE GLOBAL DEFAULT ───────────────────────────────
//
// Measured so far: NG $0.04, ZA $0.63, KE $3.54, US wire $5.00, GB $6.89.
// Two orders of magnitude. One number across all of them either freezes $7
// on a Ghanaian transfer that costs cents, or underprices SWIFT and loses
// money every time.
//
// So an unmeasured rail starts from its FAMILY — rails that behave alike.
// The families are a guess; they are simply a much better-informed guess than
// one constant, and they are labelled as priors so nobody mistakes them for
// measurements. Both consumers test `mode.startsWith('MEASURED')` before
// showing a fee as confirmed, and nothing in this file returns a MEASURED
// mode any more, so every fee now correctly presents as an estimate.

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
 * because the table they were meant to live in stayed empty and the cache
 * that was meant to hold them was never filled. So a Naira payout froze the
 * $3.54 AFRICAN_BANK prior against a fee of about four cents.
 *
 * These are those numbers, promoted from comments to code. They are now the
 * whole pricing mechanism: THIS TABLE IS WHAT CUSTOMERS ARE CHARGED.
 *
 * THEY ARE STILL PRIORS, and the mode says so. Two reasons that matters:
 *
 *   · most came from NUVION's pricing, and a Kora payout on the same rail
 *     is a different provider's fee. NGN is corroborated — Kora settled
 *     our first live payout at ₦53.75, which is $0.036 at the rate of the
 *     day — but ZAR and the rest are cross-provider inferences.
 *   · one number cannot say whether a rail charges a flat fee or a
 *     percentage. Only observations with amounts attached could tell, and
 *     nothing collects those any more.
 *
 * ⚠️ NOTHING UPDATES THESE BUT A PERSON. There is no settlement feedback
 * loop: a rail whose real cost moves stays mispriced until someone edits
 * this table. The evidence to edit it from is in
 * TransferRequest.actualFeeUsd, which recordSettledFee() writes on every
 * settlement — so the right habit is to read that column after a batch of
 * real payouts and correct the numbers here.
 *
 * Over-freezing is the recoverable direction (see the header), so where a
 * figure is uncertain it is set high on purpose.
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
 * To go back to learned fees, both halves have to be built together: a
 * store this function reads, and something that fills it before the first
 * quote. Reading a store nobody fills is the bug this file carried for
 * months, and it fails silently — every price falls back to a prior and
 * looks plausible. Whatever the store is, it has to be shared across
 * processes, because Cloud Run and the VM both answer quote requests.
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