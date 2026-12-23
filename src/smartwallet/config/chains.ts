/**
 * ═══════════════════════════════════════════════════════════════════════
 *  The chain table
 * ═══════════════════════════════════════════════════════════════════════
 *
 * Every chain Smart Wallets can serve for us, and nothing else. This file
 * is pure: no SDK import, no network, no env read at module load. It is
 * the first thing built and the first thing tested, because every other
 * file in the module asks it a question.
 *
 * ── Why `ChainKey` is a closed union ─────────────────────────────────
 *
 * XRP is configured in blockchain.config.ts:171 and has NO Smart Wallets
 * path — it is not in Tatum's `WalletChain` enum at all. Leaving it out of
 * the union makes `chainEntry('XRP')` a compile error instead of a runtime
 * surprise in a payout. Stellar is the only chain Tatum covers in that
 * family, and we do not run it.
 *
 * The keys are OUR internal names, the ones already used in
 * blockchain.config.ts and SweepJobData.chain, so callers do not have to
 * translate twice.
 */

/**
 * Our internal chain names.
 *
 * EVM, Solana and Tron only, decided 22 December 2026. Bitcoin, Litecoin
 * and XRP are deliberately absent.
 *
 * XRP has no Smart Wallets path at all. Bitcoin and Litecoin do, but were
 * dropped from the product: the goal was as few deposit addresses per user
 * as the chains allow, and dropping the bip122 family takes it from four
 * to three. It also removes the one case where two chains shared a
 * namespace with INCOMPATIBLE address formats — Litecoin reading
 * Bitcoin's bip122 entry would have sent funds to the wrong network.
 *
 * A closed union, so a dropped chain is a compile error rather than a
 * runtime surprise inside a payout.
 */
export type ChainKey =
    | 'ETHEREUM'
    | 'POLYGON'
    | 'BSC'
    | 'BASE'
    | 'ARBITRUM'
    | 'OPTIMISM'
    | 'TRON'
    | 'SOLANA';

export type Curve = 'SECP256K1' | 'ED25519';

/**
 * CAIP-2 namespace. This is what an address is keyed by in
 * `getClientDetails().metadata.namespaces` — NOT the full chain id. All six
 * EVM chains share `eip155`, and therefore share one address.
 */
export type Namespace = 'eip155' | 'solana' | 'tron';

export interface ChainEntry {
    key: ChainKey;

    /**
     * The `WalletChain` enum VALUE, which is what the API matches on.
     *
     * Stored as a string rather than imported from the SDK on purpose: the
     * SDK is ESM-only (see core/sdk.ts) and this file must stay importable
     * from CommonJS without awaiting anything. chains.test.ts asserts these
     * against the real enum when the SDK is installed, which is where the
     * two of them are kept honest.
     */
    walletChain: string;

    curve: Curve;
    namespace: Namespace;

    /**
     * Whether Tatum's gas sponsorship covers this chain.
     *
     * MEASURED NOWHERE YET — this column is from the Gas Sponsorship doc
     * dated 27 Nov 2026, which states it three times across three pages:
     * "Tron and Stellar transactions aren't sponsored, so the sending
     * wallet needs native tokens (TRX, XLM) for fees."
     *
     * Settle it with `getGasSponsorshipChains()`, which lists every chain
     * in the account's configuration. If TRON comes back with an allowance,
     * this flag is wrong and the Tron fund-then-sweep step is unnecessary.
     *
     * Note also that "sponsored" means WE pay from a per-chain allowance
     * (`updateGasSponsorship({ value })`, in native units), not that Tatum
     * absorbs the cost. An exhausted allowance presents as a signing
     * failure, not a billing message.
     */
    sponsored: boolean;


    /**
     * Tatum RPC Gateway host, WITHOUT the API key. `rpcUrl()` appends it.
     * null for Tron, which signs through a managed gateway and ignores any
     * rpcUrl passed (SDK 0.7.1+), though the field is still required by the
     * TypeScript types.
     */
    rpcHost: string | null;

    nativeToken: string;
    decimals: number;

    /**
     * Whether we have VERIFIED which `metadata.namespaces` key holds this
     * chain's address.
     *
     * Addresses come back keyed by CAIP-2 NAMESPACE, not by chain. Six EVM
     * chains sharing one `eip155` address is fine — it is genuinely the
     * same account on every one of them. Bitcoin and Litecoin sharing
     * `bip122` is NOT fine: `bc1q…` and `ltc1q…` are different formats on
     * different networks, and Litecoin sent to a Bitcoin address is gone.
     *
     * The SDK documentation only ever shows `namespaces["bip122"]` as the
     * Bitcoin address. Litecoin is never shown, so we do not know whether
     * it appears at all, under that key, or under another. Until a real
     * `getClientDetails()` says, `addressFor` REFUSES rather than handing
     * back a plausible wrong address.
     */
    addressVerified: boolean;
}

const TABLE: Record<ChainKey, ChainEntry> = {
    ETHEREUM: {
        key: 'ETHEREUM',
        walletChain: 'eip155:1',
        curve: 'SECP256K1',
        namespace: 'eip155',
        sponsored: true,
        rpcHost: 'https://ethereum-mainnet.gateway.tatum.io',
        nativeToken: 'ETH',
        decimals: 18,
        addressVerified: true,
    },
    POLYGON: {
        key: 'POLYGON',
        walletChain: 'eip155:137',
        curve: 'SECP256K1',
        namespace: 'eip155',
        sponsored: true,
        rpcHost: 'https://polygon-mainnet.gateway.tatum.io',
        // POL, not MATIC. The rebrand landed; gaspump.service.ts:17 still
        // sends 'MATIC' as Tatum's chain param, which is a different field
        // on a different (v3) API and is correct there.
        nativeToken: 'POL',
        decimals: 18,
        addressVerified: true,
    },
    BSC: {
        key: 'BSC',
        walletChain: 'eip155:56',
        curve: 'SECP256K1',
        namespace: 'eip155',
        sponsored: true,
        rpcHost: 'https://bsc-mainnet.gateway.tatum.io',
        nativeToken: 'BNB',
        decimals: 18,
        addressVerified: true,
    },
    BASE: {
        key: 'BASE',
        walletChain: 'eip155:8453',
        curve: 'SECP256K1',
        namespace: 'eip155',
        sponsored: true,
        rpcHost: 'https://base-mainnet.gateway.tatum.io',
        nativeToken: 'ETH',
        decimals: 18,
        addressVerified: true,
    },
    ARBITRUM: {
        key: 'ARBITRUM',
        walletChain: 'eip155:42161',
        curve: 'SECP256K1',
        namespace: 'eip155',
        sponsored: true,
        // Arbitrum One. The gateway host says "arbitrum-one-mainnet" while
        // the testnet host says "arbitrum-one-sepolia" — neither matches
        // the enum name, so both are copied verbatim from the docs rather
        // than derived.
        rpcHost: 'https://arbitrum-one-mainnet.gateway.tatum.io',
        nativeToken: 'ETH',
        decimals: 18,
        addressVerified: true,
    },
    OPTIMISM: {
        key: 'OPTIMISM',
        walletChain: 'eip155:10',
        curve: 'SECP256K1',
        namespace: 'eip155',
        sponsored: true,
        rpcHost: 'https://optimism-mainnet.gateway.tatum.io',
        nativeToken: 'ETH',
        decimals: 18,
        addressVerified: true,
    },
    SOLANA: {
        key: 'SOLANA',
        walletChain: 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp',
        curve: 'ED25519',
        namespace: 'solana',
        // Sponsored, but via a gas-sponsor ACCOUNT whose address and balance
        // are part of the chain's sponsorship config — a balance to keep
        // funded, not an allowance. `gasSponsor` is non-null on Solana only.
        sponsored: true,
        rpcHost: 'https://solana-mainnet.gateway.tatum.io',
        nativeToken: 'SOL',
        decimals: 9,
        addressVerified: true,
    },
    TRON: {
        key: 'TRON',
        walletChain: 'tron:mainnet',
        curve: 'SECP256K1',
        namespace: 'tron',
        sponsored: false,
        /**
         * The SDK (0.7.1+) routes Tron sign/sendAssets through a managed
         * gateway and IGNORES the rpcUrl, while its types still require
         * the field. The docs list no gateway URL for Tron.
         *
         * This followed that literally and returned
         * `https://managed-gateway.invalid/tron` — a reserved TLD that
         * never resolves. Fine while "ignored" holds, and a guaranteed
         * failure the moment it does not, presenting as a DNS error rather
         * than a configuration one.
         *
         * So it carries the same host pattern as every other chain. If the
         * SDK ignores it, nothing changes; if it ever stops ignoring it,
         * the value is the authenticated one rather than a dead name.
         */
        rpcHost: 'https://tron-mainnet.gateway.tatum.io',
        nativeToken: 'TRX',
        decimals: 6,
        addressVerified: true,
    },
};

/** Testnet counterparts, for the pilot. Same keys. */
const TESTNET: Partial<Record<ChainKey, { walletChain: string; rpcHost: string | null }>> = {
    ETHEREUM: { walletChain: 'eip155:11155111', rpcHost: 'https://ethereum-sepolia.gateway.tatum.io' },
    POLYGON: { walletChain: 'eip155:80002', rpcHost: 'https://polygon-amoy.gateway.tatum.io' },
    BSC: { walletChain: 'eip155:97', rpcHost: 'https://bsc-testnet.gateway.tatum.io' },
    BASE: { walletChain: 'eip155:84532', rpcHost: 'https://base-sepolia.gateway.tatum.io' },
    ARBITRUM: { walletChain: 'eip155:421614', rpcHost: 'https://arbitrum-one-sepolia.gateway.tatum.io' },
    OPTIMISM: { walletChain: 'eip155:11155420', rpcHost: 'https://optimism-testnet.gateway.tatum.io' },
    SOLANA: { walletChain: 'solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1', rpcHost: 'https://solana-devnet.gateway.tatum.io' },
    TRON: { walletChain: 'tron:nile', rpcHost: 'https://tron-nile.gateway.tatum.io' },
};

const KEYS = Object.keys(TABLE) as ChainKey[];

/** Every chain we serve. */
export function allChains(): ChainEntry[] {
    return KEYS.map((k) => TABLE[k]);
}

/**
 * Narrowing guard. Use this on anything arriving from outside the module —
 * `SweepJobData.chain` and `ChainConfig.blockchain` are both plain strings,
 * and 'XRP' is a value either of them can legitimately hold.
 */
export function isSmartWalletChain(chain: string): chain is ChainKey {
    return Object.prototype.hasOwnProperty.call(TABLE, chain);
}

/**
 * Throws rather than returning undefined. A missing chain is a
 * programming error or an XRP row reaching code that cannot serve it, and
 * both deserve to stop here instead of becoming `undefined.curve` later.
 */
export function chainEntry(chain: string, network: 'mainnet' | 'testnet' = 'mainnet'): ChainEntry {
    if (!isSmartWalletChain(chain)) {
        throw new Error(
            `No Smart Wallets path for chain "${chain}". Supported: ${KEYS.join(', ')}.`,
        );
    }
    const base = TABLE[chain];
    if (network === 'mainnet') return base;

    const t = TESTNET[chain];
    if (!t) throw new Error(`No documented testnet for ${chain}.`);
    return { ...base, walletChain: t.walletChain, rpcHost: t.rpcHost };
}

/** Which share signs for this chain. */
export function curveFor(chain: string, network?: 'mainnet' | 'testnet'): Curve {
    return chainEntry(chain, network).curve;
}

/**
 * Which address belongs to this chain.
 *
 * Returns a namespace, not an address, and the caller looks it up — the
 * point being that six EVM chains return 'eip155' and therefore share one
 * address. Anything that assumes an address per chain breaks here, loudly,
 * which is the intent.
 */
export function namespaceFor(chain: string, network?: 'mainnet' | 'testnet'): Namespace {
    return chainEntry(chain, network).namespace;
}

/**
 * Whether this chain's address can be read out of `metadata.namespaces`
 * safely. False means the key is unverified and handing one back could
 * give a user an address on the wrong network.
 */
export function hasVerifiedAddress(chain: string, network?: 'mainnet' | 'testnet'): boolean {
    return chainEntry(chain, network).addressVerified;
}

/**
 * Build the RPC URL, API key included.
 *
 * ⚠️ The returned string is a SECRET. The SDK does not send an `x-api-key`
 * header to the RPC endpoint, so the key has to live in the path — which
 * means this value must never be logged, returned to a client, or stored.
 * Built per call rather than held in config so there is one place to audit.
 *
 * Tron ignores the rpcUrl entirely (managed gateway) but the SDK's types
 * still require the field, so a placeholder is returned rather than an
 * empty string: an empty string reads like a bug at the call site.
 */
export function rpcUrl(
    chain: string,
    apiKey: string,
    network?: 'mainnet' | 'testnet',
): string {
    const entry = chainEntry(chain, network);
    if (!apiKey) throw new Error(`Cannot build an RPC URL for ${entry.key} without an API key.`);
    // Kept for a chain added without a host, which should fail loudly
    // rather than build a URL from `null`.
    if (entry.rpcHost === null) {
        throw new Error(`No RPC host configured for ${entry.key}.`);
    }
    return `${entry.rpcHost}/${apiKey}`;
}

/** Does this chain need the sending wallet to hold native tokens for fees? */
/**
 * Does the sending wallet need to hold native tokens for fees?
 *
 * True for Tron alone, measured 21 Dec: it is absent from the account's
 * sponsorship configuration. The UTXO case this also used to cover left
 * with Bitcoin and Litecoin.
 */
export function needsNativeForFees(chain: string, network?: 'mainnet' | 'testnet'): boolean {
    return !chainEntry(chain, network).sponsored;
}


/**
 * Does this address look like it belongs to this chain?
 *
 * Shape only — length, alphabet, prefix. It is NOT a checksum check and
 * NOT proof the address exists or is spendable.
 *
 * What it does catch is the mistake worth catching: an address for the
 * WRONG CHAIN. A `0x…` pasted into a Tron send, or a Tron `T…` into an EVM
 * one. Those are easy to do when a user holds three addresses and two of
 * them are ours, and the funds are gone either way.
 *
 * What it does NOT catch is a valid address that is simply the wrong
 * recipient. Nothing can. Which is why the probe prints the destination
 * for a human to read rather than relying on this.
 */
export function looksLikeAddressFor(chain: string, address: string): boolean {
    if (!address) return false;
    const namespace = namespaceFor(chain);

    switch (namespace) {
        case 'eip155':
            // 20 bytes, hex, 0x-prefixed. Case is not checked: EIP-55
            // checksummed and all-lowercase are both valid.
            return /^0x[0-9a-fA-F]{40}$/.test(address);

        case 'tron':
            // Base58check, 34 characters, always starting T. The base58
            // alphabet excludes 0, O, I and l.
            return /^T[1-9A-HJ-NP-Za-km-z]{33}$/.test(address);

        case 'solana':
            // Base58 of a 32-byte key: 32 to 44 characters in practice.
            return /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(address);

        default:
            // An unknown namespace is not waved through. A chain added
            // without a rule here should fail loudly rather than accept
            // anything that happens to be a string.
            return false;
    }
}

/** Which chain, if any, an address plausibly belongs to. For error messages. */
export function guessChainFamily(address: string): Namespace | null {
    for (const entry of allChains()) {
        if (looksLikeAddressFor(entry.key, address)) return entry.namespace;
    }
    return null;
}
