import axios from "axios";
import config from "../config/env.config";
import prisma from '../config/prisma.client';
import logger from "../config/logger";
import { Queue } from 'bullmq'
import connection from '../config/redis.config';
import { tatumGet, tatumPost } from "../utils";
import { decrypt } from '../utils/encryption';
import chainService from "./chain.service";
import { CHAIN_CONFIG, getChainConfigByCurrency, getChainKey} from '../config/blockchain.config';


export interface SweepJobData {
  currencyId: string
  userId: string
  depositAddress: string
  derivationKey: number   // Wallet.derivationKey — unused for SOLANA (KEYPAIR chain, no HD index)
  amount: string
  chain: string           // ETHEREUM, BASE, ARB, SOLANA etc (internal format)
  contractAddress?: string
  depositTxId: string
  sweepLogId: string
}

const SWEEP_CHAINS = [
  'ETHEREUM', 'POLYGON', 'BSC', 'TRON',   // gas pump
  'BASE', 'ARBITRUM', 'OPTIMISM',         // nonce chain
  'SOLANA'                                // SPL, feePayer-subsidized
]


class SweepService{

    // One queue per chain — this is what gives us sequential nonces
    sweepQueues: Record<string, Queue<SweepJobData>> =
        Object.fromEntries(
            SWEEP_CHAINS.map((chain) => [
                chain,
                new Queue<SweepJobData>(`sweep-${chain}`, {
                    connection,
                    defaultJobOptions: {
                    attempts: 3,
                    backoff: { type: 'exponential', delay: 5000 },
                    removeOnComplete: { count: 100 },
                    removeOnFail: { count: 200 }
                    }
                })
            ])
    )

    getSweepQueue(chain: string): Queue<SweepJobData> {
        const queue = this.sweepQueues[chain]
        if (!queue) throw new Error(`No sweep queue for chain: ${chain}`)
        return queue
    }

    // Maps your internal chain key → Tatum's transfer endpoint prefix.
    // Not used for SOLANA — Solana SPL transfers always go through the
    // fixed /blockchain/token/transaction endpoint (see solanaSweep below),
    // never the /${endpoint}/transaction pattern the other chains use.
    public CHAIN_ENDPOINT_MAP: Record<string, string> = {
        ETHEREUM: 'ethereum',
        BASE:     'base',
        BSC:      'bsc',
        POLYGON:  'polygon',
        ARBITRUM: 'arb',
        OPTIMISM: 'optimism',
        TRON:     'tron'
    }


    async processSweepJob(job: any) {
        const {
            currencyId,
            // event.service.ts already sends this; it was simply never read.
            userId,
            depositAddress,
            derivationKey,
            amount,
            chain,
            contractAddress,
            sweepLogId
        }: SweepJobData = job.data

        console.log(`[SweepWorker:${chain}] Processing — ${amount} from ${depositAddress}`)

        const currency = await prisma.currency.findUnique({
            where: {id: currencyId}
        })

        if (!amount || parseFloat(amount) <= 0) {
            console.log(`[SweepWorker:${chain}] Skipping sweep — amount is 0 or invalid: ${amount}`)
            return 'skipped_zero_amount'
        }

        if (!currency) throw new Error(`Currency not found: ${currencyId}`)


        // Get chain config — this gives us mnemonic, endpoint, tokenMint etc
        const chainConfig = getChainConfigByCurrency(currency.chain as any, currency.ISO);

        // Update log to PROCESSING
        await prisma.sweepLog.update({
            where: { id: sweepLogId },
            data: { status: 'PROCESSING' }
        })

        let sweepTxId: string

        /**
         * ── A Smart Wallet sweeps a different way, so check first ────────
         *
         * The three branches below all rebuild a private key — from a
         * derivationKey, or through a gas-pump owner that pays atomically.
         * A Smart Wallet has no key to rebuild: it exists as two shares and
         * one of them never leaves Tatum. Routing one of these wallets into
         * those branches does not fail cleanly, it fails while holding a
         * deposit.
         *
         * The test is the ADDRESS, not a flag. A wallet whose depositAddress
         * is the user's Smart Wallet namespace address is a Smart Wallet
         * wallet, whatever SMARTWALLET_ENABLED happens to say right now —
         * which is what keeps a flag flip from stranding funds that were
         * deposited under the other setting.
         */
        const smart = await trySmartWalletSweep({
            userId, chain, currency, contractAddress, amount, depositAddress, sweepLogId,
        })
        if (smart.handled) {
            // Deferred sweeps are recorded by the helper and are NOT failures:
            // the deposit is credited and the funds are safe where they are.
            return smart.txId ?? null
        }

        if (chain === 'SOLANA') {
            // ── SOLANA — KEYPAIR chain, SPL token, feePayer-subsidized ───────
            // Neither gas-pump (custodial contract) nor nonce-chain (HD
            // derivation) apply here — see solanaSweep() for why.
            sweepTxId = await this.solanaSweep({
                currencyId,
                chainConfig,
                depositAddress,
                amount
            })
        } else if (chainService.GAS_PUMP_CHAINS.has(chain)) {
            // ── ETH / POLYGON / BSC / TRON — gas pump, master pays atomically ────────
            sweepTxId = await this.gasPumpSweep({
                chain,
                currencyId,
                chainConfig,
                depositAddress,
                amount,
                contractAddress
            })
        } else {
            // ── BASE / ARBITRUM / OPTIMISM — nonce chain ─────────────────────────────
            sweepTxId = await this.nonceChainSweep({
                chain,
                currencyId,
                ISO: currency.ISO,
                chainConfig,
                depositAddress,
                derivationKey,
                amount
            })
        }

        // Mark success
        await prisma.sweepLog.update({
            where: { id: sweepLogId },
            data: { status: 'SUCCESS', sweepTxId }
        })

        console.log(`[SweepWorker:${chain}] Sweep complete — txId: ${sweepTxId}`)
        return { sweepTxId }

    }


    async gasPumpSweep({
            chain,
            currencyId,
            chainConfig,
            depositAddress,
            amount,
            contractAddress
        }: {
            chain: string
            currencyId: string
            chainConfig: any
            depositAddress: string
            amount: string
            contractAddress?: string
        }) {

        const adminWallet = await prisma.wallet.findFirst({
            where: { userId: config.Admin_Id, currencyId },
            select: { id: true, derivationKey: true, depositAddress: true }
        })
        console.log('adminWallet',adminWallet)

        if (!adminWallet) throw new Error(`No admin wallet for chain: ${chain}`)
        const masterAddress = adminWallet.depositAddress
        if (!masterAddress) throw new Error(`No master address for chain: ${chain}`)

        const adminAddress = await prisma.virtualAccountAddress.findFirst({
            where: {
                address: adminWallet.depositAddress!,
                isActive: true
            },
            select: {
                index: true,
                xpub: true
            }
        });

        if (!adminAddress) throw new Error(`No virtual account address found for admin on ${chain}`);
        if (adminAddress.index === null || adminAddress.index === undefined) {
            throw new Error(`No derivation index found for admin wallet on ${chain}`);
        }

        const endpoint = this.CHAIN_ENDPOINT_MAP[chain]

        // Derive master private key
        const masterPrivRes = await tatumPost(`/${endpoint}/wallet/priv`, {
            mnemonic: chainConfig.mnemonic,
            index: adminAddress.index
        })
        console.log('masterPrivRes',masterPrivRes)
        const masterPrivateKey = masterPrivRes.key
        if (!masterPrivateKey) throw new Error(`Failed to derive master private key on ${chain}`)

        // Map chain to Tatum's chain param
        const chainParam: Record<string, string> = {
            ETHEREUM: 'ETH',
            POLYGON:  'MATIC',
            BSC:      'BSC',
            TRON:     'TRON'   // ← back in, correctly
        }

        const body: Record<string, any> = {
            chain:           chainParam[chain],
            custodialAddress: depositAddress,
            recipient:       masterAddress,
            contractType:    contractAddress ? 0 : 3,  // 0 = fungible token, 3 = native
            amount,
            fromPrivateKey:  masterPrivateKey
        }

        // Only include tokenAddress when transferring a token
        if (contractAddress) {
            body.tokenAddress = contractAddress
        }

        // TRON requires feeLimit — it's the max TRX willing to spend on energy
        // 100 TRX is the standard safe value for TRC-20 transfers
        if (chain === 'TRON') {
            body.feeLimit = 100
        }

        const res = await tatumPost('/blockchain/sc/custodial/transfer', body)
        return res.txId
    }


    // ── SOLANA SPL sweep ─────────────────────────────────────────────────
    //
    // Solana wallets are KEYPAIR type (see blockchain.config.ts) — the
    // private key was generated once and stored encrypted on
    // VirtualAccountAddress.encryptedPrivateKey at wallet-creation time.
    // There's no mnemonic/HD-index derivation here, unlike the EVM chains
    // above, so this doesn't call /wallet/priv at all.
    //
    // Solana also requires the SENDING address to hold native SOL to pay
    // the transaction fee. Rather than pre-funding every deposit address
    // (the EVM "gas top-up" pattern used in nonceChainSweep), Tatum's SPL
    // transfer endpoint accepts a separate feePayer — so the admin/master
    // wallet covers the fee directly and deposit addresses never need a
    // SOL balance at all.
    //
    // IMPORTANT — confirmed from Tatum's own schema: the `chain` field in
    // this request body must be the literal string "SOL", NOT "SOLANA".
    // Your internal CHAIN_CONFIG uses blockchain: 'SOLANA' — that's a
    // separate, internal vocabulary. Do not pass chainConfig.blockchain
    // directly into this payload; the mismatch would produce a 400 from
    // Tatum identical in spirit to the earlier CHAIN_CONFIG key bug.
    async solanaSweep({
        currencyId,
        chainConfig,
        depositAddress,
        amount,
    }: {
        currencyId: string
        chainConfig: any
        depositAddress: string
        amount: string
    }) {

        if (!chainConfig?.tokenMint) {
            throw new Error(`No tokenMint configured for this Solana currency — is this a native SOL sweep instead of SPL?`)
        }

        const adminWallet = await prisma.wallet.findFirst({
            where: { userId: config.Admin_Id, currencyId },
            select: { id: true, depositAddress: true }
        })

        console.log('adminWallet', adminWallet)

        if (!adminWallet?.depositAddress) {
            throw new Error(`No admin Solana wallet found for currency ${currencyId} — has the admin's ${chainConfig.tokenSymbol} wallet been created?`)
        }

        const [userAddress, masterAddress] = await Promise.all([
            prisma.virtualAccountAddress.findFirst({
                where: { address: depositAddress, isActive: true },
                select: { encryptedPrivateKey: true }
            }),
            prisma.virtualAccountAddress.findFirst({
                where: { address: adminWallet.depositAddress!, isActive: true },
                select: { encryptedPrivateKey: true }
            })
        ])

        if (!userAddress?.encryptedPrivateKey) {
            throw new Error(`No stored private key found for Solana deposit address ${depositAddress}`)
        }
        if (!masterAddress?.encryptedPrivateKey) {
            throw new Error(`No stored private key found for Solana admin address ${adminWallet.depositAddress}`)
        }

        const fromPrivateKey     = decrypt(userAddress.encryptedPrivateKey)
        const feePayerPrivateKey = decrypt(masterAddress.encryptedPrivateKey)

        const body = {
            chain: chainConfig.tatumChainParam ?? 'SOL', // was hardcoded 'SOL' literal
            from:               depositAddress,
            to:                 adminWallet.depositAddress,
            contractAddress:    chainConfig.tokenMint,
            amount,
            digits:             chainConfig.decimals ?? 6,
            fromPrivateKey,
            feePayer:           adminWallet.depositAddress,
            feePayerPrivateKey,
        }

        const res = await tatumPost('/blockchain/token/transaction', body)
        return res.txId
    }


    async nonceChainSweep({
        chain,
        ISO,
        currencyId,
        chainConfig,
        depositAddress,
        derivationKey,
        amount,
    }: {
        chain: string
        ISO: string
        currencyId: string
        chainConfig: any
        depositAddress: string
        derivationKey: number
        amount: string
    }) {

        const adminWallet = await prisma.wallet.findFirst({
            where: { userId: config.Admin_Id, currencyId },
            select: {
                id: true,
                derivationKey: true,
                depositAddress: true,
                currency: { select: { ISO: true } }
            }
        })

        console.log('adminWallet', adminWallet)

        if (!adminWallet) throw new Error(`No admin wallet for admin: ${config.Admin_Id}`)

        const endpoint = this.CHAIN_ENDPOINT_MAP[chain]
        if (!adminWallet.depositAddress) throw new Error(`No master address for chain: ${chain}`)


        const [userAddress, masterAddress] = await Promise.all([

            prisma.virtualAccountAddress.findFirst({
                where: {
                    address: depositAddress,
                    isActive: true
                },
                select: {
                    index: true,
                    xpub: true
                }
            }),

            prisma.virtualAccountAddress.findFirst({
                where: {
                    address: adminWallet.depositAddress!,
                    isActive: true
                },
                select: {
                    index: true,
                    xpub: true
                }
            })

        ])

        if (!masterAddress) throw new Error(`No virtual account address found for admin on ${chain}`);
        if (!userAddress) throw new Error(`No virtual account address found for user on ${chain}`);

        // ── Step A: derive private keys in parallel ──────────────────────────────
        const [userPrivRes, masterPrivRes] = await Promise.all([
            tatumPost(`/${endpoint}/wallet/priv`, {
                mnemonic: chainConfig.mnemonic,
                index: userAddress.index
            }),
            tatumPost(`/${endpoint}/wallet/priv`, {
                mnemonic: chainConfig.mnemonic,
                index: masterAddress.index
            })
        ])

        console.log('privatekeys fetch', userPrivRes, masterPrivRes)

        const userPrivateKey   = userPrivRes.key
        const masterPrivateKey = masterPrivRes.key

        if (!userPrivateKey)   throw new Error(`Failed to derive user private key for index ${derivationKey} on ${chain}`)
        if (!masterPrivateKey) throw new Error(`Failed to derive master private key on ${chain}`)

        // ── Step B: get nonces in parallel ───────────────────────────────────────
        const [userNonceRaw, masterNonceRaw] = await Promise.all([
            tatumGet(`/${endpoint}/transaction/count/${depositAddress}`),
            tatumGet(`/${endpoint}/transaction/count/${adminWallet.depositAddress}`)
        ])

        console.log('nonces', userNonceRaw, masterNonceRaw )

        // Safely extract — Tatum may return { nonce: N } or just N
        const userNonce   = typeof userNonceRaw   === 'number' ? userNonceRaw   : userNonceRaw?.nonce   ?? 0
        const masterNonce = typeof masterNonceRaw === 'number' ? masterNonceRaw : masterNonceRaw?.nonce ?? 0

        console.log(`[NonceChain:${chain}] userNonce: ${userNonce}, masterNonce: ${masterNonce}`)

        // ── Step C: check gas balance ────────────────────────────────────────────
        const gasPreloadAmount = process.env[`GAS_PRELOAD_${chain}`] || '0.0001'

        const balanceData = await tatumGet(`/${endpoint}/account/balance/${depositAddress}`)
        console.log('balanceData', balanceData )

        // Guard against unexpected response shapes
        const currentGas = parseFloat(
            balanceData?.balance ??
            balanceData?.ethereum?.balance ??
            '0'
        )
        const requiredGas = parseFloat(gasPreloadAmount)
        const needsTopUp  = currentGas < requiredGas * 0.3

        // ── Step D: Tx 1 — top up gas if needed ─────────────────────────────────
        if (needsTopUp) {
            console.log(`[NonceChain:${chain}] Gas low (${currentGas} ETH) — topping up`)

            const topUpRes = await tatumPost(`/${endpoint}/transaction`, {
                to:             depositAddress,
                amount:         gasPreloadAmount,
                currency:       chainService.getTatumCurrency(chain, 'ETH'),
                fromPrivateKey: masterPrivateKey,
                nonce:          masterNonce
            })

            console.log(`[NonceChain:${chain}] Gas top-up broadcast`)

            console.log(`[NonceChain:${chain}] Gas top-up broadcast — txId: ${topUpRes.txId}`)

            // Wait for top-up to confirm before sweeping
            await this.waitForConfirmation(topUpRes.txId, chain)

            console.log(`[NonceChain:${chain}] Gas top-up confirmed — proceeding to sweep`)

        }

        // ── Step E: Tx 2 — sweep tokens to master ───────────────────────────────
        const tatumCurrency = chainService.getTatumCurrency(chain, ISO)

        const res = await tatumPost(`/${endpoint}/transaction`, {
            to:             adminWallet.depositAddress!,
            amount,
            currency:       tatumCurrency,
            fromPrivateKey: userPrivateKey,
            nonce:          userNonce
        })

        console.log(`[NonceChain:${chain}] Sweep broadcast — txId: ${res.txId}`)
        return res.txId
    }

    private async waitForConfirmation(
        txId: string,
        chain: string,
        maxAttempts: number = 20,
        intervalMs: number = 3000
    ): Promise<void> {

        const endpoint = this.CHAIN_ENDPOINT_MAP[chain]

        console.log(`[NonceChain:${chain}] Waiting for tx ${txId} to confirm...`)

        for (let attempt = 1; attempt <= maxAttempts; attempt++) {

            try {
                const tx = await tatumGet(`/${endpoint}/transaction/${txId}`)

                // Transaction is confirmed when blockNumber is set
                if (tx?.blockNumber || tx?.blockHash) {
                    console.log(`[NonceChain:${chain}] Tx confirmed at block ${tx.blockNumber} (attempt ${attempt})`)
                    return
                }

            } catch (err) {
                // Transaction not found yet — still pending
                console.log(`[NonceChain:${chain}] Tx not yet confirmed (attempt ${attempt}/${maxAttempts})`)
            }

            // Wait before next check
            await new Promise(resolve => setTimeout(resolve, intervalMs))
        }

        throw new Error(
            `[NonceChain:${chain}] Top-up tx ${txId} did not confirm after ${maxAttempts} attempts. ` +
            `Check ${txId} on the explorer.`
        )
    }

    // Simple tx status check
    async isTxDropped(endpoint: string, txId: string): Promise<boolean> {
        try {
            const tx = await tatumGet(`/${endpoint}/transaction/${txId}`)
            return !tx || !tx.blockNumber
        } catch {
            return true  // not found = dropped
        }
    }

    async transferFromMaster({
        chain,
        currencyId,
        toAddress,
        amount,
        ISO
    }: {
        chain: string
        currencyId: string
        toAddress: string
        amount: string
        ISO: string
    }): Promise<string> {

        // NOTE: this method assumes an HD chain (mnemonic + derivation
        // index) throughout. It has NOT been extended for SOLANA — calling
        // it with chain: 'SOLANA' will fail at chainConfig.mnemonic (which
        // is undefined for KEYPAIR chains). If master-initiated Solana
        // transfers are needed outside the sweep flow, this needs the same
        // KEYPAIR treatment as solanaSweep() above, not addressed here
        // since it wasn't part of what was asked.

        const [adminWallet, currency] = await Promise.all([
            prisma.wallet.findFirst({
                where: { userId: config.Admin_Id, currencyId },
                select: {
                    id:             true,
                    derivationKey:  true,
                    depositAddress: true
                }
            }),

            prisma.currency.findUnique({
                where:{
                    id:currencyId
                }
            })
            
        ])

        console.log('adminWallet',adminWallet)

        if (!adminWallet?.depositAddress || adminWallet.derivationKey === null) {
            throw new Error(`No admin wallet for chain: ${chain}`)
        }

        if(!currency){
            throw new Error(`currency not found : ${chain}`)
        }

        const adminAddress = await prisma.virtualAccountAddress.findFirst({
            where: {
                address: adminWallet.depositAddress!,
                isActive: true
            },
            select: {
                index: true,
                xpub: true
            }
        });

        if (!adminAddress) throw new Error(`No virtual account address found for admin on ${chain}`);
        if (adminAddress.index === null || adminAddress.index === undefined) {
            throw new Error(`No derivation index found for admin wallet on ${chain}`);
        }

        const endpoint = this.CHAIN_ENDPOINT_MAP[chain]

        const chainConfig = chainService.getChainConfig(
            currency.ISO as 'USDC' | 'USDT',
            currency.chain as any
        )

        // Derive master private key
        const masterPrivRes = await tatumPost(`/${endpoint}/wallet/priv`, {
            mnemonic: chainConfig.mnemonic,
            index:    adminAddress.index
        })

        const masterPrivateKey = masterPrivRes.key
        if (!masterPrivateKey) throw new Error(`Failed to derive master private key on ${chain}`)

        // Get master nonce
        const masterNonceRaw = await tatumGet(
            `/${endpoint}/transaction/count/${adminWallet.depositAddress}`
        )
        const masterNonce = typeof masterNonceRaw === 'number'
            ? masterNonceRaw
            : masterNonceRaw?.nonce ?? 0

        // Get currency to send
        const tatumCurrency = chainService.getTatumCurrency(chain, ISO)

        // Broadcast transfer
        const res = await tatumPost(`/${endpoint}/transaction`, {
            to:             toAddress,
            amount,
            currency:       tatumCurrency,
            fromPrivateKey: masterPrivateKey,
            nonce:          masterNonce
        })

        console.log(`[MasterTransfer:${chain}] Sent ${amount} ${ISO} to ${toAddress} — txId: ${res.txId}`)
        return res.txId
    }

   


}

const sweepService = new SweepService()
export default sweepService
/**
 * Sweep a Smart Wallet into the treasury, or say why it cannot be.
 *
 * Returns `handled: false` when this wallet is NOT a Smart Wallet, so the
 * legacy branches run exactly as before. That is the only safe default: the
 * old sweeps know how to fail, and a wallet they cannot sign for should
 * never reach them.
 */
async function trySmartWalletSweep(args: {
    userId: string;
    chain: string;
    currency: { id: string; ISO: string; chain: string | null };
    contractAddress?: string | null;
    amount: string;
    depositAddress: string;
    sweepLogId: string;
}): Promise<{ handled: boolean; txId?: string | null }> {
    const { userId, chain, currency, contractAddress, amount, depositAddress, sweepLogId } = args;

    const { smartWalletStack } = await import('../smartwallet');
    const { smartWalletSweeper } = await import('../smartwallet/compat/sweep');
    const { namespaceFor, isSmartWalletChain } = await import('../smartwallet/config/chains');

    if (!isSmartWalletChain(chain)) return { handled: false };

    let stack;
    try {
        stack = await smartWalletStack();
    } catch (err) {
        /**
         * The stack not building is NOT a reason to fall through to the
         * legacy sweep. If this wallet is a Smart Wallet, the legacy path
         * cannot sign for it, and letting it try turns a recoverable
         * configuration fault into a failed sweep holding a deposit.
         *
         * Most likely cause: KMS is unreachable on this host.
         */
        logger.error('[sweep] Smart Wallet stack unavailable', {
            userId, chain, error: (err as Error)?.message,
        });
        await prisma.sweepLog.update({
            where: { id: sweepLogId },
            data: { status: 'FAILED', error: 'Smart Wallet stack unavailable (KMS?)' },
        }).catch(() => {});
        return { handled: true, txId: null };
    }

    const record = await stack.clients.get(userId);
    if (!record || record.state !== 'READY') return { handled: false };

    // The ADDRESS decides, not a flag. See the note at the call site.
    const ns = namespaceFor(chain as never);
    const expected = record.addresses?.[ns];
    if (!expected || expected.toLowerCase() !== String(depositAddress).toLowerCase()) {
        return { handled: false };
    }

    /**
     * The treasury is the ADMIN WALLET FOR THIS CURRENCY.
     *
     * Filtered by currencyId, unlike event.service.ts:476, which looks the
     * admin wallet up by userId alone and takes whatever row comes back
     * first — on a bad day that is a Tron address receiving a Base sweep.
     */
    const adminWallet = await prisma.wallet.findFirst({
        where: { userId: config.Admin_Id, currencyId: currency.id },
        select: { depositAddress: true },
    });


    const sweeper = smartWalletSweeper({
        // Passed straight through, sponsorGas included — the sweeper decides
        // whether to set it, and this adapter must not quietly drop it.
        send: (r) => stack.sender.sendAsset(r as never),
    });

    try {
        const outcome = await sweeper.sweep({
            userId,
            chain,
            // The job already carries the contract. Re-deriving it from
            // CHAIN_CONFIG here would be a second source for the same fact,
            // and the failure mode of the two disagreeing is a sweep that
            // moves the wrong asset.
            token: contractAddress || 'NATIVE',
            amount,
            treasury: adminWallet?.depositAddress ?? '',
            // The sweep log id, so a BullMQ retry reuses it and the sender
            // refuses the second attempt as a duplicate rather than sweeping
            // twice.
            reference: `sweep-${sweepLogId}`,
        });

        if (!outcome.swept && outcome.deferred?.code === 'GAS_NOT_SPONSORED') {
            /**
             * Fund the wallet, then sweep.
             *
             * Tatum does not sponsor Tron, so the wallet must hold TRX of its
             * own before it can send anything — a USDT transfer burns about
             * 6.7 TRX of the SENDER's balance (measured: 6.7735 against a
             * 7.2321 fee limit). A wallet that has only ever received USDT
             * has none.
             *
             * This is the gas pump's job, reinvented deliberately rather than
             * revived: the same shape as nonceChainSweep's gas top-up, but
             * paying a Smart Wallet instead of an HD one.
             */
            const funded = await fundNativeForSweep({ userId, chain, toAddress: depositAddress });
            if (!funded.ok) {
                await prisma.sweepLog.update({
                    where: { id: sweepLogId },
                    data: { status: 'DEFERRED', error: funded.reason },
                }).catch(() => {});
                logger.warn('[sweep] deferred — could not fund gas', { userId, chain, reason: funded.reason });
                return { handled: true, txId: null };
            }

            /**
             * Sponsorship is off for this chain, so tell the sender not to
             * ask for it — the wallet is paying, and it now can.
             */
            const retry = await sweeper.sweep({
                userId, chain, token: contractAddress || 'NATIVE', amount,
                treasury: adminWallet?.depositAddress ?? '',
                reference: `sweep-${sweepLogId}`,
                gasFunded: true,
            });
            if (retry.swept) {
                await prisma.sweepLog.update({
                    where: { id: sweepLogId },
                    data: { status: 'SUCCESS', sweepTxId: retry.result?.hash ?? null },
                }).catch(() => {});
                return { handled: true, txId: retry.result?.hash ?? null };
            }
            outcome.deferred = retry.deferred ?? outcome.deferred;
        }

        if (!outcome.swept) {
            await prisma.sweepLog.update({
                where: { id: sweepLogId },
                data: {
                    status: 'DEFERRED',
                    error: outcome.deferred?.reason ?? 'deferred',
                },
            }).catch(() => {});
            logger.warn('[sweep] deferred', {
                userId, chain, code: outcome.deferred?.code,
            });
            return { handled: true, txId: null };
        }

        await prisma.sweepLog.update({
            where: { id: sweepLogId },
            // SUCCESS, not COMPLETED — the vocabulary the rest of this file
            // and the schema comment already use. A second spelling for the
            // same state is how a status filter starts missing rows.
            data: { status: 'SUCCESS', sweepTxId: outcome.result?.hash ?? null },
        }).catch(() => {});

        return { handled: true, txId: outcome.result?.hash ?? null };
    } catch (err) {
        await prisma.sweepLog.update({
            where: { id: sweepLogId },
            data: { status: 'FAILED', error: (err as Error)?.message?.slice(0, 500) },
        }).catch(() => {});
        throw err;
    }
}

/**
 * Put enough native coin in a wallet for it to pay its own fee.
 *
 * Only reached for a chain Tatum does not sponsor, which today means Tron
 * alone. The amount is measured, not guessed: a USDT transfer on Tron
 * consumed 6.7735 TRX against a fee limit of 7.2321 that Tatum sets and
 * SendAssetsBody cannot override. So anything under ~8 TRX cannot send, and
 * 10 covers it with margin.
 *
 * ⚠️ That 7.2321 ceiling is sized for a recipient that ALREADY HOLDS the
 *    token. A first-time recipient allocates storage and needs roughly
 *    double — more than Tatum's own limit allows. The treasury is the
 *    destination here and it holds USDT by definition, so sweeps land in the
 *    cheap case; a user WITHDRAWING to a fresh address does not, and that is
 *    still an open problem.
 */
async function fundNativeForSweep(args: {
    userId: string;
    chain: string;
    toAddress: string;
}): Promise<{ ok: boolean; reason: string }> {
    const { chain, toAddress } = args;

    const { chainEntry } = await import('../smartwallet/config/chains');
    const native = chainEntry(chain as never).nativeToken;

    const required = parseFloat(process.env[`GAS_PRELOAD_${chain}`] || '10');
    // Skip funding when it already has enough for one transfer. Re-funding a
    // wallet that still holds change from the last sweep is treasury spent
    // on nothing.
    const floor = required * 0.8;

    const chainConfig = getChainConfigByCurrency(chain as any, native);
    const endpoint = chainConfig?.tatumEndpoint;
    if (!endpoint) {
        return { ok: false, reason: `No Tatum endpoint configured for ${chain}` };
    }

    const readBalanceAt = async (addr: string): Promise<number> => {
        try {
            // Tatum's shapes differ per chain and have moved before, so every
            // candidate is tried rather than one assumed. An unreadable
            // balance returns NaN and is treated as unknown, not as zero —
            // zero would fund a wallet that may already be funded.
            const data = await tatumGet(`${endpoint.replace('/address', '')}/account/${addr}`);
            const raw = data?.balance ?? data?.trx ?? data?.available ?? null;
            if (raw === null || raw === undefined) return NaN;
            const n = parseFloat(String(raw));
            // Tron reports SUN in some responses: 1 TRX = 1e6 SUN. A value
            // that large is not a TRX balance.
            return n > 1e5 ? n / 1e6 : n;
        } catch {
            return NaN;
        }
    };

    const readBalance = () => readBalanceAt(toAddress);

    const before = await readBalance();
    if (Number.isFinite(before) && before >= floor) {
        return { ok: true, reason: `already holds ${before} ${native}` };
    }

    /**
     * How much gas is left, before spending some of it.
     *
     * The reserve sits at the treasury's namespace address with no row and no
     * ledger entry, so nothing else in the system would ever mention it
     * running low — sweeps would just start failing, one user at a time, with
     * a provider error that names no cause.
     *
     * Checked HERE rather than on a schedule because this is the moment the
     * answer matters and the moment it changes. Reported in sweeps remaining,
     * not coins, because that is the number you can act on.
     */
    try {
        const { gasReserve, blocksSweep } = await import('../smartwallet/ops/gas-reserve');
        const { smartWalletStack } = await import('../smartwallet');
        const stack = await smartWalletStack();
        const record = await stack.clients.get(config.Admin_Id);
        const { namespaceFor } = await import('../smartwallet/config/chains');
        const treasuryAddress = record?.addresses?.[namespaceFor(chain as never)];

        if (treasuryAddress) {
            const reserve = gasReserve({
                chain: chain as never,
                address: treasuryAddress,
                // null, not NaN: gas-reserve treats null as UNREADABLE and
                // refuses to call it empty. Passing NaN through would reach
                // the same branch, but only by accident.
                balance: await readBalanceAt(treasuryAddress)
                    .then((b) => (Number.isFinite(b) ? b : null)),
                perSweep: required,
            });

            if (reserve.status === 'ok') {
                logger.info('Treasury gas reserve', reserve);
            } else {
                // warn, not info: these are the ones somebody has to see.
                logger.warn(`Treasury gas reserve: ${reserve.summary}`, reserve);
            }

            /**
             * Only `empty` refuses. A critical reserve still covers the
             * transfer being asked for, and blocking it would strand a user's
             * funds to protect a threshold. An unreadable balance proceeds
             * too — the send tests the money better than a failed read does.
             */
            if (blocksSweep(reserve)) {
                return {
                    ok: false,
                    reason:
                        `The treasury has no ${native} left on ${chain} (${treasuryAddress}). ` +
                        `Fund it, then retry — nothing was sent.`,
                };
            }
        }
    } catch (err) {
        // Never let the WATCHING of the reserve stop the SPENDING of it.
        logger.warn('Could not read the treasury gas reserve', {
            chain,
            error: (err as Error)?.message?.slice(0, 200),
        });
    }

    /**
     * Which signer? Ask a wallet row, not the feature flag.
     *
     * The treasury moved to Smart Wallets on 2026-12-28, but wallets created
     * BEFORE that are still HD and still hold funds. Reading
     * SMARTWALLET_ENABLED here would mis-sign for those: the flag says what
     * new wallets get, not what a given row is.
     *
     * ANY treasury wallet on this chain answers the question, which is the
     * point of what follows. Under Smart Wallets every currency on a chain
     * shares one namespace address, so the USDT row and a TRX row would be
     * the same address and the same key — there is nothing a native row could
     * tell us that a token row cannot.
     */
    const { isSmartWallet } = await import('../smartwallet/compat/wallet-kind');

    const anyTreasuryOnChain = await prisma.wallet.findFirst({
        where: { userId: config.Admin_Id, currency: { chain } },
        select: { derivationKey: true },
    });
    if (!anyTreasuryOnChain) {
        return { ok: false, reason: `The treasury has no wallet at all on ${chain}. Create one, then retry.` };
    }

    const treasuryIsHd = !isSmartWallet(anyTreasuryOnChain);

    /**
     * ── Under Smart Wallets there is NO ${native} row, deliberately ──
     *
     * sendAsset() keys on userId + chain and asks the SDK to sign. It needs
     * no Wallet row to find an address, and no Currency row either: the asset
     * is just `token: 'NATIVE'`.
     *
     * So the TRX stays hidden — it sits at the treasury's Tron namespace
     * address, beside the USDT, with no wallet row, no virtual account and no
     * balance to reconcile. That is the right shape for it: gas is an
     * operating expense, not an asset held on anyone's behalf, and a row
     * would invite it onto a balance sheet where it does not belong.
     *
     * The consequence, stated so nobody discovers it in a reconciliation:
     * TRX spent on gas appears in NO ledger. To see what it costs, read the
     * address on-chain.
     *
     * The HD path still needs both rows, because it finds its key by
     * derivation index off a wallet row. Those lookups therefore live inside
     * that branch, not above it.
     */
    try {
        if (treasuryIsHd) {
            const nativeCurrency = await prisma.currency.findFirst({
                where: { ISO: native, chain },
                select: { id: true },
            });
            if (!nativeCurrency) {
                return { ok: false, reason: `No ${native} currency row, which the HD treasury needs to find its sending wallet` };
            }

            const treasury = await prisma.wallet.findFirst({
                where: { userId: config.Admin_Id, currencyId: nativeCurrency.id },
                select: { id: true },
            });
            if (!treasury) {
                return { ok: false, reason: `The HD treasury has no ${native} wallet on ${chain}. Create it, then retry.` };
            }

            await sweepService.transferFromMaster({
                chain,
                currencyId: nativeCurrency.id,
                toAddress,
                amount: String(required),
                ISO: native,
            });
        } else {
            const { smartWalletStack } = await import('../smartwallet');
            const stack = await smartWalletStack();
            /**
             * `reference` is ours, not Tatum's: SendAssetsBody carries no
             * idempotency key, so a retried sweep would fund twice. Keyed on
             * the recipient and the round amount, which is what makes a
             * repeat of THIS funding a duplicate.
             */
            await stack.sender.sendAsset({
                userId: config.Admin_Id,
                chain: chain as never,
                to: toAddress,
                token: 'NATIVE',
                amount: String(required),
                reference: `gasfund:${chain}:${toAddress}:${required}`,
            });
        }
    } catch (err) {
        return { ok: false, reason: `Could not send ${native}: ${(err as Error)?.message?.slice(0, 200)}` };
    }

    /**
     * Wait for it to actually arrive.
     *
     * Sending is not holding. Tron blocks are about three seconds, so a
     * handful of polls covers it — and sweeping before the TRX lands fails
     * for exactly the reason we just spent treasury avoiding.
     */
    for (let i = 0; i < 8; i += 1) {
        await new Promise((r) => setTimeout(r, 4000));
        const now = await readBalance();
        if (Number.isFinite(now) && now >= floor) {
            return { ok: true, reason: `funded ${required} ${native}` };
        }
    }

    return {
        ok: false,
        reason:
            `Sent ${required} ${native} but it had not arrived after 32s. The transfer may ` +
            'still land — retry this sweep rather than sending more.',
    };
}
