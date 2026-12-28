/**
 * Is this wallet HD, or a Smart Wallet?
 *
 * Both exist at once and will for a long time: the treasury moved to Smart
 * Wallets on 2026-12-28, and wallets created before that are still HD and
 * still hold funds. Every path that signs for a wallet has to ask which kind
 * it is holding, and get the same answer.
 *
 * ── Why not read SMARTWALLET_ENABLED ─────────────────────────────────
 * The flag says what NEW wallets get. It says nothing about the row in front
 * of you. Signing an HD wallet through the SDK, or a Smart Wallet through the
 * mnemonic, fails in ways that cost money rather than raising cleanly.
 *
 * ── Why `=== null` and not `!derivationKey` ──────────────────────────
 * derivationKey is `Int?`. Index 0 is a VALID HD index, and it is the first
 * one handed out — getNextIndex() creates the row with `lastIndex: 0`. So the
 * very first address an xpub ever derives has derivationKey 0, which is
 * falsy. `!derivationKey` would call that wallet a Smart Wallet and try to
 * sign it with the SDK, which holds no share for it.
 *
 * Of all the wallets to misclassify, index 0 is the worst: it is the oldest,
 * and on a treasury xpub it is the one most likely to hold the float.
 */
export type WalletKind = 'hd' | 'smart';

export function walletKind(wallet: { derivationKey: number | null }): WalletKind {
    return wallet.derivationKey === null ? 'smart' : 'hd';
}

/** Convenience for the common branch. Same rule, named for the reader. */
export function isSmartWallet(wallet: { derivationKey: number | null }): boolean {
    return walletKind(wallet) === 'smart';
}
