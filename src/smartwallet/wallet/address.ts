/**
 * Addresses, and the namespace collapse.
 *
 * `addressFor` takes a chain and not a namespace, so callers never learn
 * CAIP-2 — and so the day a chain stops sharing its namespace, nothing
 * outside this file changes. It is also where the biggest behavioural
 * change in the migration becomes visible: all six EVM chains return the
 * same string.
 */

import { allChains, hasVerifiedAddress, namespaceFor, type ChainKey, type Namespace } from '../config/chains';
import { SmartWalletError } from '../core/errors';
import type { ClientStore } from '../store/clients';

/**
 * Subscription registration. Separate port from the wallet API because it
 * targets Tatum's v4 Notifications surface, not the wallet SDK — the one
 * part of the integration that does not change in this migration.
 */
export interface SubscriptionApi {
    subscribe(args: {
        address: string;
        /** Tatum's own chain parameter for notifications, e.g. 'ethereum-mainnet'. */
        network: string;
        /** Present for token subscriptions; absent for native. */
        contractAddress?: string;
        webhookUrl: string;
    }): Promise<{ subscriptionId: string }>;

    unsubscribe(subscriptionId: string): Promise<void>;
}

export interface AddressBook {
    addressFor(userId: string, chain: ChainKey): Promise<string>;
    /** Only namespaces we can actually send from. Safe to show a user. */
    allAddresses(userId: string): Promise<Record<string, string>>;
    /**
     * Addresses Tatum derived for namespaces we do NOT serve. Never show
     * these — see the note on allAddresses. Here so they can be looked at
     * deliberately, for recovery, rather than discovered in a UI.
     */
    unservedAddresses(userId: string): Promise<Record<string, string>>;
    registerAddress(args: {
        userId: string; chain: ChainKey; contractAddress?: string;
    }): Promise<{ subscriptionId: string }>;
    unregisterAddress(subscriptionId: string): Promise<void>;
}

export function addressBook(deps: {
    clients: ClientStore;
    subscriptions: SubscriptionApi;
    /**
     * Owned here, from config, in one place.
     *
     * It is currently a literal in three files — stablecoin.service.ts,
     * nativecoin.service.ts and a script — one of them commented out. Three
     * copies of a URL is three chances for a deploy to send events
     * somewhere nobody is listening.
     */
    webhookUrl: string;
    /** Our chain key → Tatum's notification network name. */
    networkFor: (chain: ChainKey) => string;
}): AddressBook {
    const { clients, subscriptions, webhookUrl, networkFor } = deps;

    async function lookup(userId: string, chain: ChainKey): Promise<string> {
        // Refuse before reading. A chain whose namespace key is unverified
        // would return a neighbour's address — Litecoin reading Bitcoin's
        // bip122 entry — and a deposit to the wrong network is gone.
        if (!hasVerifiedAddress(chain)) {
            throw new SmartWalletError('CHAIN_UNSUPPORTED',
                `Which namespaces key holds the ${chain} address is unverified. ` +
                'Refusing rather than returning a possibly wrong-network address. ' +
                'Provision a wallet and read getClientDetails() to settle it.',
                { chain, namespace: namespaceFor(chain) });
        }
        const record = await clients.get(userId);
        if (!record) {
            throw new SmartWalletError('NO_WALLET', 'This wallet is not set up yet.', { userId, chain });
        }
        const ns = namespaceFor(chain);
        const address = record.addresses[ns];
        if (!address) {
            throw new SmartWalletError('NO_WALLET',
                `No ${ns} address cached for this wallet.`, { userId, chain, namespace: ns });
        }
        return address;
    }

    return {
        /**
         * Reads the cache, not Tatum.
         *
         * A deposit address is needed on every balance view and every
         * webhook. A round trip per read would be slow and would make
         * DISPLAYING an address depend on Tatum being up.
         */
        addressFor: lookup,

        /**
         * FILTERED to the namespaces we serve, deliberately.
         *
         * MEASURED 22 Dec 2026: a real getClientDetails() returned FIVE
         * namespaces, not three —
         *
         *   eip155   ✓ served
         *   solana   ✓ served
         *   tron     ✓ served
         *   stellar    Tatum can send it; we do not serve Stellar
         *   xrpl       Tatum CANNOT send it — XRP is not in WalletChain
         *
         * Returning the raw map would put both in front of anything that
         * iterates it. A user who deposits XRP to that `r…` address has
         * sent funds we have NO send path for: there is no WalletChain
         * entry for XRP, so sendAssets cannot target it at all, and the
         * only way back is key eject reconstructing the private key.
         *
         * Stellar is the milder case — Tatum could send it, we have simply
         * chosen not to serve it — but an address nobody sweeps is the
         * same problem from the user's side.
         *
         * So the filter is by what we can SEND from, not by what exists.
         */
        async allAddresses(userId) {
            const record = await clients.get(userId);
            if (!record) {
                throw new SmartWalletError('NO_WALLET', 'This wallet is not set up yet.', { userId });
            }
            const served = new Set<string>(allChains().map((c) => String(c.namespace)));
            const out: Record<string, string> = {};
            for (const [ns, address] of Object.entries(record.addresses)) {
                if (served.has(ns)) out[ns] = address;
            }
            return out;
        },

        async unservedAddresses(userId) {
            const record = await clients.get(userId);
            if (!record) {
                throw new SmartWalletError('NO_WALLET', 'This wallet is not set up yet.', { userId });
            }
            const served = new Set<string>(allChains().map((c) => String(c.namespace)));
            const out: Record<string, string> = {};
            for (const [ns, address] of Object.entries(record.addresses)) {
                if (!served.has(ns)) out[ns] = address;
            }
            return out;
        },

        /**
         * ⚠️ Re-registering an address can move the account onto Tatum's
         * enriched webhook payload, and event.service.ts is 4,299 lines
         * built around the current shape. Confirm the shape on a test
         * address before calling this against a live one.
         */
        async registerAddress({ userId, chain, contractAddress }) {
            const address = await lookup(userId, chain);
            return subscriptions.subscribe({
                address,
                network: networkFor(chain),
                contractAddress,
                webhookUrl,
            });
        },

        /**
         * Nothing calls this today — nothing ever unsubscribes. It exists
         * because the migration creates the first need: an address that
         * moves from derived to Smart Wallet should stop sending duplicate
         * events for the same deposit.
         */
        async unregisterAddress(subscriptionId) {
            if (!subscriptionId) {
                throw new SmartWalletError('INVALID_REQUEST', 'A subscription id is required.');
            }
            return subscriptions.unsubscribe(subscriptionId);
        },
    };
}
