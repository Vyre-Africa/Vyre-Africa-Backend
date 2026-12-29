import Decimal from 'decimal.js';
import prisma from '../config/prisma.client';
import logger from '../config/logger';
import walletService from './wallet.service';

/**
 * ── One place that says what a balance is ────────────────────────────────
 *
 * Written on 2026-12-29 after the home total, the wallets header and the
 * per-currency cards all disagreed. They disagreed because three different
 * pieces of code each computed a total, from different columns, in different
 * units, with independently lossy conversion. Nothing was going to reconcile
 * them, because they were not answering the same question.
 *
 * This file answers it once. Everything that shows a balance reads from
 * here, so a disagreement becomes impossible rather than unlikely.
 *
 * THREE NUMBERS, NAMED
 *
 *   held      — everything the customer owns. `accountBalance`.
 *   available — what they can spend right now. `availableBalance`.
 *   locked    — held minus available: funds frozen behind a pending action.
 *
 * `held` is what the app shows by default, by deliberate choice: a headline
 * balance that drops the moment a withdrawal is started and climbs back if
 * it fails is alarming in a way the number itself cannot explain. The
 * customer did not lose anything; a withdrawal is in flight. So the total
 * holds steady, and `locked` is there to be surfaced beside it.
 *
 * `available` is returned at the same time, from the same rows, so a screen
 * can toggle between the two without a second request and without the two
 * views ever being computed from different data.
 *
 * WHAT THIS DOES NOT DO
 *
 * It does not silently drop a currency it cannot price. The aggregates it
 * replaces did — `continue` on a failed rate lookup, with the comment "Skip
 * this wallet if rate fetch fails" — so a rate outage was indistinguishable
 * from a smaller balance. Here an unpriced currency keeps its native amount,
 * is marked `unpriced`, and sets `complete: false` on the snapshot. A total
 * that is missing something says so.
 */

export type BalanceBasis = 'held' | 'available' | 'locked';

export interface CurrencyBalance {
    iso: string;
    name: string;
    type: 'FIAT' | 'CRYPTO';
    imgUrl: string | null;
    /** Chains this currency sits on, for a currency held in several places. */
    chains: string[];
    /** Token units — 4.62 USDC. Never converted, always exact. */
    native: { held: string; available: string; locked: string };
    /**
     * The same amounts in the snapshot's display currency, or null when the
     * rate could not be fetched. Null is not zero and must not be shown as a
     * number.
     */
    converted: { held: string; available: string; locked: string } | null;
    /** Full precision, as used. Null when unpriced. */
    rate: string | null;
    unpriced: boolean;
    walletIds: string[];
}

export interface BalanceSnapshot {
    displayCurrency: string;
    /** Totals in the display currency, over priced currencies only. */
    totals: { held: string; available: string; locked: string };
    currencies: CurrencyBalance[];
    /** False when any currency could not be priced — the totals are partial. */
    complete: boolean;
    /** The ISOs missing from the totals, so a screen can name them. */
    unpriced: string[];
    asOf: string;
}

/** Two decimal places for money in a fiat display currency. */
function money(d: Decimal): string {
    return d.toFixed(2);
}

/**
 * Native amounts keep the precision the asset actually has. Rounding USDC to
 * two places here would hide a third of a cent per wallet and make the cards
 * fail to sum to the total they sit under.
 */
function native(d: Decimal): string {
    return d.toFixed(8).replace(/\.?0+$/, '') || '0';
}

class BalanceService {
    /**
     * Rates, for the life of ONE snapshot.
     *
     * Two wallets of the same currency on different chains must convert at
     * the same rate — otherwise the per-currency card and the total disagree
     * by a rounding artefact that looks exactly like a bug in the balance.
     * Caching per call also means one lookup per currency rather than one per
     * wallet.
     */
    private async ratesFor(
        isos: string[],
        displayCurrency: string,
    ): Promise<Map<string, Decimal | null>> {
        const out = new Map<string, Decimal | null>();

        await Promise.all(
            isos.map(async (iso) => {
                if (iso === displayCurrency) {
                    out.set(iso, new Decimal(1));
                    return;
                }
                try {
                    const data = await walletService.getRate(iso, displayCurrency);
                    /**
                     * `rawValue`, not `value`.
                     *
                     * getRate returns both: `value` already rounded to two
                     * decimals, and `rawValue` at full precision. The code
                     * this replaces read `value` and then rounded it AGAIN
                     * with toFixed(2). Twice-rounded is bad enough in naira —
                     * a rate of 1550.4567 became 1550.46 — but a rate below
                     * 0.005 became "0.00", and NGN→USD is 0.00065. Any caller
                     * that took the default display currency of USD had every
                     * fiat balance silently convert to nothing.
                     */
                    const raw = (data as any)?.rawValue ?? (data as any)?.value;
                    const rate = new Decimal(raw);
                    out.set(iso, rate.isFinite() && rate.gt(0) ? rate : null);
                } catch (error: any) {
                    logger.warn('balance: no rate for currency', {
                        iso, displayCurrency, error: error?.message,
                    });
                    out.set(iso, null);
                }
            }),
        );

        return out;
    }

    /**
     * Every balance a user has, in one shape.
     *
     * One query over ALL their wallets. The code this replaces ran two —
     * `{ isStablecoin: false, type: 'FIAT' }` and `{ type: 'CRYPTO' }` —
     * while the wallet LIST endpoint filtered on neither, so a currency that
     * matched no aggregate appeared in the list and in no total. A single
     * query cannot drift from itself.
     */
    async snapshot(userId: string, displayCurrency = 'NGN'): Promise<BalanceSnapshot> {
        const wallets = await prisma.wallet.findMany({
            where: { userId },
            select: {
                id: true,
                accountBalance: true,
                availableBalance: true,
                currency: {
                    select: { ISO: true, name: true, type: true, imgUrl: true, chain: true },
                },
            },
        });

        const groups = new Map<string, CurrencyBalance & { _held: Decimal; _avail: Decimal }>();

        for (const w of wallets) {
            const iso = w.currency?.ISO;
            if (!iso) continue;

            const held = new Decimal(w.accountBalance?.toString() ?? 0);
            /**
             * A null availableBalance means "all of it is spendable", not
             * "none of it is". Defaulting to zero would invent a lock that
             * does not exist and show the customer a frozen balance.
             */
            const avail = w.availableBalance === null || w.availableBalance === undefined
                ? held
                : new Decimal(w.availableBalance.toString());

            let g = groups.get(iso);
            if (!g) {
                g = {
                    iso,
                    name: w.currency?.name ?? iso,
                    type: (w.currency?.type as 'FIAT' | 'CRYPTO') ?? 'CRYPTO',
                    imgUrl: w.currency?.imgUrl ?? null,
                    chains: [],
                    native: { held: '0', available: '0', locked: '0' },
                    converted: null,
                    rate: null,
                    unpriced: false,
                    walletIds: [],
                    _held: new Decimal(0),
                    _avail: new Decimal(0),
                };
                groups.set(iso, g);
            }

            g._held = g._held.add(held);
            g._avail = g._avail.add(avail);
            g.walletIds.push(w.id);
            if (w.currency?.chain && !g.chains.includes(w.currency.chain)) {
                g.chains.push(w.currency.chain);
            }
        }

        const rates = await this.ratesFor([...groups.keys()], displayCurrency);

        let totalHeld = new Decimal(0);
        let totalAvail = new Decimal(0);
        const unpriced: string[] = [];
        const currencies: CurrencyBalance[] = [];

        for (const g of groups.values()) {
            /**
             * Locked is DERIVED, never stored. Two columns that are each
             * written separately will eventually disagree; a subtraction
             * cannot.
             *
             * Clamped at zero: a wallet whose available somehow exceeds its
             * account balance is a bug worth knowing about, but showing a
             * customer a negative locked amount helps nobody.
             */
            const lockedNative = Decimal.max(g._held.minus(g._avail), new Decimal(0));
            const rate = rates.get(g.iso) ?? null;

            const row: CurrencyBalance = {
                iso: g.iso,
                name: g.name,
                type: g.type,
                imgUrl: g.imgUrl,
                chains: g.chains,
                native: {
                    held: native(g._held),
                    available: native(g._avail),
                    locked: native(lockedNative),
                },
                converted: null,
                rate: rate ? rate.toString() : null,
                unpriced: !rate,
                walletIds: g.walletIds,
            };

            if (rate) {
                const held = g._held.mul(rate);
                const avail = g._avail.mul(rate);
                row.converted = {
                    held: money(held),
                    available: money(avail),
                    locked: money(Decimal.max(held.minus(avail), new Decimal(0))),
                };
                /**
                 * Totals accumulate at FULL precision and are rounded once, at
                 * the end. Rounding each currency and then adding them gives a
                 * total that differs from the cards by a few kobo — small,
                 * wrong, and exactly the kind of discrepancy that costs an
                 * afternoon to chase.
                 */
                totalHeld = totalHeld.add(held);
                totalAvail = totalAvail.add(avail);
            } else {
                unpriced.push(g.iso);
            }

            currencies.push(row);
        }

        // Largest holding first, and an unpriced currency is not "zero" — it
        // sorts by its native amount so it does not sink to the bottom.
        currencies.sort((a, b) => {
            const av = Number(a.converted?.held ?? a.native.held);
            const bv = Number(b.converted?.held ?? b.native.held);
            return bv - av;
        });

        if (unpriced.length) {
            logger.warn('balance: snapshot is incomplete', {
                userId, displayCurrency, unpriced,
            });
        }

        return {
            displayCurrency,
            totals: {
                held: money(totalHeld),
                available: money(totalAvail),
                locked: money(Decimal.max(totalHeld.minus(totalAvail), new Decimal(0))),
            },
            currencies,
            complete: unpriced.length === 0,
            unpriced,
            asOf: new Date().toISOString(),
        };
    }

    /**
     * One number, for a caller that wants only the headline.
     *
     * Reads the SAME snapshot rather than a shortcut query, because a faster
     * path that skipped the grouping is how the three totals diverged in the
     * first place.
     */
    async total(
        userId: string,
        basis: BalanceBasis = 'held',
        displayCurrency = 'NGN',
    ): Promise<{ amount: string; currency: string; complete: boolean; unpriced: string[] }> {
        const snap = await this.snapshot(userId, displayCurrency);
        return {
            amount: snap.totals[basis],
            currency: snap.displayCurrency,
            complete: snap.complete,
            unpriced: snap.unpriced,
        };
    }
}

export default new BalanceService();
