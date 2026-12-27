import prisma from '../config/prisma.client';

// ─── Tier Limits (all values in USD) ──────────────────────────────────────────
//
// ── The ladder, after the renumber ────────────────────────────────────────────
//
//   0  Anonymous   nothing                   $200 per trade
//   1  Basic       Didit identity session    $5,000 / month      (was $10,000)
//   2  Standard    Didit address session     $100,000 / month    (was $50,000)
//   3  Enhanced    manual review, on request uncapped
//
// What moved: the Didit identity session used to grant tier 2 and now grants
// tier 1; the address session used to grant tier 3 and now grants tier 2;
// tier 3 is no longer reachable by webhook at all and is granted by hand
// after Vyre's own due diligence. `grantedBy` below records that, so the
// webhook asks this table which tier a workflow grants instead of carrying
// its own copy of the mapping.
//
// This table is the ONLY place a limit is written down. The webhook's upgrade
// notification used to contain a hardcoded "$50,000/month" sentence, which
// meant the number a user was told and the number enforced were two separate
// facts that happened to agree. `upgradeMessage` at the bottom of this file
// derives that copy from here.

export const KYC_TIERS = {
  0: {
    name: 'Anonymous',
    perTradeUsd: 200,
    // ⚠️ No monthly aggregate. Fifty trades of $199 is $9,950 moved with no
    // identity attached and no rule noticing — textbook structuring. Setting
    // this to a number is all it takes to close; the check below already
    // reads it. Left null to preserve current behaviour rather than change
    // policy without being asked.
    monthlyUsd: null,
    requirement: 'No verification required',
    grantedBy: 'none',
  },
  1: {
    name: 'Basic',
    perTradeUsd: null,
    monthlyUsd: 5_000,
    requirement: 'Government ID + selfie match',
    grantedBy: 'didit_identity',
  },
  2: {
    name: 'Standard',
    perTradeUsd: null,
    monthlyUsd: 100_000,
    requirement: 'Proof of address',
    grantedBy: 'didit_address',
  },
  3: {
    name: 'Enhanced',
    perTradeUsd: null,
    monthlyUsd: null,
    requirement: 'Full enhanced due diligence, by request',
    grantedBy: 'manual',
  },
} as const;

export type KycTier = keyof typeof KYC_TIERS;
export type TierGrant = (typeof KYC_TIERS)[KycTier]['grantedBy'];

/**
 * Which tier a grant route confers. The webhook imports this rather than
 * hardcoding 1 and 2, so a future renumber is a change to the table above
 * and nothing else.
 */
export const TIER_FOR_GRANT: Record<Exclude<TierGrant, 'none'>, KycTier> = {
  didit_identity: 1,
  didit_address: 2,
  manual: 3,
};

// A single trade at or above this is allowed but flagged for a human.
//
// NOTE: this was equal to the old tier 2 monthly cap. That is now a
// coincidence rather than a relationship — tier 2 is $100,000 and this is
// still $50,000, so a Standard user can make two unflagged trades that
// exhaust their month. If it was meant to track the top monthly cap, it
// should be derived; if it is an independent "large trade" threshold, it is
// fine as a literal. Worth a decision either way.
const MANUAL_REVIEW_THRESHOLD_USD = 50_000;

// ─── Types ─────────────────────────────────────────────────────────────────────

export interface LimitCheckResult {
  allowed: boolean;
  flagForReview: boolean;
  reason?: string;
  remainingUsd?: number;
  limitUsd?: number;
  usedUsd?: number;
}

// ─── Safe tier resolver ────────────────────────────────────────────────────────
// Coerces any incoming value (string "0", number 0, undefined, null) to a valid
// KycTier key. Defaults to 0 (Anonymous) if the value is unrecognised.

function resolveTier(raw: any): KycTier {
  const n = Number(raw);
  if (n === 0 || n === 1 || n === 2 || n === 3) return n as KycTier;
  return 0;
}

// ─── Check limit before creating an order ──────────────────────────────────────

export async function checkKycLimit({
  userId,
  kycTier,
  tradeAmountUsd,
}: {
  userId: string | null;
  kycTier: KycTier | number | string;
  tradeAmountUsd: number;
}): Promise<LimitCheckResult> {
  const tier = resolveTier(kycTier);
  const limits = KYC_TIERS[tier];

  // 0. The amount must be a real number.
  //
  // ⚠️ SEPARATE FIX — revertable on its own, nothing else depends on it.
  //
  // Without this the limits fail OPEN. `toUsd` returns NaN when ratePerUsd is
  // absent or malformed, and every comparison against NaN is false: the
  // per-trade check passes, the monthly check passes, flagForReview is false,
  // and the trade is allowed at any size with no review. `recordUsage` then
  // increments volumeUsd by NaN, which poisons that user's counter for the
  // rest of the period — every later check against it is NaN too.
  //
  // ratePerUsd === 0 was already safe by accident (Infinity > cap blocks).
  // It is a missing or NaN rate that gets through.
  if (!Number.isFinite(tradeAmountUsd) || tradeAmountUsd < 0) {
    return {
      allowed: false,
      flagForReview: true,
      reason: 'Could not value this trade in USD. Please try again in a moment.',
    };
  }

  // 1. Per-trade cap — Tier 0 only
  if (limits.perTradeUsd !== null && tradeAmountUsd > limits.perTradeUsd) {
    return {
      allowed: false,
      flagForReview: false,
      reason: `Anonymous trades are limited to $${limits.perTradeUsd.toLocaleString()} per transaction. Create an account and verify your identity to trade more.`,
      limitUsd: limits.perTradeUsd,
    };
  }

  // 2. Monthly cap — Tier 1 & 2 only
  if (limits.monthlyUsd !== null && userId) {
    const usedUsd = await getMonthlyUsage(userId);
    const remainingUsd = Math.max(0, limits.monthlyUsd - usedUsd);

    if (usedUsd + tradeAmountUsd > limits.monthlyUsd) {
      return {
        allowed: false,
        flagForReview: false,
        reason: `You have $${remainingUsd.toLocaleString(undefined, { maximumFractionDigits: 2 })} remaining in your monthly limit. Upgrade your verification level or reduce your trade amount.`,
        remainingUsd,
        limitUsd: limits.monthlyUsd,
        usedUsd,
      };
    }

    return {
      allowed: true,
      flagForReview: tradeAmountUsd >= MANUAL_REVIEW_THRESHOLD_USD,
      remainingUsd: remainingUsd - tradeAmountUsd,
      limitUsd: limits.monthlyUsd,
      usedUsd,
    };
  }

  return {
    allowed: true,
    flagForReview: tradeAmountUsd >= MANUAL_REVIEW_THRESHOLD_USD,
  };
}

// ─── Record usage after a trade settles ───────────────────────────────────────

export async function recordUsage({
  userId,
  amountUsd,
}: {
  userId: string;
  amountUsd: number;
}): Promise<void> {
  // Same guard as the check, for the same reason: a NaN increment is
  // unrecoverable without a manual correction, because every later read of
  // volumeUsd is NaN too. Throwing is correct here — trackKycUsage below
  // catches it and logs, so a bad value is visible instead of silently
  // destroying the counter.
  if (!Number.isFinite(amountUsd) || amountUsd < 0) {
    throw new Error(`recordUsage refused a non-finite amount: ${amountUsd}`);
  }

  const { periodStart, periodEnd } = getCurrentPeriod();

  await prisma.kycUsage.upsert({
    where: { userId_periodStart: { userId, periodStart } },
    update: { volumeUsd: { increment: amountUsd } },
    create: { userId, periodStart, periodEnd, volumeUsd: amountUsd },
  });
}

// ─── Give back a reservation ──────────────────────────────────────────────────
//
// recordUsage() refuses a negative amount, deliberately and rightly — a
// negative increment is how a counter gets quietly destroyed. So releasing a
// reservation needs its own door rather than a sign flip.
//
// This exists because the limit is now claimed BEFORE the money moves, not
// recorded after. Claiming first is what makes the cap real: two concurrent
// withdrawals that each pass a read-then-write check will both pass it, and
// the user spends twice their remaining allowance. Claiming first also means
// a request that then FAILS has taken allowance it never used, and this
// hands it back.
//
// Clamped at zero. A release larger than what is recorded would push the
// counter negative, and a negative counter reads as "plenty of room left"
// for the rest of the month — the exact failure the guards above exist to
// prevent.
export async function releaseUsage({
  userId,
  amountUsd,
}: {
  userId: string;
  amountUsd: number;
}): Promise<void> {
  if (!Number.isFinite(amountUsd) || amountUsd <= 0) return;

  const { periodStart } = getCurrentPeriod();
  const row = await prisma.kycUsage.findUnique({
    where: { userId_periodStart: { userId, periodStart } },
    select: { volumeUsd: true },
  });
  if (!row) return;

  const next = Math.max(0, Number(row.volumeUsd) - amountUsd);
  await prisma.kycUsage.update({
    where: { userId_periodStart: { userId, periodStart } },
    data: { volumeUsd: next },
  });
}

// ─── Get current month usage ───────────────────────────────────────────────────

export async function getMonthlyUsage(userId: string): Promise<number> {
  const { periodStart } = getCurrentPeriod();

  const record = await prisma.kycUsage.findUnique({
    where: { userId_periodStart: { userId, periodStart } },
  });

  const used = record?.volumeUsd ?? 0;
  // A counter already poisoned by a pre-fix NaN write must not read back as
  // NaN, or every check for that user silently passes. Treating it as 0 is
  // wrong in the user's favour; treating it as unusable would lock them out
  // of a working account. 0 plus a loud log is the lesser harm, and the log
  // is what tells you a correction is needed.
  if (!Number.isFinite(used)) {
    console.error('[getMonthlyUsage] non-finite volumeUsd on record — treating as 0', {
      userId,
      used,
    });
    return 0;
  }
  return used;
}

// ─── Get full usage summary ────────────────────────────────────────────────────

export async function getUsageSummary(userId: string, kycTier: KycTier | number | string) {
  const tier = resolveTier(kycTier);
  const limits = KYC_TIERS[tier];
  const usedUsd = await getMonthlyUsage(userId);
  const { periodStart, periodEnd } = getCurrentPeriod();

  return {
    kycTier: tier,
    tierName: limits.name,
    usedUsd,
    monthlyLimitUsd: limits.monthlyUsd,
    remainingUsd:
      limits.monthlyUsd !== null ? Math.max(0, limits.monthlyUsd - usedUsd) : null,
    perTradeLimitUsd: limits.perTradeUsd,
    periodStart,
    periodEnd,
    resetsAt: periodEnd,
  };
}

// ─── Convert local currency amount to USD ─────────────────────────────────────

const STABLECOINS = ['USD', 'USDC', 'USDT', 'PYUSD'];

/**
 * Local currency units per USD, for converting a CAP. Never for pricing.
 *
 * ⚠️ A rate 10% stale moves a $5,000 monthly cap by $500, which is
 *    tolerable. The same number in a quote is a mispriced trade, which is
 *    not. Nothing here may be reused for money.
 *
 * It exists because callers reached for `order.price ?? 1`, and a fallback
 * of 1 is not a rate — toUsd DIVIDES by it, so ₦50,000 becomes fifty
 * thousand dollars and a tier cap empties on the first transfer. A rate
 * that is slightly wrong is survivable; one that is out by three orders of
 * magnitude locks a legitimate user out of their account for a month.
 *
 * Override per currency with KYC_RATE_<ISO>, e.g. KYC_RATE_NGN=1620.
 */
const FALLBACK_RATES: Record<string, number> = {
    NGN: 1550,
    GHS: 15,
    KES: 129,
    ZAR: 18,
};

/** How old a quoted rate may be before the table is preferred. */
const QUOTE_RATE_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * The best rate available, preferring one the business actually traded at.
 *
 * Limits are measured in dollars, so every amount has to become dollars
 * somewhere — and the weakest part of doing that was a hardcoded table.
 * PayoutQuote.customerRate is a real rate, refreshed every time anybody
 * quotes a payout, so for any currency Vyre pays out to there is usually a
 * recent one sitting in the database already.
 *
 * Order of preference:
 *   1. a stablecoin, where no rate exists or is needed
 *   2. KYC_RATE_<ISO>, for pinning one by hand
 *   3. the most recent PayoutQuote for that currency, within a week
 *   4. the static table
 *   5. null — refuse, rather than assume parity with the dollar
 *
 * The age bound matters: a quote from six months ago is worse than the
 * table, because it looks live and is not. A week is well inside the drift
 * that a monthly cap can absorb.
 */
export async function kycRatePerUsdLive(iso: string): Promise<number | null> {
  if (!iso) return null;
  const key = iso.toUpperCase();
  if (STABLECOINS.includes(key)) return 1;

  const fromEnv = Number(process.env[`KYC_RATE_${key}`]);
  if (Number.isFinite(fromEnv) && fromEnv > 0) return fromEnv;

  try {
    const quote = await prisma.payoutQuote.findFirst({
      where: {
        destinationCurrency: key,
        createdAt: { gte: new Date(Date.now() - QUOTE_RATE_MAX_AGE_MS) },
      },
      orderBy: { createdAt: 'desc' },
      select: { customerRate: true },
    });
    const rate = Number(quote?.customerRate);
    if (Number.isFinite(rate) && rate > 0) return rate;
  } catch {
    // A database hiccup must not decide whether a cap applies. Fall through
    // to the table, which is wrong by a little rather than absent entirely.
  }

  return FALLBACK_RATES[key] ?? null;
}

/**
 * The synchronous form: env, then the table, then null.
 *
 * For callers that cannot await — event.service's fire-and-forget recorder —
 * and that already hold the right rate anyway (`order.price` IS the rate
 * for that trade), so this is only ever their last resort.
 *
 * NULL, not 1. A caller that cannot price something must refuse it or skip
 * recording it — never assume parity with the dollar.
 */
export function kycRatePerUsd(iso: string): number | null {
    if (!iso) return null;
    const key = iso.toUpperCase();
    if (STABLECOINS.includes(key)) return 1;   // toUsd ignores it for these
    const fromEnv = Number(process.env[`KYC_RATE_${key}`]);
    if (Number.isFinite(fromEnv) && fromEnv > 0) return fromEnv;
    return FALLBACK_RATES[key] ?? null;
}

export function toUsd({
  amount,
  currencyIso,
  ratePerUsd,
}: {
  amount: number;
  currencyIso: string;
  ratePerUsd: number;
}): number {
  if (STABLECOINS.includes(currencyIso.toUpperCase())) return amount;
  // Returns NaN for a missing or malformed rate, deliberately and visibly.
  // Callers must not treat NaN as "no limit" — checkKycLimit and recordUsage
  // both refuse it. See the note in checkKycLimit.
  return amount / ratePerUsd;
}

// ─── Convert USD limit to local currency for display ──────────────────────────

export function limitInLocalCurrency({
  limitUsd,
  ratePerUsd,
  currencyIso,
}: {
  limitUsd: number | null;
  ratePerUsd: number;
  currencyIso: string;
}): number | null {
  if (limitUsd === null) return null;
  if (STABLECOINS.includes(currencyIso.toUpperCase())) return limitUsd;
  return Math.round(limitUsd * ratePerUsd);
}

// ─── Helper ───────────────────────────────────────────────────────────────────

function getCurrentPeriod(): { periodStart: Date; periodEnd: Date } {
  const now = new Date();
  const periodStart = new Date(now.getFullYear(), now.getMonth(), 1);
  const periodEnd = new Date(now.getFullYear(), now.getMonth() + 1, 0, 23, 59, 59, 999);
  return { periodStart, periodEnd };
}

// ─── Fire-and-forget KYC usage recorder ──────────────────────────────────────
// Non-blocking — safe to call inside any completion handler without await.
// Converts local currency to USD and records against the user's monthly usage.
// Never throws — logs errors silently so trade completion is never affected.

export function trackKycUsage({
  userId,
  amount,
  currencyIso,
  ratePerUsd,
  context,
}: {
  userId: string;
  amount: number;
  currencyIso: string;
  ratePerUsd: number;
  context?: string;
}): void {
  const tradeAmountUsd = toUsd({ amount, currencyIso, ratePerUsd });

  recordUsage({ userId, amountUsd: tradeAmountUsd }).catch((err) =>
    console.error(
      `[trackKycUsage] failed to record usage${context ? ` — ${context}` : ''}`,
      { userId, tradeAmountUsd, error: err?.message }
    )
  );
}

// ─── Copy, derived from the table ─────────────────────────────────────────────

const usd = (n: number) => `$${n.toLocaleString('en-US')}`;

/** "$5,000/month", "$200/trade", "unlimited" — one phrasing, used everywhere. */
export function limitPhrase(tier: KycTier | number | string): string {
  const limits = KYC_TIERS[resolveTier(tier)];
  if (limits.monthlyUsd !== null) return `${usd(limits.monthlyUsd)}/month`;
  if (limits.perTradeUsd !== null) return `${usd(limits.perTradeUsd)}/trade`;
  return 'unlimited';
}

/**
 * The body of the upgrade notification.
 *
 * Replaces the hardcoded "$50,000/month" sentence in the Didit webhook, so a
 * change to the table above reaches the message a user actually reads.
 */
export function upgradeMessage(tier: KycTier): string {
  const limits = KYC_TIERS[tier];
  const next = KYC_TIERS[(tier + 1) as KycTier] as (typeof KYC_TIERS)[KycTier] | undefined;

  const earned =
    limits.monthlyUsd !== null
      ? `you can now move up to ${usd(limits.monthlyUsd)} a month`
      : 'your transaction limit has been removed';

  if (!next) return `You're ${limits.name} verified — ${earned}.`;

  const onward =
    next.grantedBy === 'manual'
      ? ' Need more than that? Request an enhanced review and we will take a look.'
      : ` ${next.requirement} to reach ${limitPhrase((tier + 1) as KycTier)}.`;

  return `You're ${limits.name} verified — ${earned}.${onward}`;
}