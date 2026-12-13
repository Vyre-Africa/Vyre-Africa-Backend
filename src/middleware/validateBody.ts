// src/middleware/validateBody.ts
//
// Zod request validation, in the shape the rest of this codebase speaks.
//
// ── Why not handleValidationError ────────────────────────────────────
//
// Middleware.handleValidationError answers `res.status(400).json(errors.array())`
// — a bare array. Every controller in this codebase answers
// `{ success: false, msg }`, and the mobile app's own error reader is:
//
//     const data = e?.response?.data;
//     if (data?.msg) return String(data.msg);
//
// So a validation failure today has no `msg`, falls through that check, and
// the user is shown the app's generic fallback instead of the actual reason.
// The server knew exactly which field was wrong and said so in a shape
// nothing reads. This returns the house shape so the reason survives the trip.
//
// ── It REPLACES req.body with the parsed value ───────────────────────
//
// Deliberate, and the reason the controller gets shorter. The contract's
// schemas normalise as they validate — the currency is upper-cased, the
// narration is trimmed and stripped of control characters — so the handler
// downstream reads clean data instead of re-doing it and sometimes forgetting.

import type { NextFunction, Request, Response } from 'express';
import type { z } from 'zod';
import logger from '../config/logger';
import { firstProblem } from '../payouts/contract/payout.contract';

export function validateBody(schema: z.ZodType) {
    return (req: Request, res: Response, next: NextFunction) => {
        const result = schema.safeParse(req.body);

        if (!result.success) {
            /**
             * One sentence to the caller, the whole list to the log.
             *
             * The caller gets the first problem because a user fixes one
             * field at a time and a wall of issues reads as a crash. The log
             * gets every issue because that is where a mismatched client is
             * diagnosed.
             *
             * The BODY IS NOT LOGGED. A payout body carries a recipient's
             * account number, and a rejected request is still a real
             * person's details — the issue paths say which field was wrong
             * without saying what was in it.
             */
            const issues = result.error.issues
                .map((i) => `${i.path.join('.') || '(root)'}:${i.code}:${i.message}`)
                .join(' | ');

            // In the message string on purpose: config/logger renders
            // `message` and `stack` only, so an object passed as a second
            // argument is dropped. This logged the sentence and lost every
            // issue — which is the whole diagnostic value of the line.
            logger.warn(`Request body rejected by schema ${req.originalUrl} :: ${issues}`);

            return res.status(400).json({ success: false, msg: firstProblem(result.error) });
        }

        req.body = result.data;
        return next();
    };
}
