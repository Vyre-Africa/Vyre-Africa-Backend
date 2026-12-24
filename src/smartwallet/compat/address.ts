/**
 * A drop-in replacement for `gaspumpService.generateAddress`.
 *
 * ── why it mimics the gas pump and not something cleaner ─────────────
 *
 * stablecoin.service.ts and nativecoin.service.ts already have a branch
 * that asks the gas pump for an address and passes it to
 * `virtualAccountService.generateAndConnectAddress(accountId, chainKey,
 * address)`. When an address is supplied, that function CONNECTS it rather
 * than deriving one, and it already handles the subscription.
 *
 * So the smallest safe change is to return the same shape the gas pump
 * returns, from the same position in the same branch. Row creation,
 * subscriptions and balance logic stay exactly where they are. A wider
 * refactor here would mean changing how wallets are created at the same
 * time as changing where their keys live, and only one of those can be
 * debugged at a time.
 *
 * `derivationKey` is always null. The gas pump returned an index into a
 * derivation path; a Smart Wallet address is not derived from anything the
 * backend holds, so there is no index and inventing one would imply a
 * recovery route that does not exist. The shares are the only route.
 *
 * ── the first wallet creates all of EVM ──────────────────────────────
 *
 * One client yields one eip155 address shared by all eighteen EVM
 * currencies, so the caller provisions once and then loops
 * `firstWalletCurrencies()`. Tron and Solana addresses exist on that same
 * client from the moment it is provisioned — they are withheld until asked
 * for because each currency still needs its own subscription, and six
 * subscriptions a user may never use is quota spent on nothing.
 */

import type { ClientStore } from '../store/clients';
import type { Provisioner } from '../wallet/provision';
import { SmartWalletError } from '../core/errors';
import { groupFor } from './currencies';

export interface SmartWalletAddresses {
    /**
     * The deposit address for one of the app's currencies, provisioning the
     * user's wallet first if they do not have one.
     *
     * Shaped like gaspumpService.generateAddress so the call site barely
     * changes.
     */
    forCurrency(userId: string, currencyId: string): Promise<{
        address: string;
        derivationKey: null;
        /**
         * True when this call did the provisioning. The caller may want to
         * log it: it is the slow path, measured at ~31 seconds live, and it
         * happens once per user.
         */
        provisioned: boolean;
    }>;
}

export function smartWalletAddresses(deps: {
    provisioner: Provisioner;
    clients: ClientStore;
}): SmartWalletAddresses {
    return {
        async forCurrency(userId, currencyId) {
            if (!userId) {
                throw new SmartWalletError('INVALID_REQUEST', 'A userId is required.', { currencyId });
            }
            // Throws CHAIN_UNSUPPORTED for BTC, LTC and XRP, naming why.
            const group = groupFor(currencyId);

            let record = await deps.clients.get(userId);
            let provisioned = false;

            if (!record || record.state !== 'READY') {
                /**
                 * provision() takes the per-user lock, so several currencies
                 * being set up at once collapse to one client. The loser of
                 * that race gets PROVISION_IN_PROGRESS, which is retryable —
                 * it is NOT a failure to provision, and the retry normally
                 * finds the work already done.
                 */
                await deps.provisioner.provision(userId);
                record = await deps.clients.get(userId);
                provisioned = true;
            }

            if (!record) {
                throw new SmartWalletError('NO_WALLET',
                    'Provisioning reported success but no client record exists.',
                    { userId, currencyId });
            }
            if (record.ejectedAt) {
                throw new SmartWalletError('NO_WALLET',
                    'This wallet was ejected: its keys left our custody, so we can no ' +
                    'longer sign for it and must not hand out its address for new ' +
                    'deposits.', { userId, currencyId, ejectedAt: record.ejectedAt.toISOString() });
            }

            const address = record.addresses[group.namespace];
            if (!address) {
                /**
                 * A READY client with no address for a served namespace means
                 * the address cache never filled. Returning nothing here, or
                 * an empty string, would let a wallet row be created with no
                 * deposit address — which looks fine until a user sends funds
                 * to it.
                 */
                throw new SmartWalletError('NO_WALLET',
                    `The wallet has no ${group.namespace} address cached, so ${currencyId} ` +
                    'cannot be set up yet. Re-run provisioning to refresh the address ' +
                    'cache; the client and its shares are unaffected.',
                    { userId, currencyId, namespace: group.namespace,
                      cached: Object.keys(record.addresses) });
            }

            return { address, derivationKey: null, provisioned };
        },
    };
}
