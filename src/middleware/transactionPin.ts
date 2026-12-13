import { Request, Response, NextFunction } from 'express';
import pinService from '../services/pin.service';

export async function requireTransactionPin(
    req: Request & { user?: any }, 
    res: Response, 
    next: NextFunction
) {
    const { user } = req;
    const { pin:transactionPin } = req.body; // ✅ Different field name

    // // Skip OPTIONS requests
    // if (req.method === 'OPTIONS') {
    //     return next();
    // }

    try {
        // Check if user has transaction PIN
        const hasPin = await pinService.hasTransactionPin(user.id);
        
        if (!hasPin) {
            return res.status(400).json({
                success: false,
                msg: 'Please create a transaction PIN first',
                requiresTransactionPin: true
            });
        }

        // Check if PIN provided
        if (!transactionPin) {
            return res.status(400).json({
                success: false,
                msg: 'Transaction PIN is required for transfers',
                requiresTransactionPin: true
            });
        }

        // Verify PIN
        await pinService.verifyTransactionPin(user.id, transactionPin, {
            ipAddress: req.ip,
            userAgent: req.get('user-agent')
        });

        /**
         * ── CONSUME the PIN. Do not pass it on. ──────────────────────
         *
         * The PIN is a credential for THIS middleware, not part of any
         * request payload. Once verified it has done its job, and leaving it
         * on req.body broke every route that pairs this middleware with a
         * schema:
         *
         *   POST /payouts/confirm        ConfirmRequest
         *   POST /cards                  IssueCardRequest
         *   POST /cards/:id/fund         FundCardRequest
         *   POST /cards/:id/withdraw     WithdrawCardRequest
         *   POST /cards/:id/terminate    TerminateCardRequest
         *   POST /cards/:id/reveal       RevealCardRequest
         *
         * Those are z.strictObject, so an unlisted key is a 400. The client
         * appends `pin` to the body (useVyreApi does it for any route marked
         * pin:true), the PIN verified successfully, and then validateBody
         * refused the request with "Unrecognized key: pin" — a 400 that reads
         * like a client bug and is not one. RevealCardRequest is
         * strictObject({}), so it rejected every key there was.
         *
         * Adding `pin` to each schema was the other option and is worse: the
         * payout and cards contracts are shared byte-for-byte with the mobile
         * app, and a credential does not belong in a business-payload
         * contract.
         *
         * It also keeps the PIN out of everything downstream — no controller,
         * logger or error handler can include it in a dump, because by then
         * it is gone.
         */
        if (req.body && typeof req.body === 'object') {
            delete (req.body as Record<string, unknown>).pin;
        }

        // PIN verified, continue
        next();

    } catch (error: any) {
        return res.status(400).json({
            success: false,
            msg: error.message,
            requiresTransactionPin: true
        });
    }
}