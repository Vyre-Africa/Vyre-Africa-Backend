// src/payouts/providers/yellowcard/adapter.ts
//
// Yellow Card against the PayoutProvider port.
//
// ── Status of this file ──────────────────────────────────────────────
//
// NOTHING HERE HAS SENT MONEY. The client, the mapper and this adapter are
// built from Yellow Card's OpenAPI documents. The signature and the
// reference endpoints are measured — a probe returned 200 on /account,
// /channels and /rates on 2026-12-30 — but /send has never been called.
//
// `proven` below is therefore EMPTY, and that is not an oversight. A
// corridor is proven when money has moved through it and been seen to
// arrive, not when the code to attempt it exists.

import type {
    PayoutProvider, PayoutCapabilities, DestinationKind, ResolvedAccount,
} from '../../core/port';
import type { PayoutRequest, PayoutResult } from '../../core/types';
import { PayoutError } from '../../core/errors';
import clog from '../../core/log';
import {
    call, getChannels, getNetworks, getAccounts, isApiUsable, isConfigured,
    findNetworkIn, limitProblem,
    type YcNetwork,
} from './client';
import {
    toSendBody, toPayoutStatus, feeFrom, countryFor,
} from './mapper';
import { buildSender } from './sender';
import {
    configuredMode, decideSettlement, balancesByCurrency, candidatesFromQuote,
    SettlementUndecidable, type SettlementDecision,
} from './settlement';

/* ═══════════════════════════════════════════════════════════════════════
   Capabilities
   ═══════════════════════════════════════════════════════════════════════ */

/**
 * What this adapter CLAIMS it can carry.
 *
 * These are the corridors the code knows how to build a request for. They
 * are not a promise that Yellow Card will accept one today — channels go
 * down, and `/channels` is the live word on that. Routing checks this list
 * and the config; the channel check happens per payout, inside send().
 *
 * Measured in sandbox on 2026-12-30. NGN showed only a p2p pay-out rail
 * and GHS showed none at all, which is recorded as an observation and NOT
 * as a claim about production: a sandbox channel list is not an
 * entitlement list, and both are expected to work live.
 */
const BANK = [
    'NGN', 'KES', 'ZAR', 'GHS', 'UGX', 'TZS', 'ZMW', 'RWF', 'MWK', 'BWP',
    'XOF', 'XAF', 'CDF',
];

const MOBILE_MONEY = [
    'KES', 'GHS', 'UGX', 'TZS', 'ZMW', 'RWF', 'MWK', 'BWP', 'XOF', 'XAF',
];

const capabilities: PayoutCapabilities = {
    supports: {
        bank: BANK,
        mobileMoney: MOBILE_MONEY,
        crypto: [],
    } as Record<DestinationKind, string[]>,

    /**
     * Empty, deliberately. A corridor joins this list when a payout has
     * gone through it and been seen to arrive — not when the code to
     * attempt it compiles.
     */
    proven: [],

    /** POST /business/details/bank. Documented as Nigeria-only for now. */
    canResolveAccount: true,

    /** GET /business/networks. */
    hasBankDirectory: true,

    /**
     * They do offer POST /business/convert/fiat, but it is a two-legged
     * fiat settlement with its own accept/deny lifecycle, not the simple
     * quote-and-execute the port's conversion methods describe. Claiming
     * it here would route conversions into something shaped differently.
     */
    canConvert: false,

    /**
     * Yellow Card do send webhooks, but no signing scheme for them appears
     * in the documents supplied. Claiming verification we cannot perform
     * would be worse than claiming none: a caller that trusts this flag
     * would accept an unsigned callback as verified.
     */
    verifiesWebhooks: false,
};

/* ═══════════════════════════════════════════════════════════════════════
   Networks
   ═══════════════════════════════════════════════════════════════════════ */

/**
 * Network lists change rarely and are asked for on every payout, so they
 * are cached per country for a few minutes. Short, because an operator
 * going inactive matters and a day-old list would keep routing into it.
 */
const NETWORK_TTL_MS = 5 * 60 * 1000;
const networkCache = new Map<string, { at: number; networks: YcNetwork[] }>();

async function networksFor(country: string): Promise<YcNetwork[]> {
    const hit = networkCache.get(country);
    if (hit && Date.now() - hit.at < NETWORK_TTL_MS) return hit.networks;

    const networks = await getNetworks(country);
    networkCache.set(country, { at: Date.now(), networks });
    return networks;
}

/**
 * Find the network a destination names.
 *
 * Matches on `code` first, then on name, and only among ACTIVE networks —
 * an inactive operator is not a fallback, it is a rail that will refuse.
 */
async function findNetwork(
    country: string,
    hint: string | undefined,
    kind: DestinationKind,
): Promise<YcNetwork | null> {
    const networks = await networksFor(country);
    return findNetworkIn(networks, hint, kind === 'bank' ? 'bank' : 'momo');
}

/* ═══════════════════════════════════════════════════════════════════════
   Channels
   ═══════════════════════════════════════════════════════════════════════ */

/**
 * Is there a live pay-out rail for this corridor right now?
 *
 * Checked before submitting rather than letting the send fail, because the
 * refusal we can give here names the actual problem — "no active rail" —
 * while theirs would be a validation error about a channel.
 */
async function payoutChannelProblem(
    country: string, currency: string, kind: DestinationKind, amount: number,
): Promise<string | null> {
    const wantType = kind === 'bank' ? 'bank' : 'momo';
    const channels = await getChannels(country);

    const forCorridor = channels.filter(
        (c) =>
            c.currency?.toUpperCase() === currency.toUpperCase() &&
            c.rampType === 'withdraw' &&
            // Nigeria's live pay-out rail is `p2p`, not `bank`, so an exact
            // type match would report no channel where one exists. The
            // type is a hint; a usable withdraw rail in this currency is
            // what matters.
            (c.channelType === wantType || wantType === 'bank'),
    );

    if (!forCorridor.length) return 'no withdraw rail exists for this corridor';

    const usable = forCorridor.filter(isApiUsable);
    if (!usable.length) return 'every withdraw rail for this corridor is inactive right now';

    /**
     * Limits are checked here rather than left to the submit, because
     * their refusal is a validation error about a channel while this can
     * say "below the 150 minimum" — the number the customer needs.
     *
     * A payout passes if ANY usable rail accepts it: a corridor with a
     * low-limit momo rail and a high-limit bank rail should not refuse an
     * amount one of them would take.
     */
    const problems = usable.map((c) => limitProblem(c, amount));
    if (problems.every((p) => p !== null)) {
        return `amount is ${problems[0]} on every available rail`;
    }

    return null;
}

/* ═══════════════════════════════════════════════════════════════════════
   The provider
   ═══════════════════════════════════════════════════════════════════════ */

async function resolveSettlement(
    req: PayoutRequest, country: string, kind: DestinationKind,
): Promise<SettlementDecision> {
    const mode = configuredMode();

    if (mode !== 'auto') {
        return decideSettlement(mode, { candidates: [], balances: new Map() });
    }

    /**
     * The quote says which wallet would pay — local or USD — and that is
     * not guessable from the corridor. Asked with directSettlement false,
     * because the question is specifically "could float cover this".
     */
    const quote = await call<any>({
        method: 'POST',
        path: '/business/api/quote',
        body: {
            currency: req.money.currency.toUpperCase(),
            country,
            channelType: kind === 'bank' ? 'bank' : 'momo',
            transactionType: 'Sell',
            directSettlement: false,
            localAmount: Number(req.money.amount),
        },
    });

    const balances = balancesByCurrency(await getAccounts());

    return decideSettlement('auto', {
        candidates: candidatesFromQuote(quote, req.money.currency),
        balances,
    });
}

export const yellowcardProvider: PayoutProvider = {
    name: 'yellowcard',
    capabilities,

    async send(req: PayoutRequest): Promise<PayoutResult> {
        if (!isConfigured()) {
            throw new PayoutError('PROVIDER_CREDENTIALS', 'Yellow Card is not configured.', {
                detail: 'Set YELLOWCARD_PUBLIC_KEY and YELLOWCARD_SECRET_KEY.',
            });
        }

        const country = countryFor(req);
        const kind: DestinationKind = req.destination.kind === 'bank' ? 'bank' : 'mobileMoney';

        /**
         * Built before any network call. The sender comes from
         * configuration, so an unconfigured institution is knowable
         * immediately — and refusing after three round trips and a
         * ten-second quote wastes a customer's time on a problem that was
         * never going to resolve itself.
         */
        buildSender(req.customer, country);

        const channelProblem = await payoutChannelProblem(
            country, req.money.currency, kind, Number(req.money.amount),
        );
        if (channelProblem) {
            throw new PayoutError(
                'PROVIDER_UNAVAILABLE',
                `${req.money.currency} payouts to ${kind === 'bank' ? 'a bank' : 'mobile money'} ` +
                `in ${country} cannot be made right now.`,
                { detail: `Yellow Card: ${channelProblem}.` },
            );
        }

        // Mobile money cannot be submitted without the operator resolved.
        let destination;
        if (kind === 'mobileMoney') {
            const hint = (req.destination as any).operator;
            const net = await findNetwork(country, hint, kind);
            if (!net) {
                throw new PayoutError(
                    'INVALID_DESTINATION',
                    'That mobile money operator could not be matched.',
                    {
                        detail: hint
                            ? `No ACTIVE network in ${country} matched "${hint}".`
                            : `No operator was named, and ${country} has several.`,
                    },
                );
            }
            destination = { networkId: net.id, accountBank: net.code };
        } else {
            const net = await findNetwork(country, (req.destination as any).bank, kind);
            destination = net
                ? { networkId: net.id, accountBank: net.code }
                : { accountBank: (req.destination as any).bank };
        }

        let decision: SettlementDecision;
        try {
            decision = await resolveSettlement(req, country, kind);
        } catch (err) {
            if (err instanceof SettlementUndecidable) {
                /**
                 * Refusing here costs a payout. Guessing costs either an
                 * overdrawn float or a crypto send nobody intended, and
                 * only one of those is recoverable by retrying.
                 */
                throw new PayoutError(
                    'PROVIDER_UNAVAILABLE',
                    'Could not determine how to fund this payout.',
                    { detail: err.message },
                );
            }
            throw err;
        }

        clog.info('yellowcard settlement chosen', {
            reference: req.reference,
            choice: decision.choice,
            reason: decision.reason,
            ...(decision.checked ?? {}),
        });

        /**
         * ── Direct settlement is decided, but not deliverable ──────────
         *
         * A direct payout is a promise to send coin to an address Yellow
         * Card return, before an expiry they set. The leg that sends it
         * does not exist.
         *
         * Submitting anyway is the worst of the options: Yellow Card accept
         * the payment, wait for coin that never arrives, and expire it —
         * while our record says PROCESSING and the recipient is told their
         * money is on the way. A warning in a log file is not a mechanism;
         * nothing reads it in time. This used to warn, after the POST.
         *
         * So it refuses HERE, before the POST, while the payout is still
         * ours to fail cleanly. A payout that did not go out is
         * recoverable; one that went out and stranded is not.
         *
         * Everything that decided this stays as written — the toggle, the
         * float check, the fallback — because the decision logic is right
         * and only the leg is missing. When it lands, delete this guard.
         */
        if (decision.choice === 'direct') {
            const detail = decision.checked
                ? ` Float was short: ${JSON.stringify(decision.checked)}.`
                : '';
            throw new Error(
                'Yellow Card direct settlement is not available: the crypto settlement leg ' +
                'is not implemented, so this payout would be accepted and then expire ' +
                `unpaid.${detail} Fund the Yellow Card float for this corridor, or set ` +
                'YELLOWCARD_SETTLEMENT=float to fail fast instead of falling back.',
            );
        }

        /**
         * Always float, because the guard above is the only way past it.
         *
         * When the crypto leg is built this becomes conditional again, and
         * direct sends `coin` and `network` alongside (YELLOWCARD_SETTLEMENT_COIN,
         * _NETWORK; USDT on TRC20 by default). Yellow Card then answer with
         * settlementInfo: walletAddress, cryptoCurrency, cryptoNetwork,
         * cryptoAmount, expiresAt. Those five are what the leg must act on,
         * and the expiry is what makes it urgent rather than eventual.
         */
        const body = toSendBody(req, { directSettlement: false, destination });

        const sent = await call<any>({ method: 'POST', path: '/business/send', body });

        /**
         * forceAccept was sent as true. Seeing pending_approval back means
         * it did not take, and that payout WILL sit there — so it is said
         * loudly rather than returned as an ordinary PROCESSING.
         */
        if (String(sent?.status ?? '').toLowerCase() === 'pending_approval') {
            clog.warn('yellowcard payment is awaiting approval despite forceAccept', {
                reference: req.reference, id: sent?.id,
                detail: 'It will not progress until POST /business/send/{id}/accept is called.',
            });
        }

        return {
            reference: req.reference,
            status: toPayoutStatus(sent?.status),
            fee: feeFrom(sent),
            providerId: sent?.id ? String(sent.id) : null,
            /**
             * Their errorCode when there is one — EXPIRED, NAME_MISMATCH,
             * INSUFFICIENT_BALANCE and the rest are far more useful than
             * the status alone, which only says it failed.
             */
            message: sent?.errorCode ? String(sent.errorCode) : null,
        };
    },

    async status(reference: string): Promise<PayoutResult> {
        const found = await call<any>({
            method: 'GET',
            path: `/business/send/sequence-id/${encodeURIComponent(reference)}`,
        });

        return {
            reference,
            status: toPayoutStatus(found?.status),
            fee: feeFrom(found),
            providerId: found?.id ? String(found.id) : null,
            message: found?.errorCode ? String(found.errorCode) : null,
        };
    },

    /**
     * The PAYOUT float for one currency.
     *
     * `USD_FIAT` appeared beside a real `USD` in the sandbox account, and
     * balancesByCurrency drops it — reading the wrong one reports funds
     * that cannot pay anything, which is the mistake the port's comment
     * warns about on Kora's card float.
     *
     * Returns null when the currency has no wallet at all, rather than
     * "0": no wallet and an empty wallet are different facts.
     */
    async float(currency: string): Promise<string | null> {
        const balances = balancesByCurrency(await getAccounts());
        return balances.get(currency.trim().toUpperCase()) ?? null;
    },

    /**
     * Name enquiry.
     *
     * The port gives a bank and an account and no country, which Yellow
     * Card's /details/bank cannot be called without — it wants a
     * networkId, and networks are listed per country.
     *
     * Nigeria is assumed, and that is defensible rather than lazy: their
     * documents say this endpoint is "currently only required for
     * Nigeria". If another corridor gains name enquiry, this needs a
     * country and the port needs to carry one — and that will show up as
     * a bank that cannot be matched, not as a wrong name.
     */
    async resolveAccount(bank: string, account: string): Promise<ResolvedAccount> {
        const country = 'NG';
        const net = await findNetwork(country, bank, 'bank');

        if (!net) {
            throw new PayoutError('INVALID_DESTINATION', 'That bank could not be matched.', {
                detail: `No ACTIVE network in ${country} matched "${bank}". ` +
                    `Yellow Card documents name enquiry as Nigeria-only.`,
            });
        }

        const got = await call<any>({
            method: 'POST',
            path: '/business/details/bank',
            body: { accountNumber: account, networkId: net.id },
        });

        const name = String(got?.accountName ?? '').trim();
        if (!name) {
            /**
             * An empty name is not a resolved account. Returning one would
             * put a blank where a customer expects to recognise who they
             * are paying — the whole point of the call.
             */
            throw new PayoutError('INVALID_DESTINATION', 'That account could not be verified.', {
                detail: 'Yellow Card returned no accountName.',
            });
        }

        return {
            accountName: name,
            accountNumber: String(got?.accountNumber ?? account),
            bankName: String(got?.accountBank ?? net.name),
            bankCode: net.code ?? net.id,
        };
    },

    /**
     * The port passes a COUNTRY code here, not a currency — which suits
     * Yellow Card exactly, since /networks is listed per country and XOF
     * spanning five of them would otherwise have no answer.
     */
    async listBanks(countryCode: string) {
        const country = countryCode.trim().toUpperCase();
        if (!/^[A-Z]{2}$/.test(country)) return [];

        const networks = (await networksFor(country)).filter((n) => n.status === 'active');

        return networks
            // Banks only. A mobile money operator in a bank picker is a
            // payout addressed to the wrong kind of rail.
            .filter((n) => !n.channelType || n.channelType === 'bank')
            .map((n) => ({
                name: n.name,
                code: n.code ?? n.id,
                // Stringified: bankId arrives as a number for some
                // networks despite being documented as "011".
                altCode: n.bankId === undefined || n.bankId === null
                    ? null : String(n.bankId),
            }));
    },
};

export default yellowcardProvider;
