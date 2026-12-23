/**
 * Module types. Pure — no SDK import, so this stays loadable from CommonJS.
 *
 * The SDK's own types are mirrored rather than re-exported, for the same
 * reason: importing them pulls the ESM-only module into every file that
 * mentions a send. Where a shape is copied it is marked VERIFIED, meaning
 * it was read out of the installed .d.ts on 21 Dec 2026 rather than from
 * the documentation — the docs have been wrong twice in this migration.
 */

import type { ChainKey, Curve } from '../config/chains';

export type { ChainKey, Curve };

/** A provisioned user. `clientId` is Tatum's; `userId` is ours. */
export interface WalletRef {
    userId: string;
    clientId: string;
    isAccountAbstracted: boolean;
}

export type ProvisionState =
    /** No Tatum client yet. */
    | 'NONE'
    /**
     * A client and wallet exist but something after generation did not
     * finish — a share unconfirmed, or no backup. Recoverable, but must not
     * be allowed to hold funds while it signs.
     */
    | 'INCOMPLETE'
    /** Shares stored and confirmed, backup stored and confirmed. */
    | 'READY'
    /** Keys ejected. MPC signing is permanently over for this wallet. */
    | 'EJECTED';

export interface ProvisioningStatus {
    state: ProvisionState;
    clientId?: string;
    signingCurves: Curve[];
    backupCurves: Curve[];
    /** Plain sentences, for the admin view. Empty when READY. */
    missing: string[];
}

export interface SendRequest {
    userId: string;
    chain: ChainKey;
    to: string;
    /** `'NATIVE'`, or an ERC-20 contract / SPL mint address. */
    token: 'NATIVE' | string;
    /** Human-readable, as the SDK takes it: `'0.01'`, not wei. */
    amount: string;
    /**
     * Ours, not Tatum's. `SendAssetsBody` has no reference or idempotency
     * key — VERIFIED against the .d.ts — so a retry would send a second
     * transfer. This is what tx/idempotency.ts keys on.
     */
    reference: string;
    /**
     * Omitted means sponsored where the chain and client qualify: the SDK
     * sends the field only when set, and the API defaults it to true.
     * Setting true does NOT enable sponsorship on an unconfigured chain.
     */
    sponsorGas?: boolean;
}

/**
 * ⚠️ `hashKind` is the field that stops a double send.
 *
 * For an account-abstracted client on an EVM chain, `sendAssets()` returns
 * the USER OPERATION hash, not the onchain transaction hash. Code that
 * looks a userOp hash up on chain finds nothing, concludes the transfer
 * was dropped, and — on the sweep path — sends it again.
 *
 * Making the kind part of the type means a caller cannot ignore the
 * distinction by accident. `compat/broadcast.ts` resolves it away for the
 * old call sites, which expect a transaction hash and should keep getting
 * one.
 */
export interface SendResult {
    hash: string;
    hashKind: 'transaction' | 'userOperation';
    chain: ChainKey;
    /**
     * `amount`, `tokenAddress` and `tokenDecimals` are THE REQUEST'S OWN
     * VALUES, not the provider's. They were documented as echoed; they are
     * not, and that mattered.
     *
     * Tatum's response carries a `metadata` block that would let us check it
     * read the request the way we meant — but it does not always send one.
     * Tron sends none at all: measured 2026-12-23 on a transfer that
     * SUCCEEDED and moved real USDT, so a missing block is not a failure
     * signal. The SDK's own type declares `metadata` non-optional, and that
     * is wrong.
     *
     * These therefore fall back to what we asked for, which means a provider
     * that DISAGREED with us is indistinguishable from one that never
     * answered — both show our own intent back to us. `rawAmount === null`
     * is the only way to tell the difference, so do not default it away.
     */
    amount: string;
    /** Base units AS THE PROVIDER REPORTED THEM, or null if it reported none. */
    rawAmount: string | null;
    tokenAddress: string;
    tokenDecimals: number;
    reference: string;
    /**
     * WHAT WE ASKED FOR, not what Tatum did. Computed as
     * `sponsorGas !== false && entry.sponsored` — our chain table and our
     * request, never the provider's answer, because the response carries no
     * sponsorship field at all.
     *
     * So `true` means "we requested sponsorship on a chain we believe is
     * sponsored". Whether a paymaster actually paid is visible only on chain:
     * the wallet's native balance not moving is the proof.
     *
     * It is worth trusting as intent. It was ALMOST read as confirmation.
     */
    sponsored: boolean;
    submittedAt: Date;
}

/**
 * A response means submitted, not confirmed — stated in the SDK docs and
 * true of both hash kinds.
 */
/**
 * `reverted` exists because a hash is not evidence the money moved.
 *
 * Measured twice on 2026-12-23. On TRON a transfer ran out of energy and
 * landed on chain as a FAILED transaction with a real hash — submitted
 * looked identical to sent. On an ERC-4337 chain the same gap is worse: a
 * user operation that reverts is still INCLUDED in a bundle transaction
 * that SUCCEEDS, because the bundler is paid either way. Checking the
 * bundle's receipt therefore reports success for a transfer that did not
 * happen.
 *
 * EntryPoint's UserOperationEvent carries a `success` flag that settles it,
 * and the first version of ChainReader's interface threw that flag away by
 * resolving a user operation to a bare hash.
 *
 * `reverted` is terminal: the operation is on chain and it failed. Do not
 * retry it on this reference — it consumed its nonce.
 */
export type ConfirmStatus = 'confirmed' | 'pending' | 'dropped' | 'reverted';

export interface ConfirmResult {
    status: ConfirmStatus;
    /** The real onchain hash once known, which differs from a userOp hash. */
    txHash?: string;
    attempts: number;
}

export interface SponsorshipChain {
    chain: ChainKey | string;
    allowanceLimit?: string;
    used?: string;
    /** VERIFIED: a string in the SDK types, not a number as documented. */
    transactionCount?: string;
    periodEndsAt?: string;
    /** Solana only; null elsewhere. */
    sponsorAddress?: string;
    sponsorBalance?: string | null;
    /** Present in the account's sponsorship response at all. */
    listed: boolean;
    /**
     * Listed AND carrying a non-zero allowance, so actually able to pay.
     * Listed with a zero allowance is the default on a fresh account and
     * sponsors nothing.
     */
    configured: boolean;
}
