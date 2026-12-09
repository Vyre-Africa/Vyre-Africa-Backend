// src/cards/providers/payshiga/client.ts
//
// HTTP, auth, and the translation of Payshiga's failures into ours.
//
// Nothing above this file sees an axios error, a status code, or a Payshiga
// message. The adapter gets Result<T> and that is all.

import axios, { AxiosInstance } from 'axios';
import config from '../../../config/env.config';
import logger from '../../../config/logger';
import { cardError, err, ok, type CardError, type Result } from '../../core/errors';

/**
 * ── The auth header ───────────────────────────────────────────────────
 *
 * `api-key`, carrying the secret key bare — confirmed against a working
 * curl, not inferred.
 *
 * Worth recording how long that took to establish, because nothing in the
 * documentation says it. The prose claims the key goes in "an authorization
 * header", which sent two drafts of this file to `Authorization`; the 401
 * says "Invalid Api Key", which suggested `x-api-key`; the real answer is
 * neither. The failure mode is identical in all three cases — a 401 reading
 * "Request is missing secret key" — so it cannot be told apart from a bad
 * key, an unactivated key, or a sandbox key aimed at production.
 *
 * If this ever starts returning 401 in bulk, check this constant before
 * assuming the key was revoked.
 */
const AUTH_HEADER = 'api-key';

const payshigaApi: AxiosInstance = axios.create({
    baseURL: config.payshiga.PAYSHIGA_BASE_URL,
    headers: {
        [AUTH_HEADER]: config.payshiga.PAYSHIGA_SECRET_KEY,
        'Content-Type': 'application/json',
    },
    timeout: 20000,
});

/**
 * Payshiga's failures, in our vocabulary.
 *
 * The one that earns its own branch is 422. Payshiga uses it both for
 * ordinary validation AND for "the business wallet cannot cover the ₦50 KYC
 * fee" — and those need opposite handling. The first is the user's problem
 * and they can fix it; the second is ours, no amount of retrying by the
 * customer will help, and telling them their details were rejected is a lie
 * about a billing condition on our own account.
 *
 * Matched on the message rather than the status alone, loosely, because a
 * wording change on their side should not silently turn an ops alert back
 * into a user-facing error.
 */
function toCardError(context: string, error: any): CardError {
    const httpStatus: number | undefined = error?.response?.status;
    const providerMessage: string =
        error?.response?.data?.message ?? error?.message ?? 'Unknown error';

    // Logged WITHOUT the body. A card response carries PAN and CVV, and the
    // error path is precisely where nobody remembers to check.
    logger.error(`Payshiga [${context}] failed`, { httpStatus, providerMessage });

    const base = { providerMessage, httpStatus };

    if (!httpStatus) {
        // No response at all — timeout, DNS, connection refused.
        return cardError('PROVIDER_UNAVAILABLE', 'Cards are briefly unavailable. Try again in a moment.', base);
    }

    if (httpStatus === 401 || httpStatus === 403) {
        // Our credentials, never the user's doing.
        logger.error(
            'PAYSHIGA REJECTED OUR CREDENTIALS — check PAYSHIGA_SECRET_KEY, and that ' +
            `the header is still "${AUTH_HEADER}" (their docs say "authorization header", which it is not)`,
        );
        return cardError('UNAUTHENTICATED', 'Cards are briefly unavailable. Try again in a moment.', base);
    }

    if (httpStatus === 404) {
        return cardError('CARD_NOT_FOUND', 'We could not find that card.', base);
    }

    if (httpStatus === 429) {
        return cardError('RATE_LIMITED', 'Too many requests. Give it a moment.', base);
    }

    if (httpStatus === 422) {
        if (/wallet|insufficient|fund/i.test(providerMessage)) {
            logger.error('PAYSHIGA BUSINESS WALLET SHORT — card KYC and issuance will keep failing', {
                providerMessage,
            });
            return cardError('BUSINESS_WALLET_SHORT', 'Cards are briefly unavailable. Try again shortly.', base);
        }
        return cardError('INVALID_REQUEST', providerMessage, base);
    }

    if (httpStatus >= 500) {
        return cardError('PROVIDER_UNAVAILABLE', 'Cards are briefly unavailable. Try again in a moment.', base);
    }

    return cardError('UNKNOWN', 'Something went wrong with that card.', base);
}

/**
 * Every Payshiga response is wrapped as { success, statusCode, message, data }.
 * Callers want `data`; this is the one place that unwrapping happens.
 */
async function request<T>(
    context: string,
    fn: () => Promise<{ data: any }>,
): Promise<Result<T>> {
    try {
        const res = await fn();
        return ok((res.data?.data ?? res.data) as T);
    } catch (e: any) {
        return err<T>(toCardError(context, e));
    }
}

/* ═══════════════════════════════════════════════════════════════════════
   Raw calls — shapes are Payshiga's, and stay inside this folder
   ═══════════════════════════════════════════════════════════════════════ */

export interface PayshigaCustomerPayload {
    email: string;
    firstName: string;
    lastName: string;
    phoneNumber: string;
    city: string;
    state: string;
    country: string;
    zipCode: string;
    line1: string;
    dateOfBirth: string;
    line2?: string;
    house?: string;
    idType?: string;
    idNumber?: string;
    document?: string;
    document2?: string;
    profileImage?: string;
    reference?: string;
    bvn?: string;
}

export interface PayshigaCustomerResponse {
    id: string;
    status: string;
    reason: string | null;
}

export const createCustomer = (payload: PayshigaCustomerPayload) =>
    request<PayshigaCustomerResponse>('createCustomer', () =>
        payshigaApi.post('/customers/create', payload),
    );

export const generateCard = (payload: {
    customerId: string;
    brand: string;
    reference: string;
    amount: number;
    /** Required by the API though absent from its documentation. */
    label: string;
    /**
     * NGN or USD — Payshiga issues both. Also absent from the documented
     * body, so it is sent speculatively and the issued card's own currency
     * is trusted over it. See the adapter.
     */
    currency?: string;
    type: 'virtual';
}) => request<Record<string, any>>('generateCard', () => payshigaApi.post('/cards/generate', payload));

/**
 * Masked. `decrypt: false` is sent explicitly rather than relied on as the
 * default, so the difference between this and the next call is visible at
 * the call site instead of hiding in an absent parameter.
 */
export const getCard = (cardId: string) =>
    request<Record<string, any>>('getCard', () =>
        payshigaApi.get(`/cards/${cardId}`, { params: { decrypt: false } }),
    );

/**
 * Decrypted. PAN, CVV, expiry.
 *
 * The audit line below carries the card id and nothing else. It exists
 * because "who revealed which card, and when" is the one question you cannot
 * reconstruct afterwards — and it must never grow a second field.
 */
export const revealCard = (cardId: string) => {
    logger.info('Payshiga card reveal requested', { cardId });
    return request<Record<string, any>>('revealCard', () =>
        payshigaApi.get(`/cards/${cardId}`, { params: { decrypt: true } }),
    );
};

export const listCards = () =>
    request<any>('listCards', () => payshigaApi.get('/cards'));

export const labelCard = (cardId: string, label: string) =>
    request<void>('labelCard', () => payshigaApi.put(`/cards/${cardId}/label`, { label }));

export const lockCard = (cardId: string) =>
    request<void>('lockCard', () => payshigaApi.put(`/cards/${cardId}/lock`));

export const unlockCard = (cardId: string) =>
    request<void>('unlockCard', () => payshigaApi.put(`/cards/${cardId}/unlock`));

/**
 * The business-wide transaction ledger.
 *
 * Not per-card: `list`, `page`, `search` and `type` are the only filters,
 * and although every row carries `cardId` there is no way to ask for one
 * card's rows. So this is a reconciliation tool — never the source for a
 * user's card history, which would mean paging every transaction the
 * business has ever made and discarding almost all of it.
 */
export const listTransactions = (params: {
    list?: number;
    page?: number;
    search?: string;
    type?: 'CREDIT' | 'DEBIT';
}) => request<any>('listTransactions', () => payshigaApi.get('/transactions', { params }));

export const getTransactionByReference = (reference: string) =>
    request<Record<string, any>>('getTransactionByReference', () =>
        payshigaApi.get(`/transactions/${reference}`),
    );