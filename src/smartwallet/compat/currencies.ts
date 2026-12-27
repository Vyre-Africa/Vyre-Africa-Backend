/**
 * Which of the app's currencies a Smart Wallet can serve, and how they group.
 *
 * ── the shape of the change ──────────────────────────────────────────
 *
 * Today every (user, currency) pair gets its OWN deposit address, derived
 * from an HD path or allocated by the gas pump. A Smart Wallet gives one
 * address per CAIP-2 namespace, so all eighteen EVM currencies share a
 * single `0x…`, all three Tron currencies share one `T…`, and all three
 * Solana currencies share one base58 address.
 *
 * That is safe here only because the deposit webhook resolves a payment by
 * `subscriptionId`, not by address (event.service.ts:476). Each currency
 * keeps its own subscription, so a shared address stays unambiguous. An
 * address-keyed lookup would have made this change impossible without
 * rewriting the webhook first.
 *
 * ── everything is derived, nothing is listed ─────────────────────────
 *
 * The groups below are computed from CHAIN_CONFIG at import time rather than
 * written out. A currency added to the config therefore appears here
 * automatically, and one on an unserved chain is reported rather than
 * silently skipped. A hardcoded list of eighteen names would drift the
 * first time someone added a token, and the symptom would be a currency the
 * user can see and cannot deposit to.
 */

import { CHAIN_CONFIG } from '../../config/blockchain.config';
import { isSmartWalletChain, namespaceFor, type ChainKey, type Namespace } from '../config/chains';
import { SmartWalletError } from '../core/errors';

/**
 * ⚠️ `chainKey` here is a KEY OF CHAIN_CONFIG — 'USDC_BASE', 'USDT_TRON',
 *    'ETH' — and NOT a row id from the Currency table.
 *
 *    These fields were called `currencyId` first, which is what the app
 *    calls the DATABASE id it passes to createWallet. Wiring the two
 *    together compiled cleanly, because both are strings, and would have
 *    failed on the first real call with "cuid… is not in CHAIN_CONFIG".
 *    Both services already compute the right value as `chainKey`, via
 *    getChainKey(); the name is now the same on both sides of the call.
 */
export interface CurrencyGroup {
    chainKey: string;
    chain: ChainKey;
    namespace: Namespace;
    isToken: boolean;
}

/**
 * Chains the app offers that a Smart Wallet cannot serve.
 *
 * BTC and LTC share the bip122 namespace, which would give them the SAME
 * address, and a deposit could not be told apart from the wrong asset — so
 * they were dropped from the chain table deliberately. Live provisioning
 * then returned no bip122 namespace at all, so there is not even an address
 * to offer. XRP comes back as an `xrpl` address but has no entry in the
 * SDK's WalletChain, so nothing can ever send from it.
 *
 * These are reported, not hidden. A user holding BTC today still holds it;
 * what they cannot do after the switch is get a NEW Smart Wallet address
 * for it.
 */
export const UNSERVED_CHAINS: ReadonlyArray<string> = ['BTC', 'LTC', 'XRP'];

function build(): {
    byNamespace: Record<Namespace, CurrencyGroup[]>;
    byCurrency: Map<string, CurrencyGroup>;
    unserved: Array<{ chainKey: string; chain: string }>;
} {
    const byNamespace: Record<Namespace, CurrencyGroup[]> =
        { eip155: [], solana: [], tron: [] };
    const byCurrency = new Map<string, CurrencyGroup>();
    const unserved: Array<{ chainKey: string; chain: string }> = [];

    for (const [chainKey, cfg] of Object.entries(CHAIN_CONFIG)) {
        const chain = cfg.blockchain;
        if (!chain) continue;
        if (!isSmartWalletChain(chain)) {
            unserved.push({ chainKey, chain });
            continue;
        }
        const entry: CurrencyGroup = {
            chainKey,
            chain: chain as ChainKey,
            namespace: namespaceFor(chain as ChainKey),
            isToken: cfg.isToken === true,
        };
        byNamespace[entry.namespace].push(entry);
        byCurrency.set(chainKey, entry);
    }
    return { byNamespace, byCurrency, unserved };
}

const GROUPS = build();

/** Every currency on a given namespace, natives before tokens. */
export function currenciesInNamespace(ns: Namespace): CurrencyGroup[] {
    return [...GROUPS.byNamespace[ns]].sort(
        (a, b) => Number(a.isToken) - Number(b.isToken) || a.chainKey.localeCompare(b.chainKey),
    );
}

/**
 * What the FIRST wallet creation sets up: every EVM currency at once.
 *
 * One Smart Wallet client yields the eip155 address that all of them share,
 * so creating them together costs one provisioning rather than eighteen, and
 * leaves no currency the user can see but not deposit to. Tron and Solana
 * are deliberately NOT here — their addresses exist on the same client, but
 * each currency still needs its own subscription, and subscribing to six
 * more that the user may never touch is quota spent on nothing.
 */
export function firstWalletCurrencies(): CurrencyGroup[] {
    return currenciesInNamespace('eip155');
}

/**
 * What to create when the user asks for ONE currency.
 *
 * Every currency sharing that currency's namespace — so a request for
 * USDC_BASE creates all eighteen EVM wallets, and a request for USDT_TRON
 * creates the three Tron ones and NOTHING else. EVM is not provisioned
 * ahead of being asked for.
 *
 * The rule is per namespace rather than per currency because the address is
 * per namespace. Creating one currency and not its siblings would leave the
 * user an address that already works for assets they have no wallet row
 * for: a USDT deposit to an address held for USDC arrives, is seen by no
 * subscription, and is credited to nobody. Creating the set closes that gap
 * at the cost of a few subscriptions.
 */
export function currenciesToCreateFor(chainKey: string): CurrencyGroup[] {
    return currenciesInNamespace(groupFor(chainKey).namespace);
}

/** Namespaces a user must ask for explicitly. */
export function onDemandNamespaces(): Namespace[] {
    return ['tron', 'solana'];
}

export function groupFor(chainKey: string): CurrencyGroup {
    const found = GROUPS.byCurrency.get(chainKey);
    if (found) return found;

    const cfg = CHAIN_CONFIG[chainKey];
    if (!cfg) {
        throw new SmartWalletError('INVALID_REQUEST',
            `${chainKey} is not in CHAIN_CONFIG.`, { chainKey });
    }
    throw new SmartWalletError('CHAIN_UNSUPPORTED',
        `${chainKey} is on ${cfg.blockchain}, which a Smart Wallet cannot serve. ` +
        'BTC and LTC would share one bip122 address, so they were excluded rather ' +
        'than risk a deposit of the wrong asset, and live provisioning returns no ' +
        'bip122 namespace at all. XRP gets an address but has no send path in the ' +
        'SDK. Existing balances are unaffected; what cannot be done is issue a new ' +
        'Smart Wallet address for it.',
        { chainKey, chain: cfg.blockchain });
}

export function isServed(chainKey: string): boolean {
    return GROUPS.byCurrency.has(chainKey);
}

/** For a startup log and the health check: what this build cannot serve. */
export function unservedCurrencies(): ReadonlyArray<{ chainKey: string; chain: string }> {
    return GROUPS.unserved;
}
