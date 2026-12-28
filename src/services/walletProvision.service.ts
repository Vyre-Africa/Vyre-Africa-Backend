/**
 * Wallet creation, as a job.
 *
 * ── why this is not a request ────────────────────────────────────────
 *
 * Creating one wallet creates its whole namespace — a dozen currencies for
 * EVM — and each one costs three serial Tatum round trips: derive the
 * address from the xpub, connect it to the virtual account, subscribe it for
 * deposits. A user's FIRST wallet also provisions a Smart Wallet before any
 * of that, measured at ~31 seconds.
 *
 * So the request was 45-60 seconds against a client that timed out at 60.
 * The same tap succeeded or failed on network weather, and a failure was a
 * CLIENT abort over work the server had already started and would finish —
 * an error shown over wallets that existed, and a retry landing on a user
 * who was now half provisioned.
 *
 * Nothing here is faster. It is just honest about taking time: the request
 * returns a job, the work happens in the worker, and the user is told when
 * it is done rather than made to hold the line.
 *
 * ── partial success is the expected outcome ─────────────────────────
 *
 * Twelve wallets, three network calls each, is thirty-six chances to fail.
 * One failing is normal. This finishes PARTIAL with a count and a list of
 * what did not work; it does NOT roll back, because rolling back would
 * delete the eleven wallets that are fine in order to make the record tidy.
 */

import prisma from '../config/prisma.client';
import logger from '../config/logger';
import config from '../config/env.config';
import walletService from './wallet.service';
import liveActivityService from './liveActivity.service';
import notificationService from './notification.service';
import {
    currenciesToCreateFor, isServed,
} from '../smartwallet/compat/currencies';
import { smartWalletsEnabled } from '../smartwallet';

export type ProvisionJobData = {
    jobRecordId: string;
    userId: string;
    requestedCurrencyId: string;
};

const SUBJECT_TYPE = 'WALLET_PROVISION';

/**
 * `chain` is carried because the screen that reads this is organised by
 * NETWORK, not by currency. "USDC failed" names nothing a user can act on
 * when USDC exists on five chains; "Polygon didn't attach" names exactly
 * one thing and exactly one retry.
 */
type Failure = { currencyId: string; iso: string; chain: string | null; reason: string };

/**
 * Create the wallets for a request.
 *
 * Idempotent on purpose, because BullMQ retries. Every wallet goes through
 * walletService.createOneWallet, which carries its own exists-check, and
 * Smart Wallet provisioning sits behind a per-user lock — so a retry resumes
 * rather than duplicating. The notification is guarded separately: the work
 * being safe to repeat does not make the push safe to repeat.
 */
export async function runWalletProvision(data: ProvisionJobData): Promise<void> {
    const { jobRecordId, userId, requestedCurrencyId } = data;

    const record = await prisma.walletProvisionJob.findUnique({
        where: { id: jobRecordId },
    });
    if (!record) {
        // Nothing to report against. Failing loudly beats creating wallets
        // nobody can see the outcome of.
        throw new Error(`WalletProvisionJob ${jobRecordId} not found`);
    }
    if (record.finishedAt) {
        logger.info('[provision] already finished, skipping', { jobRecordId, userId });
        return;
    }

    const requested = await prisma.currency.findUnique({
        where: { id: requestedCurrencyId },
        select: { id: true, ISO: true, chain: true, isStablecoin: true },
    });
    if (!requested) {
        await fail(jobRecordId, userId, [{
            currencyId: requestedCurrencyId, iso: '?', chain: null,
            reason: 'Currency not found',
        }]);
        return;
    }

    /**
     * The whole namespace, or just this one.
     *
     * A Smart Wallet address serves a namespace, so a currency created alone
     * leaves the user an address that already works for assets they have no
     * wallet row for — a USDT deposit to an address held only for USDC
     * arrives, matches no subscription, and is credited to nobody.
     *
     * With Smart Wallets off, addresses are per currency and there is no such
     * gap, so there is nothing to expand.
     */
    let plan: Array<{ id: string; ISO: string; chain: string | null; isStablecoin: boolean }>;
    if (smartWalletsEnabled() && requested.chain && isServed(requested.chain)) {
        const group = currenciesToCreateFor(requested.chain);
        const isos = group.map((g) => g.chainKey);
        const rows = await prisma.currency.findMany({
            where: { chain: { in: [...new Set(group.map((g) => g.chain as string))] } },
            select: { id: true, ISO: true, chain: true, isStablecoin: true },
        });
        void isos;
        // The requested one first, so a user watching the list sees what they
        // asked for appear before anything else.
        plan = [requested, ...rows.filter((r: { id: string }) => r.id !== requested.id)];
    } else {
        plan = [requested];
    }

    await prisma.walletProvisionJob.update({
        where: { id: jobRecordId },
        data: { status: 'RUNNING', startedAt: new Date(), planned: plan.length },
    });

    await startActivity(userId, jobRecordId, plan.length);

    let created = 0;
    let skipped = 0;
    const failures: Failure[] = [];

    for (const currency of plan) {
        try {
            const before = await prisma.wallet.findFirst({
                where: { userId, currencyId: currency.id },
                select: { id: true },
            });
            if (before) {
                skipped += 1;
            } else {
                await walletService.createOneWallet(currency, userId);
                created += 1;
            }
        } catch (err) {
            /**
             * One failure does not stop the rest.
             *
             * These are independent currencies on independent API calls; a
             * Tatum hiccup on USDC_ARBITRUM says nothing about USDT_BASE. The
             * reason is recorded so the next step is a decision rather than
             * an investigation.
             */
            const reason = (err as Error)?.message ?? 'unknown';
            failures.push({
                currencyId: currency.id, iso: currency.ISO, chain: currency.chain, reason,
            });
            logger.warn('[provision] a wallet failed', {
                userId, jobRecordId, currencyId: currency.id,
                iso: currency.ISO, chain: currency.chain, reason,
            });
        }

        await prisma.walletProvisionJob.update({
            where: { id: jobRecordId },
            data: { created, skipped, failed: failures.length, failures: failures as never },
        });
        await advanceActivity(userId, created + skipped + failures.length, plan.length);
    }

    const status = failures.length === 0
        ? 'COMPLETED'
        : (created + skipped > 0 ? 'PARTIAL' : 'FAILED');

    await prisma.walletProvisionJob.update({
        where: { id: jobRecordId },
        data: { status, finishedAt: new Date(), created, skipped, failed: failures.length,
                failures: failures as never },
    });

    await finishActivity(userId, status, created + skipped, plan.length);
    await notifyOnce(jobRecordId, userId, status, created + skipped, plan.length, failures);
}

async function fail(jobRecordId: string, userId: string, failures: Failure[]) {
    await prisma.walletProvisionJob.update({
        where: { id: jobRecordId },
        data: {
            status: 'FAILED', finishedAt: new Date(),
            failed: failures.length, failures: failures as never,
        },
    });
    await notifyOnce(jobRecordId, userId, 'FAILED', 0, 0, failures);
}

/**
 * The terminal notification, exactly once.
 *
 * BullMQ retries, and the work above is deliberately safe to repeat — but a
 * push is not. `notifiedAt` is set in the same update that is conditioned on
 * it being null, so two workers racing produce one notification.
 */
async function notifyOnce(
    jobRecordId: string,
    userId: string,
    status: string,
    done: number,
    planned: number,
    failures: Failure[],
) {
    const claimed = await prisma.walletProvisionJob.updateMany({
        where: { id: jobRecordId, notifiedAt: null },
        data: { notifiedAt: new Date() },
    });
    if (claimed.count === 0) return;

    const title = status === 'COMPLETED'
        ? 'Your wallets are ready'
        : status === 'PARTIAL'
            ? 'Most of your wallets are ready'
            : 'We could not set up your wallets';

    const content = status === 'COMPLETED'
        ? 'You can now receive deposits.'
        : status === 'PARTIAL'
            // Says WHICH are missing, because "some failed" leaves the user
            // unable to tell whether the one they wanted is among them.
            ? `${done} of ${planned} are ready. Still setting up: ` +
              `${failures.map((f) => f.iso).join(', ')}.`
            : 'Please try again, or contact support if this keeps happening.';

    try {
        await notificationService.UserNotify({ userId, title, content });
    } catch (err) {
        // The work is done and recorded; a failed push must not undo it or
        // mark the job failed. The record is the source of truth.
        logger.error('[provision] notification failed', {
            userId, jobRecordId, error: (err as Error)?.message,
        });
    }
}

/* ── Live Activity ───────────────────────────────────────────────────
 *
 * Every call is wrapped. A lock-screen card is a convenience, and a failure
 * to draw one must never fail the wallet creation it is describing — which
 * is the opposite of how the notification above is treated, because that one
 * is the user's only signal when the app is closed.
 */

async function startActivity(userId: string, jobRecordId: string, planned: number) {
    try {
        await liveActivityService.start({
            userId, subjectType: SUBJECT_TYPE, subjectId: jobRecordId,
            props: {
                title: 'Setting up your wallets',
                subtitle: `0 of ${planned}`,
                state: 'IN_PROGRESS',
            } as never,
        } as never);
    } catch (err) {
        logger.warn('[provision] could not start the live activity', {
            userId, error: (err as Error)?.message,
        });
    }
}

async function advanceActivity(userId: string, done: number, planned: number) {
    try {
        await liveActivityService.advance({
            userId, subjectType: SUBJECT_TYPE, subjectId: userId,
            patch: { subtitle: `${done} of ${planned}` } as never,
        } as never);
    } catch {
        // Progress is cosmetic. Silent on purpose: one warning per wallet
        // would bury the warnings that matter.
    }
}

async function finishActivity(userId: string, status: string, done: number, planned: number) {
    try {
        await liveActivityService.finish({
            userId, subjectType: SUBJECT_TYPE, subjectId: userId,
            props: {
                title: status === 'FAILED' ? 'Wallet setup failed' : 'Wallets ready',
                subtitle: status === 'COMPLETED' ? 'All set' : `${done} of ${planned}`,
                state: status === 'FAILED' ? 'FAILED' : 'COMPLETED',
            } as never,
        } as never);
    } catch (err) {
        logger.warn('[provision] could not end the live activity', {
            userId, error: (err as Error)?.message,
        });
    }
}

/** Unused import guard — config is read by callers of this module. */
void config;
