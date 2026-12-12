import { NextFunction, Request, Response } from 'express';
import { validationResult } from 'express-validator';
// import { defineAbilitiesFor } from '../globals';
// import { ForbiddenError } from '@casl/ability';

export class Middleware {
    handleValidationError(req: Request, res: Response, next: NextFunction) {
        const errors = validationResult(req);
        if (!errors.isEmpty()) {
            /**
             * The HOUSE SHAPE, which this used to skip.
             *
             * It answered `res.json(errors.array())` — a bare array. Every
             * controller in this codebase answers `{ success, msg }`, and the
             * mobile app's error reader is:
             *
             *     const data = e?.response?.data;
             *     if (data?.msg) return String(data.msg);
             *
             * So a validation failure had no `msg`, fell through that check,
             * and the user was shown the app's generic fallback — while the
             * server knew exactly which field was wrong and had said so in a
             * shape nothing reads. Every one of the twelve validators in
             * src/validators was losing its message on the way out.
             *
             * `errors` is kept alongside `msg` so anything already reading
             * the array keeps working.
             */
            const list = errors.array();
            const first = list[0] as { msg?: string; path?: string; param?: string } | undefined;
            const field = first?.path ?? first?.param;
            const detail = first?.msg ?? 'That request could not be read';

            return res.status(400).json({
                success: false,
                msg: field ? `${field}: ${detail}` : detail,
                errors: list,
            });
        }
        next();
    }

    // checkAbilities(action: string, subject: string) {
    //     return (
    //         req: Request & Record<string, any>,
    //         res: Response,
    //         next: NextFunction,
    //     ) => {
    //         const ability = defineAbilitiesFor(req.user);

    //         try {
    //             ForbiddenError.from(ability).throwUnlessCan(action, subject);
    //             next();
    //         } catch (error) {
    //             res.status(403).json({
    //                 message: `User not authorised to ${action} ${subject}`,
    //                 success: false,
    //             });
    //         }
    //     };
    // }
}

export default new Middleware();
