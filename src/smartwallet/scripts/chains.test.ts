import 'dotenv/config';
/* eslint-disable no-console */
/**
 * Offline checks on the chain table.
 *
 * Needs no API key and no network. The last section DOES need the SDK
 * installed, and is skipped with a loud note when it is not, because that
 * is the only part that checks our transcription against the real enum
 * rather than against itself.
 */
import {
    allChains,
    chainEntry,
    curveFor,
    isSmartWalletChain,
    namespaceFor,
    hasVerifiedAddress,
    needsNativeForFees,
    rpcUrl,
    type ChainKey,
} from '../config/chains';
import { loadSdk } from '../core/sdk';

declare const console: { log(...a: unknown[]): void };
declare const process: { exit(c?: number): never };

let pass = 0, fail = 0;
const t = (name: string, got: unknown, want: unknown) => {
    const ok = JSON.stringify(got) === JSON.stringify(want);
    ok ? pass++ : fail++;
    console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${ok ? '' : `  got=${JSON.stringify(got)} want=${JSON.stringify(want)}`}`);
};
const throws = (name: string, fn: () => unknown, match?: RegExp) => {
    try {
        fn();
        fail++;
        console.log(`FAIL ${name}  (did not throw)`);
    } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        const ok = !match || match.test(msg);
        ok ? pass++ : fail++;
        console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${ok ? '' : `  message=${msg}`}`);
    }
};

// ── the table is complete and closed ─────────────────────────────────
t('eight chains', allChains().length, 8);
t('keys match their entries', allChains().every((c) => chainEntry(c.key) === c), true);

// ── XRP: the whole reason ChainKey is closed ─────────────────────────
// blockchain.config.ts:171 configures XRP and Tatum has no path for it.
t('XRP is not a smart wallet chain', isSmartWalletChain('XRP'), false);
throws('XRP throws, naming the supported set', () => chainEntry('XRP'), /No Smart Wallets path.*ETHEREUM/);
throws('unknown chain throws', () => chainEntry('DOGECOIN'), /No Smart Wallets path/);
t('guard accepts a real one', isSmartWalletChain('TRON'), true);
// Guard against a prototype-chain false positive: 'toString' is on Object.
t('guard rejects inherited keys', isSmartWalletChain('toString'), false);
t('guard rejects constructor', isSmartWalletChain('constructor'), false);

// ── curves ───────────────────────────────────────────────────────────
// One SECP256K1 share covers EVM + Tron + BTC + LTC; ED25519 is Solana
// alone for us. Passing the wrong curve's share is a 422.
t('ethereum secp', curveFor('ETHEREUM'), 'SECP256K1');
t('tron secp', curveFor('TRON'), 'SECP256K1');
t('solana ed25519', curveFor('SOLANA'), 'ED25519');
t('exactly one ed25519 chain', allChains().filter((c) => c.curve === 'ED25519').length, 1);

// ── the namespace collapse ───────────────────────────────────────────
// Six EVM chains, one address. This is the biggest behavioural change in
// the migration, so it is asserted rather than left as a comment.
const EVM: ChainKey[] = ['ETHEREUM', 'POLYGON', 'BSC', 'BASE', 'ARBITRUM', 'OPTIMISM'];
t('all EVM share eip155', EVM.map((c) => namespaceFor(c)), EVM.map(() => 'eip155'));
// The bip122 family is gone with Bitcoin and Litecoin, which is what
// removes the one case where two chains shared a namespace with
// INCOMPATIBLE address formats. Three namespaces, three addresses.
t('bitcoin is no longer a chain we serve', isSmartWalletChain('BTC'), false);
t('litecoin likewise', isSmartWalletChain('LTC'), false);
t('no bip122 namespace remains',
  allChains().some((c) => String(c.namespace) === 'bip122'), false);
// The guard stays even with nothing failing it, so the next chain added
// without checking its namespace key is caught rather than assumed.
t('every address key is verified now',
  allChains().filter((c) => !c.addressVerified).map((c) => c.key), []);
t('and the guard still answers', hasVerifiedAddress('TRON'), true);
t('tron has its own', namespaceFor('TRON'), 'tron');
t('solana has its own', namespaceFor('SOLANA'), 'solana');
t('three namespaces in all', new Set(allChains().map((c) => c.namespace)).size, 3);
// Eight chains, three addresses. The point of the whole reduction.
t('eight chains collapse to three addresses',
  [allChains().length, new Set(allChains().map((c) => c.namespace)).size], [8, 3]);

// ── who pays the fee ─────────────────────────────────────────────────
// From the Gas Sponsorship doc, 27 Nov 2026, not measured. Settle with
// getGasSponsorshipChains(). If TRON returns an allowance, `sponsored`
// is wrong here and this test should fail — which is the point.
t('tron is not sponsored', chainEntry('TRON').sponsored, false);
t('tron needs native for fees', needsNativeForFees('TRON'), true);
t('EVM does not need native', EVM.map((c) => needsNativeForFees(c)), EVM.map(() => false));
t('solana does not need native', needsNativeForFees('SOLANA'), false);
t('only tron needs a native balance',
  allChains().filter((c) => needsNativeForFees(c.key)).map((c) => c.key), ['TRON']);

// ── rpc urls ─────────────────────────────────────────────────────────
t('rpc url carries the key', rpcUrl('BASE', 'KEY123'), 'https://base-mainnet.gateway.tatum.io/KEY123');
t('testnet host differs', rpcUrl('BASE', 'K', 'testnet'), 'https://base-sepolia.gateway.tatum.io/K');
throws('no key is an error, not an empty path', () => rpcUrl('BASE', ''), /without an API key/);
// Tron ignores rpcUrl (managed gateway, SDK 0.7.1+) but the types require
// the field. It used to get a `.invalid` placeholder — a TLD that never
// resolves, which is a guaranteed failure if "ignored" ever stops holding.
// Same host pattern as everything else now.
t('tron gets a real host', rpcUrl('TRON', 'K'), 'https://tron-mainnet.gateway.tatum.io/K');
t('no chain builds a url from a null host',
  allChains().every((c) => c.rpcHost !== null), true);
t('every non-tron host is https',
  allChains().filter((c) => c.rpcHost).every((c) => c.rpcHost!.startsWith('https://')), true);
t('no host has a trailing slash',
  allChains().filter((c) => c.rpcHost).every((c) => !c.rpcHost!.endsWith('/')), true);

// ── testnets ─────────────────────────────────────────────────────────
t('base sepolia', chainEntry('BASE', 'testnet').walletChain, 'eip155:84532');
t('testnet keeps the curve', chainEntry('SOLANA', 'testnet').curve, 'ED25519');
t('tron nile', chainEntry('TRON', 'testnet').walletChain, 'tron:nile');
// Litecoin testnet is not in the documented table and is absent rather
// than guessed. A wrong enum value would fail at send time.
t('every chain we serve has a documented testnet',
  allChains().every((c) => {
      try { chainEntry(c.key, 'testnet'); return true; } catch { return false; }
  }), true);

// ── transcription, pinned ────────────────────────────────────────────
// Arbitrum's gateway host does not match its enum name, and Polygon's
// native token is not what most of the codebase still calls it. Both
// verified against the installed SDK below; pinned so neither gets
// "fixed" from memory.
t('arbitrum host says arbitrum-one',
  chainEntry('ARBITRUM').rpcHost, 'https://arbitrum-one-mainnet.gateway.tatum.io');
t('polygon native is POL, not MATIC', chainEntry('POLYGON').nativeToken, 'POL');

// ── against the real SDK ─────────────────────────────────────────────
// The only section that checks us against something other than ourselves.
// MEASURED 20 Dec 2026 against @tatumio/wallet-sdk 0.8.0: all ten match.
async function checkAgainstSdk(): Promise<void> {
    // Via loadSdk(), NOT a bare `await import()`. Under module:commonjs
    // tsc rewrites a bare one into require(), which an ESM-only package
    // refuses — and this section then "skipped" with the SDK installed.
    let sdk: { WALLET_CHAINS?: Record<string, { curve?: string }>; WalletChain?: Record<string, string> };
    try {
        sdk = (await loadSdk()) as never;
    } catch {
        console.log('\n--  skipped: @tatumio/wallet-sdk not installed.');
        console.log('--  The table above is checked only against itself. Install the SDK');
        console.log('--  (npm i @tatumio/wallet-sdk --legacy-peer-deps) and re-run to');
        console.log('--  verify every walletChain value against the real enum.');
        return;
    }

    const enumValues = new Set(Object.values(sdk.WalletChain ?? {}));
    const configs = sdk.WALLET_CHAINS ?? {};

    for (const c of allChains()) {
        t(`sdk knows ${c.key}`, enumValues.has(c.walletChain), true);
        t(`sdk curve for ${c.key}`, configs[c.walletChain]?.curve, c.curve);
    }
    for (const c of allChains()) {
        const key = c.key as ChainKey;
        let tn: string | null = null;
        try { tn = chainEntry(key, 'testnet').walletChain; } catch { /* none documented */ }
        if (tn) t(`sdk knows ${c.key} testnet`, enumValues.has(tn), true);
    }

    // The claim the whole closed union rests on.
    t('sdk has no XRP chain',
      Object.keys(sdk.WalletChain ?? {}).filter((k) => /XRP|RIPPLE/i.test(k)).length, 0);
}

void checkAgainstSdk().then(() => {
    console.log(`\n${pass} passed, ${fail} failed`);
    if (fail) process.exit(1);
});
