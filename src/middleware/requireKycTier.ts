import { Request, Response, NextFunction } from 'express';
import config from '../config/env.config';
 
export const requireKycTier = (minTier = 2) =>
  async (req: Request | any, res: Response, next: NextFunction) => {
    try {
      const userId = req.user?.id;
      const user = req.user;

      if (!userId) {
        return res.status(401).json({ success: false, msg: 'Not signed in.' });
      }
 
    //   const user = await prisma.user.findUnique({
    //     where: { id: userId },
    //     select: { kycTier: true },
    //   });
 
      /**
       * The treasury is not a KYC subject.
       *
       * Admin_Id is Vyre itself — a registered entity, not a customer with
       * an identity to verify — and its wallets are what deposits are swept
       * into, what withdrawals are sent from, and what funds Tron gas. The
       * whole system depends on them existing.
       *
       * Gating them behind a tier means one change to that row locks Vyre
       * out of its own treasury, and the failure reads as "verify your
       * identity" to an operator who has nothing to verify. It already
       * happened once, on the first wallet created after the purge.
       *
       * Narrow on purpose: this exempts the ADMIN from a TIER CHECK. It is
       * not an admin bypass — the PIN, the rate limits and the KYC VOLUME
       * cap all still apply, except where each of those exempts the
       * treasury for its own stated reason.
       */
      if (config.Admin_Id && userId === config.Admin_Id) {
        return next();
      }

      if ((user?.kycTier ?? 0) < minTier) {
        return res.status(403).json({
          success: false,
          msg: 'Verify your identity before creating a wallet.',
          requiresKyc: true,
        });
      }
 
      next();
    } catch (error) {
      // Fail closed. If the check itself breaks, nobody gets through.
      return res.status(500).json({ success: false, msg: 'Could not verify your account status.' });
    }
  };