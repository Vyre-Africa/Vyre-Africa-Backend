/**
 * ═══════════════════════════════════════════════════════════════════════
 *  The one function that moves money
 * ═══════════════════════════════════════════════════════════════════════
 *
 * Order matters and is the whole design:
 *
 *   claim the reference → load the share → send → settle
 *
 * The claim comes first so a crash between send and settle leaves the
 * reference claimed rather than free. A free reference after a successful
 * send is how the same money goes out twice.
 */

import { chainEntry, curveFor, guessChainFamily, looksLikeAddressFor, rpcUrl, type ChainKey } from '../config/chains';
import { classify, mayHaveExecuted, SmartWalletError, wrap } from '../core/errors';
import type { SendRequest, SendResult } from '../core/types';
import type { ClientStore } from '../store/clients';
import type { ShareStore } from '../store/shares';
import type { Idempotency } from './idempotency';

/** The send slice of the SDK, injected so this file is offline-testable. */
export interface SendApi {
    sendAssets(clientApiKey: string, body: {
        share: string; chain: string; to: string; token: string;
        amount: string; rpcUrl: string; sponsorGas?: boolean;
    }): Promise<{
        transactionHash: string;
        // Tron sends no metadata at all (measured on a SUCCESSFUL mainnet
        // transfer, 2026-12-23). The SDK's type says non-optional; it lies.
        metadata?: { amount?: string; rawAmount?: string; tokenAddress?: string; tokenDecimals?: number };
    }>;
}

export interface Sender {
    sendAsset(req: SendRequest): Promise<SendResult>;
}

export function sender(deps: {
    api: SendApi;
    clients: ClientStore;
    shares: ShareStore;
    ids: Idempotency;
    apiKey: () => string;
    network?: 'mainnet' | 'testnet';
    /**
     * Refuse to sign for a wallet with no backup. On by default: a wallet
     * holding funds that cannot be recovered is worse than a failed send.
     */
    requireBackup?: boolean;
}): Sender {
    const { api, clients, shares, ids } = deps;
    const network = deps.network ?? 'mainnet';
    const requireBackup = deps.requireBackup ?? true;

    return {
        async sendAsset(req) {
            const { userId, chain, to, token, amount, reference } = req;

            // ── validate before claiming ─────────────────────────────
            // A reference claimed and then released on a validation error
            // is churn; worse, a release is a habit that must not form —
            // see the warning in idempotency.ts.
            if (!userId || !to || !token || !amount) {
                throw new SmartWalletError('INVALID_REQUEST',
                    'userId, to, token and amount are all required.', { chain });
            }
            if (!/^\d+(\.\d+)?$/.test(amount) || Number(amount) <= 0) {
                throw new SmartWalletError('INVALID_REQUEST',
                    'Amount must be a positive decimal string in human-readable units.',
                    { chain, amountShape: amount.length });
            }

            // Throws CHAIN_UNSUPPORTED for XRP or a typo, before anything else.
            const entry = chainEntry(chain, network);

            // Shape-checked before the reference is claimed, so a
            // wrong-chain address costs nothing. The common version of this
            // is an EVM address pasted into a Tron send: a user holds three
            // addresses and the formats are not interchangeable.
            if (!looksLikeAddressFor(chain, to)) {
                const family = guessChainFamily(to);
                throw new SmartWalletError('INVALID_REQUEST',
                    family
                        ? `That address looks like a ${family} address, not a ${entry.namespace} one. ` +
                          `Sending ${entry.key} to it would lose the funds.`
                        : `That is not a valid ${entry.key} address.`,
                    { chain, namespace: entry.namespace, looksLike: family ?? 'nothing recognised' });
            }
            const curve = curveFor(chain, network);

            const record = await clients.get(userId);
            if (!record) {
                throw new SmartWalletError('NO_WALLET', 'This wallet is not set up yet.', { userId, chain });
            }
            if (record.state === 'EJECTED') {
                throw new SmartWalletError('NO_WALLET',
                    'This wallet has been ejected and can no longer sign through Tatum.', { userId });
            }
            if (requireBackup && !(await shares.has(userId, curve, 'BACKUP'))) {
                throw new SmartWalletError('BACKUP_MISSING',
                    'This wallet has no backup and will not be used to send.', { userId, curve });
            }

            // ── claim ────────────────────────────────────────────────
            const claim = await ids.claim(reference, chain);
            if (claim.state === 'done') return claim.result;
            if (claim.state === 'in_flight') {
                throw new SmartWalletError('DUPLICATE_REFERENCE',
                    'This transfer is already being processed.', { reference, chain });
            }

            /**
             * Sponsorship is left to the API's own default wherever the
             * chain is configured for it: the SDK omits `sponsorGas` unless
             * set, and the API defaults to true. Passing true explicitly
             * would not turn it on for an unconfigured chain anyway, and
             * passing false where the caller said nothing would silently
             * bill the user's wallet for gas.
             *
             * On a chain that is not sponsored — Tron — false is passed
             * explicitly, so the request says what will actually happen.
             */
            const sponsorGas = req.sponsorGas ?? (entry.sponsored ? undefined : false);

            let response: Awaited<ReturnType<SendApi['sendAssets']>>;
            try {
                response = await clients.withApiKey(userId, (clientApiKey) =>
                    shares.withShare({ userId, curve }, (share) =>
                        api.sendAssets(clientApiKey, {
                            share,
                            chain: entry.walletChain,
                            to,
                            token,
                            amount,
                            // Built per call; the API key is in its path and
                            // the value must not be stored or logged.
                            rpcUrl: rpcUrl(chain, deps.apiKey(), network),
                            ...(sponsorGas === undefined ? {} : { sponsorGas }),
                        }),
                    ),
                );
            } catch (err) {
                const code = classify(err);

                // ⚠️ The reference is released ONLY when the request
                // provably never reached Tatum. After a timeout or a 5xx
                // the transfer may be on chain, so the claim stays and a
                // retry resolves against it instead of sending again.
                if (!mayHaveExecuted(code)) {
                    await ids.release(reference);
                }

                throw wrap(err, {
                    userId, chain, reference,
                    referenceHeld: mayHaveExecuted(code),
                });
            }

            if (!response?.transactionHash) {
                // A 2xx with no hash: nothing to reconcile against, and the
                // reference stays claimed because a transfer may exist.
                throw new SmartWalletError('PROVIDER_UNAVAILABLE',
                    'The provider accepted the transfer but returned no hash.',
                    { userId, chain, reference, referenceHeld: true });
            }

            /**
             * ⚠️ For an account-abstracted client on an EVM chain this hash
             * is the USER OPERATION hash, not the onchain transaction hash.
             * Looking it up on chain finds nothing. tx/confirm.ts resolves
             * it; compat/broadcast.ts resolves it away for old callers.
             */
            const hashKind: SendResult['hashKind'] =
                record.isAccountAbstracted && entry.namespace === 'eip155'
                    ? 'userOperation'
                    : 'transaction';

            const result: SendResult = {
                hash: response.transactionHash,
                hashKind,
                chain,
                amount: response.metadata?.amount ?? amount,
                rawAmount: response.metadata?.rawAmount ?? null,
                tokenAddress: response.metadata?.tokenAddress ?? token,
                tokenDecimals: response.metadata?.tokenDecimals ?? entry.decimals,
                reference,
                sponsored: sponsorGas !== false && entry.sponsored,
                submittedAt: new Date(),
            };

            await ids.settle(reference, result);
            return result;
        },
    };
}



/* ═══════════════════════════════════════════════════════════════════════
   The real Tatum-backed implementation
   ═══════════════════════════════════════════════════════════════════════ */

/**
 * Wraps the SDK's sendAssets into `SendApi`.
 *
 * Thin on purpose. Everything that decides anything — the idempotency
 * claim, the share read, the sponsorGas choice, the hashKind — lives in
 * sender() above, which has tests. This only translates shapes.
 *
 * ⚠️ The body carries BOTH the share and an rpcUrl with the API key in its
 * path. It must never be logged, and nothing here does: the one summary
 * line names fields and lengths, never values.
 */
export function tatumSendApi(forClient: (token: string) => Promise<{
    sendAssets(options: { body: Record<string, unknown> }): Promise<{
        transactionHash?: string;
        metadata?: { amount?: string; rawAmount?: string; tokenAddress?: string; tokenDecimals?: number };
    }>;
}>): SendApi {
    return {
        async sendAssets(clientApiKey, body) {
            const client = await forClient(clientApiKey);
            const response = await client.sendAssets({ body });
            /**
             * Pass the provider's metadata through UNCHANGED, or not at all.
             *
             * This used to rebuild an always-present metadata block out of
             * our own request body, which defeated the purpose: sender()
             * could no longer tell "Tatum confirmed these values" from
             * "Tatum said nothing and this is our own input reflected back".
             * `tokenDecimals ?? 0` was the worst of it — zero decimals is
             * never right for any token we support, and anything that did
             * arithmetic with it would be off by the entire scale factor.
             *
             * The fallbacks still exist, in sender(), in one place, where
             * types.ts documents them. Not here, and not twice.
             */
            if (!response.transactionHash) {
                // A send with no hash is not a send. Tatum returning one
                // would mean we have no way to look the transaction up, so
                // recording it as submitted would be worse than failing.
                throw new SmartWalletError('PROVIDER_UNAVAILABLE',
                    'Tatum accepted the transfer but returned no transaction hash, ' +
                    'so it cannot be tracked or confirmed. It MAY have been broadcast: ' +
                    'check the wallet balance on chain before retrying.',
                    { step: 'sendAssets', mayHaveExecuted: true });
            }
            return { transactionHash: response.transactionHash, metadata: response.metadata };
        },
    };
}
