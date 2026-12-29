import { Request, Response } from 'express';
import prisma from '../config/prisma.client';
import config from '../config/env.config';
import { Wallet } from '@prisma/client';
import axios, { AxiosInstance } from "axios";
import Decimal from 'decimal.js';
// import {Currency,walletType} from '@prisma/client';
// import { currency as baseCurrency } from '../globals';
import { hasSufficientBalance } from '../utils';
import walletService from './wallet.service';
import TransferfeeService from './transferfee.service';
import transferfeeService from './transferfee.service';
import notificationService from './notification.service';
import { NotificationType } from '@prisma/client';
import logger from '../config/logger';
import chainService from './chain.service';
import { DecimalUtil } from './decimal.util';
import gaspumpService from './gaspump.service';
import virtualAccountService from './virtualAccount.service';
import { CHAIN_CONFIG, getChainConfigByCurrency, getChainKey} from '../config/blockchain.config';
import chaingatewayService from './chaingateway.service';
import moralisService from './moralis.service';
import { smartWalletStack, smartWalletsEnabled } from '../smartwallet';
import { requireTreasuryWallet } from './treasury';



    interface ChainConfig {
    tatumCurrency: string;
    tatumEndpoint: string;
    webhookChain: string;
    displayName: string;
    mnemonic: string;
    xpub: string;
    }

    interface TransferPayload {
    userId: string;
    walletId: string;
    address: string;
    amount: string;
    index?: number;
    }

    interface WalletCreationResult {
        id: string;
        depositAddress: string;
        subscriptionId: string;
        derivationKey: number;
    }

    type AllSupportedChains = 'ETHEREUM' | 'TRON' | 'BASE' | 'BSC' | 'ARBITRUM' | 'OPTIMISM' | 'POLYGON' | 'SOLANA';
    type StablecoinType = 'USDC' | 'USDT';
    const BLOCKCHAIN_DECIMALS = 8;

    const tatumAxios = axios.create({
        baseURL: 'https://api.tatum.io/v3',
        headers: {
            'x-api-key': config.TATUM_LIVE_KEY,
            'Content-Type': 'application/json'
        }
    });

    const tatumAxiosV4 = axios.create({
        baseURL: 'https://api.tatum.io/v4',
        headers: {
            'x-api-key': config.TATUM_LIVE_KEY,
            'Content-Type': 'application/json'
        }
    });

class stableCoinService
{
    /**
     * Chains known to reject `conditions` / `templateId` / `finality` on a
     * subscription. Learned at runtime from Tatum's own 400 rather than
     * maintained by hand — see subscribeAddress. Per process, so a restart
     * re-learns it, which is the point: Tatum can change the answer.
     */
    private static chainsWithoutAdvancedAttrs = new Set<string>();

    private tatumAxios: AxiosInstance;
    private tatumAxiosV4: AxiosInstance;

    constructor() {
        this.tatumAxios = axios.create({
            baseURL: 'https://api.tatum.io/v3',
            headers: {
                'x-api-key': config.TATUM_LIVE_KEY,
                'Content-Type': 'application/json'
            }
        });

        this.tatumAxiosV4 = axios.create({
            baseURL: 'https://api.tatum.io/v4',
            headers: {
                'x-api-key': config.TATUM_LIVE_KEY,
                'Content-Type': 'application/json'
            }
        });
    }

    // ============================================
    // CORE WALLET OPERATIONS
    // ============================================

    private roundForBlockchain(amount: Decimal | string | number): string {
            const amountDecimal = new Decimal(amount);
            return amountDecimal.toDecimalPlaces(BLOCKCHAIN_DECIMALS, Decimal.ROUND_DOWN).toString();
        }

    private async generateAddress(accountId: string) {
        try {
            const response = await this.tatumAxios.post(`/offchain/account/${accountId}/address`);
            const result = response.data;
            return result

        } catch (error) {
        logger.error('Failed to generate address:', error);
          throw new Error('Failed to generate deposit address');
        }
    }

    // private async subscribeAddress(payload: { 
    //     address: string; 
    //     chain: string; 
    //     contractAddress?: string 
    // }) {
    //     try {
    //         const attr: any = {
    //             address: payload.address,
    //             chain:   payload.chain,
    //             url:     `https://api-dev.vyre.africa/api/v1/webhook/tatum`
    //         };

    //         // Only add conditions for token transfers with a known contract
    //         if (payload.contractAddress) {
    //             attr.conditions = [
    //                 {
    //                     field:    'contractAddress',
    //                     operator: '==',
    //                     value:    payload.contractAddress  // e.g. USDC contract on Base
    //                 },
    //                 {
    //                     field:    'value',
    //                     operator: '>=',
    //                     value:    '1000000'  // minimum 1 USDC (6 decimals)
    //                 }
    //             ];
    //         }

    //         const data = {
    //             type: 'INCOMING_FUNGIBLE_TX',
    //             attr
    //         };

    //         const response = await this.tatumAxiosV4.post('/subscription', data);
    //         return response.data;

    //     } catch (error) {
    //         logger.error('Failed to subscribe address:', error);
    //         throw new Error('Failed to subscribe to address events');
    //     }
    // }


    // ============================================
    // UNIFIED WALLET CREATION
    // ============================================


    private async subscribeAddress(payload: {
        address:          string;
        chain:            string;
        blockchain:       string;  // ← internal chain key e.g 'ETH', 'BASE'
        contractAddress?: string
    }) {
        const { address, chain, blockchain, contractAddress } = payload;

        const [tatumResult, moralisResult] = await Promise.allSettled([

            // ── Tatum (primary) ───────────────────────────────────
            (async () => {
                const attr: any = {
                    address,
                    chain,
                    url: process.env.TATUM_WEBHOOK_URL ?? 
                        'https://api-dev.vyre.africa/api/v1/webhook/tatum'
                };

                if (contractAddress && chain !== 'solana-mainnet') {
                    attr.conditions = [
                        {
                            field:    'contractAddress',
                            operator: '==',
                            value:    contractAddress
                        },
                        {
                            field:    'value',
                            operator: '>=',
                            value:    '1'
                        }
                        
                    ];
                }

                if (blockchain === 'TRON') {
                    attr.templateId = 'enriched';
                }

                /**
                 * `conditions` and `templateId` are not supported on every
                 * chain, and Tatum says so only by rejecting the request:
                 *
                 *   400 Subscription type INCOMING_FUNGIBLE_TX with
                 *   'finality', 'conditions' or 'templateId' is not
                 *   supported for arb-one-mainnet.
                 *
                 * base-mainnet accepts them; arb-one-mainnet does not. Which
                 * of the rest do is undocumented and can change, so the list
                 * is DISCOVERED rather than hardcoded: try with them, and on
                 * that specific rejection retry without. The answer is
                 * remembered per chain for the life of the process, so the
                 * extra round trip happens once.
                 *
                 * Dropping them is safe, not a compromise. The condition was
                 * `contractAddress == <token>`, and without it the webhook
                 * receives every fungible transfer to the address — but each
                 * wallet has its OWN subscription id, the handler resolves
                 * the wallet by that id, and validateContract() then rejects
                 * any token that is not the one that wallet holds. The
                 * filtering moves from Tatum to us; it does not disappear.
                 *
                 * What it does cost is credits: Tatum charges per
                 * notification sent, so an unfiltered subscription pays for
                 * spam-token transfers too. Worth revisiting if the bill
                 * shows it.
                 */
                const post = (body: any) =>
                    this.tatumAxiosV4.post('/subscription', body);

                const advancedKeys = ['conditions', 'templateId', 'finality'];
                const stripAdvanced = (a: any) => {
                    const copy = { ...a };
                    for (const k of advancedKeys) delete copy[k];
                    return copy;
                };

                /**
                 * Tatum allows ONE subscription per address per chain.
                 *
                 * Its uniqueness key uses the chain's NATIVE currency, not
                 * the token — the refusal reads "currency ETH_BASE", never
                 * USDC — so a second subscription for the same address on
                 * the same chain is refused however the token differs:
                 *
                 *   403 subscription.exists.on.address-and-currency
                 *   ...address 0xe97a…, currency ETH_BASE and url … already
                 *   exists (6b323a3ad76e3d5b55f847f3).
                 *
                 * This could not happen under HD, where every wallet had its
                 * own address and so its own subscription. Smart Wallets
                 * pool ONE address across all six EVM chains, so the first
                 * token on a chain subscribes and every other token on that
                 * chain is refused. The 2026-12-28 11:51 run showed it
                 * precisely: exactly one wallet per chain succeeded.
                 *
                 * The existing subscription already covers this address on
                 * this chain for every token, so the refusal is not an error
                 * — it is Tatum saying the work is done. The id is in the
                 * message, and we adopt it.
                 *
                 * The consequence lives in event.service: wallets now SHARE
                 * a subscriptionId, so the webhook cannot identify a wallet
                 * by it any more.
                 */
                const adoptExisting = (err: any): string | null => {
                    if (err?.response?.status !== 403) return null;
                    const body = err?.response?.data;
                    if (body?.errorCode !== 'subscription.exists.on.address-and-currency') return null;
                    /**
                     * The id is USUALLY in the message, in parentheses —
                     * but not always. Measured 2026-12-28: four chains
                     * returned "already exists (6b323f51…)" and
                     * polygon-mainnet returned "already exists." with no id
                     * at all. Same errorCode, same situation, different
                     * message.
                     *
                     * So a missing id here is not a failure; it just means
                     * asking Tatum directly instead. Returning '' says
                     * "already exists, id unknown" — distinct from null,
                     * which means this was not an already-exists refusal.
                     */
                    const found = /already exists \(([a-zA-Z0-9]{8,})\)/.exec(String(body?.message ?? ''));
                    return found ? found[1] : '';
                };

                /**
                 * Ask Tatum which subscription already covers this address
                 * on this chain.
                 *
                 * Needed because the refusal does not always name it. Pages
                 * through the account's subscriptions and matches on address
                 * — case-insensitively, since Tatum lowercases EVM addresses
                 * — and chain.
                 */
                const findExisting = async (): Promise<string | null> => {
                    const wanted = address.toLowerCase();
                    const pageSize = 50;
                    for (let offset = 0; offset < 500; offset += pageSize) {
                        const { data } = await this.tatumAxiosV4.get('/subscription', {
                            params: { pageSize, offset },
                        });
                        const page: any[] = Array.isArray(data) ? data : (data?.data ?? []);
                        const hit = page.find((sub) =>
                            sub?.type === 'INCOMING_FUNGIBLE_TX' &&
                            String(sub?.attr?.address ?? '').toLowerCase() === wanted &&
                            sub?.attr?.chain === chain);
                        if (hit?.id) return hit.id;
                        if (page.length < pageSize) break;
                    }
                    return null;
                };

                /** One POST, with every refusal handled. */
                const send = async (body: any): Promise<any> => {
                    try {
                        const response = await post(body);
                        return response.data;
                    } catch (err: any) {
                        const existing = adoptExisting(err);
                        if (existing === null) throw err;   // not an already-exists refusal

                        // '' means it exists but the message did not say which.
                        const id = existing || await findExisting();
                        if (!id) {
                            throw new Error(
                                `Tatum reports a subscription already covering ${address} on ${chain}, ` +
                                'but it is not in the message and could not be found by listing them. ' +
                                'Without its id this wallet would receive no deposits, so refusing ' +
                                'rather than storing an empty one.',
                            );
                        }
                        logger.info('Reusing the subscription already covering this address', {
                            chain, address, subscriptionId: id,
                            source: existing ? 'error message' : 'subscription list',
                        });
                        return { id, reused: true };
                    }
                };

                const full = { type: 'INCOMING_FUNGIBLE_TX', attr };
                const plain = { type: 'INCOMING_FUNGIBLE_TX', attr: stripAdvanced(attr) };

                if (stableCoinService.chainsWithoutAdvancedAttrs.has(chain)) {
                    return await send(plain);
                }

                try {
                    return await send(full);
                } catch (err: any) {
                    const body = err?.response?.data;
                    const text = typeof body === 'string' ? body : JSON.stringify(body ?? '');
                    /**
                     * Two refusal shapes, measured, for the same cause:
                     *
                     *   arb-one-mainnet
                     *     "...with 'finality', 'conditions' or 'templateId'
                     *      is not supported for arb-one-mainnet."
                     *
                     *   tron-mainnet
                     *     errorCode validation.failed
                     *     data: ["attr.property templateId should not exist"]
                     *
                     * The first version required "not supported for", so
                     * Tron threw instead of retrying. Rather than collect
                     * phrasings, the rule is now the thing they have in
                     * common: a 400 that NAMES one of the advanced keys is a
                     * 400 about that key, so drop them and try again.
                     *
                     * A 400 that mentions one for some other reason just
                     * retries once and fails with its real error, which is
                     * the same outcome as not retrying.
                     */
                    const advancedUnsupported =
                        err?.response?.status === 400 &&
                        advancedKeys.some((k) => text.includes(k));

                    if (!advancedUnsupported) throw err;

                    stableCoinService.chainsWithoutAdvancedAttrs.add(chain);
                    logger.info('Chain rejects advanced subscription attrs; retrying without', {
                        chain,
                        dropped: advancedKeys.filter((k) => k in attr),
                        note: 'Filtering falls to validateContract() in the webhook handler.',
                    });

                    return await send(plain);
                }
            })(),

            // ── Moralis (backup) ──────────────────────────────────
            moralisService.addAddress(address, blockchain)
        ]);

        if (tatumResult.status === 'fulfilled') {
            logger.info('Tatum subscription created', {
                address,
                subscriptionId: tatumResult.value?.id
            });
        } else {
            /**
             * `message` alone is "Request failed with status code 400",
             * which names no cause. Tatum puts the reason in the response
             * BODY, and discarding it cost a morning: ten wallets failed and
             * the only word for it was "400".
             */
            logger.warn('Tatum subscription failed', {
                address,
                blockchain,
                error: tatumResult.reason?.message,
                status: tatumResult.reason?.response?.status,
                body: tatumResult.reason?.response?.data,
            });
        }

        if (moralisResult.status === 'fulfilled') {
            logger.info('Moralis subscription created', { address });
        } else {
            logger.warn('Moralis subscription failed (non-fatal)', {
                address,
                error: moralisResult.reason?.message
            });
        }

        // Tatum failure is fatal — it's the primary subscription
        if (tatumResult.status === 'rejected') {
            // Carry the provider's own words up with the throw. Whatever
            // catches this logs a message, not a response object.
            const reason: any = tatumResult.reason;
            const body = reason?.response?.data;
            const detail = body
                ? ` — ${typeof body === 'string' ? body : JSON.stringify(body)}`.slice(0, 500)
                : '';
            throw new Error(
                `Failed to subscribe address ${address} on ${blockchain}: ` +
                `${reason?.message}${detail}`,
            );
        }

        return tatumResult.value;
    }


    async createWallet(
        stablecoin: StablecoinType,
        chain: AllSupportedChains,
        userId: string,
        currencyId: string
    ): Promise<Wallet> {

        let wallet: any = null;
        const isAdminWallet = userId === config.Admin_Id;

        try {
            // ── 1. Validate chain support ────────────────────────────
            const chainConfig = getChainConfigByCurrency(chain, stablecoin);
            if (!chainConfig) throw new Error(`Unsupported chain: ${chain} for ${stablecoin}`);

            const chainKey = getChainKey(chainConfig.blockchain, chainConfig.currency);
            if (!chainKey) throw new Error(`No chain key found for ${chainConfig.blockchain}/${chainConfig.currency}`);

            logger.info(`Creating ${stablecoin} wallet on ${chain}`, { userId, currencyId, isAdminWallet });

            // ── 2. Create virtual account (ledger) ───────────────────
            const account = await virtualAccountService.createAccount({
                userId,
                currency: chainConfig.currency,
                type: 'STANDARD',
                label: chainConfig.tokenSymbol,
                blockchain: chainConfig.blockchain
            });

            console.log(` 1 Virtual account created for ${stablecoin} on ${chain}:`, account);

            // ── 3. Create wallet record in DB ────────────────────────
            wallet = await prisma.wallet.create({
                data: {
                    id:                 account.id,
                    Tatum_customerId:   userId,
                    currencyId,
                    userId,
                    accountingCurrency: 'USD',
                    frozen: false
                }
            });

            // ── 4. Generate deposit address ──────────────────────────
            //
            // Renamed from `gasPumpAddress`: it now holds an address from
            // EITHER the Smart Wallet or the gas pump, and a variable named
            // after one source while carrying the other is how a later reader
            // concludes the wrong thing about where a key lives.
            let suppliedAddress: string | undefined;

            // The admin's own wallet must NEVER be a gas-pump address — it's
            // the custodial OWNER that gas-pump addresses are derived FROM.
            // Gas-pump address generation itself requires an existing admin
            // wallet to act as that owner, so routing the admin through this
            // branch would recreate that exact bootstrapping deadlock (no way
            // to ever create the first admin wallet on a gas-pump chain). The
            // admin always falls through to a plain HD-derived address below,
            // same as any wallet on a non-gas-pump chain.
            //
            /**
             * The TREASURY is a Smart Wallet too — decided 2026-12-28.
             *
             * It was excluded here, on the grounds that moving pooled funds
             * to 2-of-2 MPC is a custody decision and not a side effect of
             * changing user addressing. That decision has now been taken
             * deliberately, so the exclusion is gone.
             *
             * What it buys: ONE address per namespace holding every asset on
             * that chain. HD derived a fresh address per currency —
             * getNextIndex() increments per (xpub, blockchain) — so the
             * treasury had a separate Tron address for USDT and for TRX, each
             * needing its own TRX to send. A Smart Wallet namespace address
             * holds the native coin and every token together, which is how
             * Tron works and how the float should be managed.
             *
             * What it buys on EVM: gas sponsorship. Sponsorship is
             * account-level, so the treasury's own client gets it — measured
             * live, a Base send from a wallet holding zero ETH cost
             * 0 ETH. Treasury EVM withdrawals stop burning treasury gas.
             *
             * What it COSTS, accepted knowingly: Tron outbound. The HD path
             * sets `feeLimit: 100` (TRX) on TRC-20 transfers. Smart Wallet
             * sends get Tatum's 7.2321 TRX, and `SendAssetsBody` has no field
             * to raise it — verified against the .d.ts. A USDT transfer to an
             * address that has never held USDT costs ~13.6 TRX, so those
             * withdrawals fail with Out of Energy AND burn the TRX on the way
             * down. Remedy, needing no code: stake TRX elsewhere and delegate
             * energy to this address, so sends consume energy rather than
             * burning TRX and the cap never binds.
             *
             * Consequences handled elsewhere: anything that signed for the
             * treasury by deriving from the master mnemonic now finds
             * derivationKey null. See fundNativeForSweep and
             * transferCryptoToExternal — both branch on that, rather than
             * throwing "No admin wallet for chain".
             */
            if (smartWalletsEnabled()) {
                const stack = await smartWalletStack();
                /**
                 * Provisions the user's wallet on first use (~31s, measured)
                 * and returns the address for this currency's namespace. Every
                 * EVM currency shares one address, so the eighteenth call is
                 * a cache read.
                 *
                 * Throws rather than falling back. A failure here must not
                 * quietly create an HD address: the wallet row would then
                 * hold an address whose key lives somewhere this user's other
                 * wallets do not, and nothing downstream would ever notice.
                 */
                /**
                 * chainKey, NOT currencyId.
                 *
                 * currencyId here is the Currency table's row id; the compat
                 * layer is keyed by CHAIN_CONFIG ('USDC_BASE'). chainKey is
                 * computed above by getChainKey() and is exactly that. Both
                 * are strings, so passing the wrong one type-checks and fails
                 * at runtime on the first call.
                 */
                const sw = await stack.addresses.forCurrency(userId, chainKey);
                suppliedAddress = sw.address;
                if (sw.provisioned) {
                    console.log(`smart wallet provisioned for ${userId}`);
                }
            } else if (gaspumpService.isGasPumpChain(chain) && !isAdminWallet) {
                const result = await gaspumpService.generateAddress(
                    wallet.id,
                    chain,
                    currencyId
                );
                suppliedAddress = result?.address;
            }

            // Connect address to virtual account
            // When an address is supplied it is CONNECTED; otherwise Tatum
            // derives one. Undefined for non-gas-pump chains and for admin.
            const { address: depositAddress } = await virtualAccountService.generateAndConnectAddress(
                account.id,
                chainKey,
                suppliedAddress
            );

            console.log(`address connected and generated ${depositAddress}`)

            // ── 5. Subscribe to deposit events ───────────────────────
            const subscription = await this.subscribeAddress({
                address: depositAddress,
                chain:   chainConfig.webhookChain!,
                blockchain:      chainConfig.blockchain,  
                contractAddress: chainConfig.tokenMint  // Only add contract condition for ERC20 tokens
            });

            console.log('address subscribed for notification')

            // ── 6. Update wallet with address + subscription ─────────
            const updatedWallet = await prisma.wallet.update({
                where: { id: wallet.id },
                data: {
                    depositAddress,
                    subscriptionId: subscription.id,
                    derivationKey:  null  // index tracked in VirtualAccountAddress / GasPumpAddress
                }
            });

            logger.info(`Wallet created successfully`, {
                walletId: updatedWallet.id,
                address:  updatedWallet.depositAddress,
                chain,
                stablecoin,
                isAdminWallet
            });

            return updatedWallet;

        } catch (error) {

            logger.error(`Failed to create ${stablecoin} wallet on ${chain}`, {
                userId,
                currencyId,
                error
            });

            // Clean up orphaned wallet if it was created before the error
            if (wallet?.id) {
                logger.warn(`Cleaning up orphaned wallet ${wallet.id}`);
                await prisma.wallet.delete({
                    where: { id: wallet.id }
                }).catch((e) => logger.error(`Failed to clean up wallet ${wallet.id}`, e));
            }

            throw error;
        }
    }


    // ============================================
    // UNIFIED TRANSFER OPERATION
    // ============================================

    private async executeTransfer(
        stablecoin: StablecoinType,
        chain: AllSupportedChains,
        payload: TransferPayload
    ) {
        try {
            const { userId, walletId, address, amount, index = 1 } = payload;

            // ✅ Convert amount to Decimal immediately
            const amountDecimal = new Decimal(amount);

            // Validate inputs
            if (amountDecimal.lessThanOrEqualTo(0)) {
                throw new Error('Transfer amount must be greater than 0');
            }

            const chainConfig = getChainConfigByCurrency(chain, stablecoin)

            if (!chainConfig) {
                throw new Error(`No chainConfig found for ${chain}/${stablecoin}`);
            }
            const chainKey = getChainKey(chainConfig.blockchain, chainConfig.currency);
            if (!chainKey) {
                throw new Error(`No chainKey found for ${chainConfig.blockchain}/${chainConfig.currency}`);
            }
            
            const withdrawalFeeDecimal = new Decimal(transferfeeService.calculateFee(chain));

            /**
             * The fee comes OUT of what is sent.
             *
             * `minus(0)` meant the quoted fee was displayed and emailed but
             * never applied, while a second FeeConfig fee was added to the
             * debit out of sight — quoted 0.10, charged 1.00.
             *
             * Deducting here, and passing the same number to the debit below,
             * means a customer asking for 3 receives 2.90 and loses exactly
             * 3.00. It also makes "withdraw everything" possible: with the fee
             * added on top, a balance of 4.62 can never be withdrawn as 4.62,
             * and working out 4.52 is not the customer's job.
             */
            const netAmountDecimal = amountDecimal.minus(withdrawalFeeDecimal);


            // const netAmountDecimal = amountDecimal

            if (netAmountDecimal.lessThanOrEqualTo(0)) {
                throw new Error(`Amount too small to cover network fee of $${withdrawalFeeDecimal.toString()}`);
            }

            logger.info(`Initiating ${stablecoin} transfer on ${chain}`, {
                userId,
                grossAmount: amountDecimal.toString(),
                fee: withdrawalFeeDecimal.toString(),
                netAmount: netAmountDecimal.toString(),
                address
            });

            // Get user wallet and check balance
            const userWallet = await prisma.wallet.findUnique({
                where: { id: walletId },
                select: { currencyId: true, availableBalance: true, accountBalance: true }
            });

            if (!userWallet) {
                throw new Error('Wallet not found');
            }

            // ✅ Convert wallet balance to Decimal
            const availableBalance = new Decimal(userWallet.availableBalance);
            const accountBalance = new Decimal(userWallet.accountBalance);

            logger.info('Balance verification', {
                availableBalance: availableBalance.toString(),
                accountBalance: accountBalance.toString(),
                requestedAmount: amountDecimal.toString(),
                hasSufficient: availableBalance.greaterThanOrEqualTo(amountDecimal)
            });

            // ✅ Use Decimal comparison
            if (availableBalance.lessThan(amountDecimal)) {
                throw new Error(
                    `Insufficient balance. Available: ${availableBalance.toFixed(8)}, Required: ${amountDecimal.toFixed(8)}`
                );
            }

            let transferData;

            // Handle admin vs user transfers
            if (config.Admin_Id !== userId) {
                // Transfer to admin first
                /**
                 * The withdrawal sends FROM here, so only the id is needed —
                 * needsAddress stays false. It threw a bare "Admin wallet not
                 * found" before, with no currency and nothing to act on, and
                 * after the purge that is the first thing a fresh deployment
                 * hits.
                 */
                const adminWallet = await requireTreasuryWallet(userWallet.currencyId as string);

                // Internal transfer to admin (convert to number if service requires it)
                await this.offchainTransfer({
                    userId,
                    receipientId: config.Admin_Id,
                    currencyId: userWallet.currencyId as string,
                    amount:  amountDecimal.toString() // Convert for service
                });

                transferData = await virtualAccountService.transferCryptoToExternal({
                    virtualAccountId: adminWallet.id,
                    toAddress: address,
                    amount: DecimalUtil.roundForDisplay(netAmountDecimal,stablecoin),
                    chainKey,
                    fee: withdrawalFeeDecimal,
                    metadata: {
                        availableBalance: availableBalance.toString(),
                        accountBalance: accountBalance.toString(),
                        requestedAmount: amountDecimal.toString(),
                        hasSufficient: availableBalance.greaterThanOrEqualTo(amountDecimal)
                    }
                
                })

            } else {

                transferData = await virtualAccountService.transferCryptoToExternal({
                    virtualAccountId: walletId,
                    toAddress: address,
                    amount: DecimalUtil.roundForDisplay(netAmountDecimal,stablecoin),
                    chainKey,
                    fee: withdrawalFeeDecimal,
                    metadata: {
                        availableBalance: availableBalance.toString(),
                        accountBalance: accountBalance.toString(),
                        requestedAmount: amountDecimal.toString(),
                        hasSufficient: availableBalance.greaterThanOrEqualTo(amountDecimal)
                    }
                
                })

            }

            const result = transferData;

            // Create transaction record
            let transaction = await prisma.transaction.create({
                data: {
                    id: result.reference,
                    userId,
                    currency: `${stablecoin} ${chain}`,
                    amount: DecimalUtil.roundForDisplay(netAmountDecimal,stablecoin), // Prisma accepts Decimal
                    status: 'SUCCESSFUL',
                    reference: result.txHash,
                    walletId,
                    type: 'CRYPTO_WITHDRAWAL',
                    description: `${stablecoin} ${chain} transfer`,
                    metadata: {
                        grossAmount: amountDecimal.toString(),
                        fee: withdrawalFeeDecimal.toString(),
                        netAmount: netAmountDecimal.toString(),
                        recipientAddress: address,
                        chain: chainConfig.blockchain
                    }
                }
            });

            // Send notification
            await this.sendTransferNotification({
                userId,
                stablecoin,
                chain: chainConfig.blockchain,
                grossAmount: DecimalUtil.roundForDisplay(amountDecimal,stablecoin),
                fee: DecimalUtil.roundForDisplay(withdrawalFeeDecimal,stablecoin),
                netAmount: DecimalUtil.roundForDisplay(netAmountDecimal,stablecoin),
                address,
                status:'Completed'
            });

            logger.info(`Transfer completed successfully`, { 
                transactionId: transaction.id,
                txId: result.txHash,
                grossAmount: amountDecimal.toString(),
                netAmount: netAmountDecimal.toString()
            });

            return transaction;

        } catch (error: any) {
            logger.error(`Transfer failed:`, {
                error: error.message,
                stack: error.stack
            });
            throw error;
        }
    }

    // private async executeTransfer(
    //     stablecoin: StablecoinType,
    //     chain: AllSupportedChains,
    //     payload: TransferPayload
    // ) {
    //     try {
    //     const { userId, walletId, address, amount, index = 1 } = payload;

    //     // Validate inputs
    //     if (amount <= 0) {
    //         throw new Error('Transfer amount must be greater than 0');
    //     }

    //     const chainConfig = chainService.getChainConfig(stablecoin, chain);
    //     const withdrawalFee = transferfeeService.calculateFee(chain);
    //     const netAmount = amount - withdrawalFee;

    //     if (netAmount <= 0) {
    //         throw new Error(`Amount too small to cover network fee of $${withdrawalFee}`);
    //     }

    //     logger.info(`Initiating ${stablecoin} transfer on ${chain}`, {
    //         userId,
    //         grossAmount: amount,
    //         fee: withdrawalFee,
    //         netAmount,
    //         address
    //     });

    //     // Get user wallet and check balance
    //     const userWallet = await prisma.wallet.findUnique({
    //         where: { id: walletId },
    //         select: { currencyId: true, availableBalance: true, accountBalance: true }
    //     });

    //     if (!userWallet) {
    //         throw new Error('Wallet not found');
    //     }

    //     console.log('balance check', userWallet.availableBalance)
    //     console.log('wallet total balance check', userWallet.accountBalance)
    //     console.log('intending amount to transfer', amount)

    //     if (!hasSufficientBalance(userWallet.availableBalance, amount)) {
    //         throw new Error('Insufficient balance');
    //     }

    //     let transferData;

    //     // Handle admin vs user transfers
    //     if (config.Admin_Id !== userId) {
    //         // Transfer to admin first
    //         const adminWallet = await prisma.wallet.findFirst({
    //         where: {
    //             userId: config.Admin_Id,
    //             currencyId: userWallet.currencyId
    //         },
    //         select: {
    //             id: true,
    //             derivationKey: true
    //         }
    //         });

    //         if (!adminWallet) {
    //         throw new Error('Admin wallet not found');
    //         }

    //         // Internal transfer to admin
    //         await this.offchainTransfer({
    //             userId,
    //             receipientId: config.Admin_Id,
    //             currencyId: userWallet.currencyId as string,
    //             amount
    //         });

    //         transferData = {
    //             senderAccountId: adminWallet.id,
    //             mnemonic: chainConfig.mnemonic,
    //             index: adminWallet.derivationKey || 1,
    //             address,
    //             amount: String(netAmount)
    //         };
    //     } else {
    //         transferData = {
    //             senderAccountId: walletId,
    //             mnemonic: chainConfig.mnemonic,
    //             index,
    //             address,
    //             amount: String(netAmount)
    //         };
    //     }

    //     // Execute blockchain transfer
    //     const response = await this.tatumAxios.post(chainConfig.tatumEndpoint, transferData);
    //     const result = response.data;

    //     // Create transaction record
    //     let transaction = await prisma.transaction.create({
    //         data: {
    //             id: result.id,
    //             userId,
    //             currency: `${stablecoin} ${chain}`,
    //             amount,
    //             status: result.completed ? 'SUCCESSFUL' : 'PENDING',
    //             reference: result.txId,
    //             walletId,
    //             type: 'DEBIT_PAYMENT',
    //             description: `${stablecoin} ${chain} transfer`,
    //             metadata: {
    //                 grossAmount: amount,
    //                 fee: withdrawalFee,
    //                 netAmount,
    //                 recipientAddress: address,
    //                 chain: chainConfig.displayName
    //             }
    //         }
    //     });

    //     // Complete withdrawal if pending
    //     if (!result.completed) {
    //         transaction = await this.completeWithdrawal(result.id, result.txId);
    //     }

    //     // Send notification
    //     await this.sendTransferNotification({
    //         userId,
    //         stablecoin,
    //         chain: chainConfig.displayName,
    //         grossAmount: amount,
    //         fee: withdrawalFee,
    //         netAmount,
    //         address,
    //         status: result.completed ? 'Completed' : 'Processing'
    //     });

    //     logger.info(`Transfer completed successfully`, { 
    //         transactionId: transaction.id,
    //         txId: result.txId 
    //     });

    //     return transaction;

    //     } catch (error) {
    //      logger.error(`Transfer failed:`, error);
    //      throw error;
    //     }
    // }


    // ============================================
    // HELPER METHODS
    // ============================================

    private async offchainTransfer(payload: {
        userId: string;
        receipientId: string;
        currencyId: string;
        amount: string; // ✅ Keep as string
    }) {
        const { userId, receipientId, currencyId, amount } = payload;

        try {
            // ✅ Convert to Decimal immediately
            const amountDecimal = new Decimal(amount);

            if (amountDecimal.lessThanOrEqualTo(0)) {
                throw new Error('Transfer amount must be greater than 0');
            }

            const [recipientWallet, userWallet, currency] = await Promise.all([
                prisma.wallet.findFirst({
                    where: { userId: receipientId, currencyId },
                    select: {
                        id: true,
                        availableBalance: true,
                        accountBalance: true
                    }
                }),
                prisma.wallet.findFirst({
                    where: { userId, currencyId },
                    select: {
                        id: true,
                        availableBalance: true,
                        accountBalance: true
                    }
                }),
                prisma.currency.findUnique({
                    where:{id: currencyId}
                })
            ]);

            if (!recipientWallet || !userWallet) {
                throw new Error('Wallet not found for offchain transfer');
            }

            // ✅ Convert wallet balance to Decimal and compare
            const availableBalance = new Decimal(userWallet.availableBalance);

            logger.info('Offchain transfer balance check', {
                userId,
                availableBalance: availableBalance.toString(),
                requestedAmount: amountDecimal.toString(),
                hasSufficient: availableBalance.greaterThanOrEqualTo(amountDecimal)
            });

            if (availableBalance.lessThan(amountDecimal)) {
                throw new Error(
                    `Insufficient balance for offchain transfer. Available: ${availableBalance.toFixed(8)}, Required: ${amountDecimal.toFixed(8)}`
                );
            }

            logger.info('Executing offchain transfer', {
                fromUserId: userId,
                toUserId: receipientId,
                amount: amountDecimal.toString()
            });

            const response =  await virtualAccountService.p2pTransfer({
                fromUserId: userId,
                toUserId: receipientId,
                amount,
                currency: currency?.ISO!,
                blockchain: currency?.chain ?? undefined,
                description: `Offchain transfer of ${currency?.ISO!}`,
            })
            
            logger.info('Offchain transfer successful', {
                fromUserId: userId,
                toUserId: receipientId,
                amount: amountDecimal.toString()
            });

            return response;

        } catch (error: any) {
            logger.error('Offchain transfer failed:', {
                error: error.message,
                userId,
                receipientId,
                amount,
                stack: error.stack
            });
            throw error;
        }
    }

    private async completeWithdrawal(withdrawalId: string, txId: string) {
        try {
        await this.tatumAxios.put(`/offchain/withdrawal/${withdrawalId}/${txId}`);

        return await prisma.transaction.update({
            where: { id: withdrawalId },
            data: { status: 'SUCCESSFUL' }
        });
        } catch (error) {
        logger.error('Failed to complete withdrawal:', error);
        throw error;
        }
    }

    private async sendTransferNotification(params: {
        userId: string;
        stablecoin: StablecoinType;
        chain: string;
        grossAmount: string;
        fee: string;
        netAmount: string;
        address: string;
        status: string;
    }) {
        const { userId, stablecoin, chain, grossAmount, fee, netAmount, address, status } = params;

        await notificationService.queue({
        userId,
        type: 'GENERAL' as NotificationType,
        title: 'Transaction Notification',
        content: `💰 **${stablecoin} Transfer Successful**

            We've successfully processed your ${stablecoin} transfer on ${chain} network.

            **Transaction Details:**
            • **Amount Sent:** ${grossAmount} ${stablecoin}
            • **Network Fee:** ${fee} ${stablecoin}
            • **Recipient Received:** ${netAmount} ${stablecoin}
            • **Recipient Address:** ${address}
            • **Network:** ${chain}
            • **Status:** ${status}

            Your funds are on the way! ${chain} network transactions are typically fast and cost-effective.

            Need help? Contact our support team anytime.`
        });
    }

    // ============================================
    // PUBLIC API METHODS
    // ============================================

    async createUSDCWallet(chain: AllSupportedChains, userId: string, currencyId: string) {
        return this.createWallet('USDC', chain, userId, currencyId);
    }

    async createUSDTWallet(chain: AllSupportedChains, userId: string, currencyId: string) {
        return this.createWallet('USDT', chain, userId, currencyId);
    }

    async transferUSDC(chain: AllSupportedChains, payload: TransferPayload) {
        return this.executeTransfer('USDC', chain, payload);
    }

    async transferUSDT(chain: AllSupportedChains, payload: TransferPayload) {
        return this.executeTransfer('USDT', chain, payload);
    }

    // Legacy method compatibility
    async create_USDC_wallet(chain: string, userId: string, currencyId: string) {
        return this.createUSDCWallet(chain as AllSupportedChains, userId, currencyId);
    }

    async create_Tether_wallet(chain: string, userId: string, currencyId: string) {
        return this.createUSDTWallet(chain as AllSupportedChains, userId, currencyId);
    }

    async Transfer_USDC(payload: {
        chain: string;
        userId: string;
        walletId: string;
        amount: string;
        index: number;
        address: string;
    }) {
        const { chain, ...rest } = payload;
        return this.transferUSDC(chain as AllSupportedChains, rest);
    }

    async Transfer_Tether(payload: {
        chain: string;
        userId: string;
        walletId: string;
        amount: string;
        index: number;
        address: string;
    }) {
        const { chain, ...rest } = payload;
        return this.transferUSDT(chain as AllSupportedChains, rest);
    }

}





export default new stableCoinService()