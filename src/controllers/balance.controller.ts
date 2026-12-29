import { Request, Response } from 'express';
import balanceService, { BalanceBasis } from '../services/balance.service';
import logger from '../config/logger';

/**
 * ── Balance endpoints ────────────────────────────────────────────────────
 *
 * Thin on purpose. Every number comes from balance.service, which is the one
 * place that decides what a balance is. A controller that did any arithmetic
 * of its own would be the fourth implementation of a total, which is how the
 * first three came to disagree.
 */

const BASES: BalanceBasis[] = ['held', 'available', 'locked'];

/**
 * A display currency is a currency code, not free text. It reaches a rate
 * lookup and a URL, so it is checked here rather than trusted.
 */
function readCurrency(raw: unknown, fallback = 'NGN'): string {
    if (typeof raw !== 'string') return fallback;
    const iso = raw.trim().toUpperCase();
    return /^[A-Z]{3,10}$/.test(iso) ? iso : fallback;
}

class BalanceController {
    /**
     * GET /user/balance?currency=NGN
     *
     * The whole picture: held, available and locked, per currency and in
     * total. One request serves both views, so a screen toggling between
     * "everything held" and "available to spend" never refetches and the two
     * can never be computed from different data.
     */
    async getBalance(req: Request & Record<string, any>, res: Response) {
        const { user } = req;
        try {
            const snapshot = await balanceService.snapshot(
                user.id,
                readCurrency(req.query.currency),
            );

            return res.status(200).json({
                success: true,
                msg: 'Balance fetched successfully',
                data: snapshot,
            });
        } catch (error: any) {
            logger.error('getBalance failed', { userId: user?.id, error: error?.message });
            return res.status(500).json({ success: false, msg: 'Could not read balance' });
        }
    }

    /**
     * GET /user/balance/total?basis=held&currency=NGN
     *
     * The headline alone, for a screen that shows one number. `basis`
     * defaults to `held` — everything the customer owns — so a withdrawal in
     * flight does not make their balance appear to fall.
     *
     * `complete` and `unpriced` ride along deliberately. A total that is
     * missing a currency because its rate could not be fetched must be able
     * to say so; the code this replaces dropped it in silence, and a rate
     * outage looked exactly like a smaller balance.
     */
    async getTotal(req: Request & Record<string, any>, res: Response) {
        const { user } = req;
        try {
            const raw = String(req.query.basis ?? 'held') as BalanceBasis;
            const basis: BalanceBasis = BASES.includes(raw) ? raw : 'held';

            const total = await balanceService.total(
                user.id,
                basis,
                readCurrency(req.query.currency),
            );

            return res.status(200).json({
                success: true,
                msg: 'Total fetched successfully',
                data: { ...total, basis },
            });
        } catch (error: any) {
            logger.error('getTotal failed', { userId: user?.id, error: error?.message });
            return res.status(500).json({ success: false, msg: 'Could not read balance' });
        }
    }
}

export default new BalanceController();
