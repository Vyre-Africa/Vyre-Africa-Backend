import { Request, Response } from 'express';
import prisma from '../config/prisma.client';
import config from '../config/env.config';
import axios from "axios";
import stablecoinService from './stablecoin.service';
import nativecoinService from './nativecoin.service';
// import {Currency,walletType} from '@prisma/client';
// import { currency as baseCurrency } from '../globals';
import qorepayService from './qorepay.service';
import { hasSufficientBalance } from '../utils';
import transferfeeService from './transferfee.service';
import { Queue } from 'bullmq';
import notificationService from './notification.service';
import IORedis from 'ioredis';
import connection from '../config/redis.config';
import { currency } from '../globals';
import Decimal from 'decimal.js';
import logger from '../config/logger';
import { DecimalUtil } from './decimal.util';
import { Wallet } from '@prisma/client';
import { createBeneficiary } from './beneficiary.service';
import virtualAccountService from './virtualAccount.service';
import { smartWalletsEnabled } from '../smartwallet';
// The namespace plan lives in walletProvision.service now, which owns it —
// chains.ts is imported there. Two places deciding which currencies belong
// together is how they stop agreeing.

// import connection from '../config/redis.config';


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

    const qorepayAxios = axios.create({
        baseURL: 'https://gate.qorepay.com/api/v1',
        headers: {
            'accept':'application/json',
            'authorization': `Bearer ${config.QOREPAY_BEARER_TOKEN}`,
            'Content-Type': 'application/json'
        }
    });

    // const connection = new IORedis({
    //     host: "13.244.198.250", // IP address
    //     port: 6379,
    //     password: "ATXcAAIncDI1Y2MzYTJhODc3ZjA0MzVkYmM2NjBlMDRmMmRiNGQ3ZHAyMTM3ODg",
    //     connectTimeout: 15000,
    //     tls: {
    //         servername: 'ideal-hedgehog-13788.upstash.io', // IMPORTANT!
    //     },
    //     maxRetriesPerRequest: 3,
    // });

class WalletService
{    

    private generalQueue: Queue;
    
    constructor() {
        // Initialize the processing queue
        this.generalQueue = new Queue('general-process', {
            connection, // Type assertion if necessary
        });
    }

    async generate_Bank_Account(payload: { userId: string, walletId: string }) {

        const { userId, walletId } = payload;

        try {
            // Get wallet with currency
            const wallet = await prisma.wallet.findUnique({
                where: { id: walletId },
                include: {
                    currency: true,
                    bankDetails: true
                }
            });

            if (!wallet) {
                return { 
                    success: false, 
                    msg: 'Wallet not found' 
                };
            }

            // Check if NGN currency
            if (wallet?.currency?.ISO !== 'NGN') {
                return { 
                    success: false, 
                    msg: 'Bank account only supported for NGN currency' 
                };
            }

            console.log('banks', wallet?.bankDetails)

            if (wallet?.bankDetails.length) {
                return { 
                    success: false, 
                    msg: 'Bank account already exists for this wallet' 
                };
            }

            // Create virtual account with Qorepay
            const bankResult = await qorepayService.create_virtual_Account({ userId });
            
            if (!bankResult) {
                return { 
                    success: false, 
                    msg: 'Failed to create virtual account' 
                };
            }
            console.log('bankResult',bankResult)

            // ✅ SAVE ALL BANK DETAILS
            const details = await prisma.bankDetails.create({
                data: {
                    id: bankResult?.id,
                    customer_id: bankResult?.customer_id,
                    walletId: walletId,
                    account_number: bankResult?.account_number,
                    account_name: bankResult?.account_name,
                    bank_name: bankResult?.bank_name,
                    status: bankResult?.status
                }
            });

            const updatedWallet = await prisma.wallet.update({
                where:{id:walletId},
                data:{
                    qorepay_customerId: bankResult?.customer_id
                }
            })

            console.log('updatedWallet',updatedWallet)

            return { 
                success: true, 
                msg: 'Bank account generated successfully',
                bankDetails: details
            };

        } catch (error: any) {
            console.error('Bank account generation error:', error);
            return { 
                success: false, 
                msg: error.message || 'Failed to generate bank account' 
            };
        }
    }

    /**
     * Aggregate total value of all fiat wallets for a user in a specified fiat currency
     * @param userId - User ID
     * @param targetCurrency - Target fiat currency ISO code (e.g., 'NGN', 'USD')
     * @returns Total value in target currency with locked balances
     */
    async aggregateFiatWallets(userId: string, targetCurrency: string = 'USD'): Promise<{
        totalValue: string;
        totalAccountBalance: string;
        lockedValue: string;
        targetCurrency: string;
        wallets: Array<{
            walletId: string;
            currency: string;
            availableBalance: string;
            accountBalance: string;
            lockedBalance: string;
            valueInTarget: string;
            rate: string;
        }>;
    }> {
        try {
            // Fetch all fiat wallets for the user
            const wallets = await prisma.wallet.findMany({
                where: {
                    userId,
                    currency: {
                        isStablecoin: false,
                        type: 'FIAT'
                    }
                },
                include: {
                    currency: {
                        select: {
                            ISO: true,
                            name: true
                        }
                    }
                }
            });

            if (wallets.length === 0) {
                return {
                    totalValue: '0.00',
                    totalAccountBalance: '0.00',
                    lockedValue: '0.00',
                    targetCurrency,
                    wallets: []
                };
            }

            let totalValue = new Decimal(0);
            let totalAccountBalance = new Decimal(0);
            let totalLockedValue = new Decimal(0);
            
            const walletDetails: Array<{
                walletId: string;
                currency: string;
                availableBalance: string;
                accountBalance: string;
                lockedBalance: string;
                valueInTarget: string;
                rate: string;
            }> = [];

            // Process each wallet
            for (const wallet of wallets) {
                const availableBalance = new Decimal(wallet.availableBalance || 0);
                const accountBalance = new Decimal(wallet.accountBalance || 0);
                const lockedBalance = accountBalance.minus(availableBalance);
                
                let rate: string;

                // If wallet currency is same as target, no conversion needed
                if (wallet.currency?.ISO === targetCurrency) {
                    rate = '1.00';
                } else {
                    // Fetch exchange rate
                    try {
                        const rateData = await this.getRate(wallet.currency?.ISO as string, targetCurrency);
                        // Full precision for the arithmetic; the 2dp form is
                        // for the caller to display, and must not be what we
                        // multiply by.
                        const exchangeRate = new Decimal(
                            (rateData as any).rawValue ?? rateData.value,
                        );
                        rate = exchangeRate.toString();
                    } catch (error) {
                        logger.error('Failed to fetch rate for fiat wallet', {
                            walletId: wallet.id,
                            from: wallet.currency?.ISO,
                            to: targetCurrency,
                            error
                        });
                        // Skip this wallet if rate fetch fails
                        continue;
                    }
                }

                const exchangeRate = new Decimal(rate);
                const availableValueInTarget = availableBalance.mul(exchangeRate);
                const accountValueInTarget = accountBalance.mul(exchangeRate);
                const lockedValueInTarget = lockedBalance.mul(exchangeRate);

                totalValue = totalValue.add(availableValueInTarget);
                totalAccountBalance = totalAccountBalance.add(accountValueInTarget);
                totalLockedValue = totalLockedValue.add(lockedValueInTarget);

                walletDetails.push({
                    walletId: wallet.id,
                    currency: wallet.currency?.ISO as string,
                    availableBalance: availableBalance.toFixed(2),
                    accountBalance: accountBalance.toFixed(2),
                    lockedBalance: lockedBalance.toFixed(2),
                    valueInTarget: availableValueInTarget.toFixed(2),
                    rate
                });
            }

            logger.info('Fiat wallets aggregated', {
                userId,
                targetCurrency,
                totalValue: totalValue.toFixed(2),
                totalAccountBalance: totalAccountBalance.toFixed(2),
                lockedValue: totalLockedValue.toFixed(2),
                walletCount: wallets.length
            });

            return {
                totalValue: totalValue.toFixed(2),
                totalAccountBalance: totalAccountBalance.toFixed(2),
                lockedValue: totalLockedValue.toFixed(2),
                targetCurrency,
                wallets: walletDetails
            };

        } catch (error: any) {
            logger.error('Failed to aggregate fiat wallets', {
                userId,
                targetCurrency,
                error: error.message
            });
            throw error;
        }
    }

    /**
     * Aggregate total value of all crypto wallets for a user in a specified fiat currency
     * @param userId - User ID
     * @param targetCurrency - Target fiat currency ISO code (e.g., 'NGN', 'USD')
     * @returns Total value in target currency with locked balances
     */
    async aggregateCryptoWallets(userId: string, targetCurrency: string = 'USD'): Promise<{
        totalValue: string;
        totalAccountBalance: string;
        lockedValue: string;
        targetCurrency: string;
        wallets: Array<{
            walletId: string;
            currency: string;
            availableBalance: string;
            accountBalance: string;
            lockedBalance: string;
            valueInTarget: string;
            rate: string;
            isStablecoin: boolean;
        }>;
    }> {
        try {
            // Fetch all crypto wallets for the user (including stablecoins)
            const wallets = await prisma.wallet.findMany({
                where: {
                    userId,
                    currency: {
                        type: 'CRYPTO'
                    }
                },
                include: {
                    currency: {
                        select: {
                            ISO: true,
                            name: true,
                            isStablecoin: true
                        }
                    }
                }
            });

            if (wallets.length === 0) {
                return {
                    totalValue: '0.00',
                    totalAccountBalance: '0.00',
                    lockedValue: '0.00',
                    targetCurrency,
                    wallets: []
                };
            }

            let totalValue = new Decimal(0);
            let totalAccountBalance = new Decimal(0);
            let totalLockedValue = new Decimal(0);
            
            const walletDetails: Array<{
                walletId: string;
                currency: string;
                availableBalance: string;
                accountBalance: string;
                lockedBalance: string;
                valueInTarget: string;
                rate: string;
                isStablecoin: boolean;
            }> = [];

            // Process each wallet
            for (const wallet of wallets) {
                const availableBalance = new Decimal(wallet.availableBalance || 0);
                const accountBalance = new Decimal(wallet.accountBalance || 0);
                const lockedBalance = accountBalance.minus(availableBalance);
                
                let rate: string;

                // Fetch exchange rate from crypto to target fiat
                try {
                    const rateData = await this.getRate(wallet?.currency?.ISO as string, targetCurrency);
                    // Full precision for the arithmetic; see the fiat branch.
                    const exchangeRate = new Decimal(
                        (rateData as any).rawValue ?? rateData.value,
                    );
                    rate = exchangeRate.toString();
                } catch (error) {
                    logger.error('Failed to fetch rate for crypto wallet', {
                        walletId: wallet.id,
                        from: wallet?.currency?.ISO as string,
                        to: targetCurrency,
                        error
                    });
                    // Skip this wallet if rate fetch fails
                    continue;
                }

                const exchangeRate = new Decimal(rate);
                const availableValueInTarget = availableBalance.mul(exchangeRate);
                const accountValueInTarget = accountBalance.mul(exchangeRate);
                const lockedValueInTarget = lockedBalance.mul(exchangeRate);

                totalValue = totalValue.add(availableValueInTarget);
                totalAccountBalance = totalAccountBalance.add(accountValueInTarget);
                totalLockedValue = totalLockedValue.add(lockedValueInTarget);

                walletDetails.push({
                    walletId: wallet.id,
                    currency: wallet.currency?.ISO as string,
                    availableBalance: DecimalUtil.roundForDisplay(availableBalance, wallet.currency?.ISO as string),
                    accountBalance: DecimalUtil.roundForDisplay(accountBalance, wallet.currency?.ISO as string),
                    lockedBalance: DecimalUtil.roundForDisplay(lockedBalance, wallet.currency?.ISO as string),
                    valueInTarget: availableValueInTarget.toFixed(2),
                    rate,
                    isStablecoin: wallet?.currency?.isStablecoin as boolean
                });
            }

            logger.info('Crypto wallets aggregated', {
                userId,
                targetCurrency,
                totalValue: totalValue.toFixed(2),
                totalAccountBalance: totalAccountBalance.toFixed(2),
                lockedValue: totalLockedValue.toFixed(2),
                walletCount: wallets.length
            });

            return {
                totalValue: totalValue.toFixed(2),
                totalAccountBalance: totalAccountBalance.toFixed(2),
                lockedValue: totalLockedValue.toFixed(2),
                targetCurrency,
                wallets: walletDetails
            };

        } catch (error: any) {
            logger.error('Failed to aggregate crypto wallets', {
                userId,
                targetCurrency,
                error: error.message
            });
            throw error;
        }
    }

    /**
     * Aggregate total value of ALL wallets (fiat + crypto) for a user in a specified fiat currency
     * @param userId - User ID
     * @param targetCurrency - Target fiat currency ISO code (e.g., 'NGN', 'USD')
     * @returns Combined total value in target currency with locked balances
     */
    async aggregateAllWallets(userId: string, targetCurrency: string = 'USD'): Promise<{
        totalValue: string;
        totalAccountBalance: string;
        lockedValue: string;
        targetCurrency: string;
        fiatTotal: string;
        fiatAccountBalance: string;
        fiatLockedValue: string;
        cryptoTotal: string;
        cryptoAccountBalance: string;
        cryptoLockedValue: string;
        totalInDefaultCurrency: string;
        lockedInDefaultCurrency: string;
        breakdown: {
            fiat: Array<{
                walletId: string;
                currency: string;
                availableBalance: string;
                accountBalance: string;
                lockedBalance: string;
                valueInTarget: string;
                rate: string;
            }>;
            crypto: Array<{
                walletId: string;
                currency: string;
                availableBalance: string;
                accountBalance: string;
                lockedBalance: string;
                valueInTarget: string;
                rate: string;
                isStablecoin: boolean;
            }>;
        };
    }> {
        try {
            // Aggregate both fiat and crypto wallets in parallel
            const [fiatResult, cryptoResult, defaultRate] = await Promise.all([
                this.aggregateFiatWallets(userId, targetCurrency),
                this.aggregateCryptoWallets(userId, targetCurrency),
                this.getRate(targetCurrency, 'USD') // Fetch default rate for logging;
            ]);

            /**
             * `rawValue`, not `value`.
             *
             * getRate returns both: `value` rounded to two decimals for
             * display, and `rawValue` at full precision. This read `value`,
             * and NGN→USD is about 0.00065 — which to two decimals is 0.00.
             * Both figures below were therefore exactly zero, in every
             * response, for every user.
             */
            const defaultRateDecimal = new Decimal(
                (defaultRate as any).rawValue ?? defaultRate.value,
            );

            const totalValue = new Decimal(fiatResult.totalValue)
                .add(new Decimal(cryptoResult.totalValue));
            
            const totalAccountBalance = new Decimal(fiatResult.totalAccountBalance)
                .add(new Decimal(cryptoResult.totalAccountBalance));
            
            const totalLockedValue = new Decimal(fiatResult.lockedValue)
                .add(new Decimal(cryptoResult.lockedValue));

            const totalInDefaultCurrency = totalAccountBalance.mul(defaultRateDecimal);
            /**
             * `totalLockedValue`, not `totalAccountBalance`.
             *
             * This line was a copy of the one above it, so the locked figure
             * reported the WHOLE balance as held behind a pending action. It
             * read as plausible — a number, in the right currency, of the
             * right magnitude — which is why it survived: nothing about it
             * looked wrong unless you knew what it was meant to be.
             */
            const lockedInDefaultCurrency = totalLockedValue.mul(defaultRateDecimal);

            logger.info('All wallets aggregated', {
                userId,
                targetCurrency,
                totalValue: totalValue.toFixed(2),
                totalAccountBalance: totalAccountBalance.toFixed(2),
                lockedValue: totalLockedValue.toFixed(2),
                fiatTotal: fiatResult.totalValue,
                cryptoTotal: cryptoResult.totalValue
            });

            return {
                totalValue: totalValue.toFixed(2),
                totalAccountBalance: totalAccountBalance.toFixed(2),
                lockedValue: totalLockedValue.toFixed(2),
                targetCurrency,
                fiatTotal: fiatResult.totalValue,
                fiatAccountBalance: fiatResult.totalAccountBalance,
                fiatLockedValue: fiatResult.lockedValue,
                cryptoTotal: cryptoResult.totalValue,
                cryptoAccountBalance: cryptoResult.totalAccountBalance,
                cryptoLockedValue: cryptoResult.lockedValue,
                totalInDefaultCurrency: totalInDefaultCurrency.toFixed(2),
                lockedInDefaultCurrency: lockedInDefaultCurrency.toFixed(2),
                breakdown: {
                    fiat: fiatResult.wallets,
                    crypto: cryptoResult.wallets
                }
            };

        } catch (error: any) {
            logger.error('Failed to aggregate all wallets', {
                userId,
                targetCurrency,
                error: error.message
            });
            throw error;
        }
    }


    
    async subscribe_address(payload:{
        address: string,
        chain: string
    }){

        const data = {
            type: 'INCOMING_FUNGIBLE_TX',
            attr:{
               address: payload.address,
               chain: payload.chain,
               url:"https://api-dev.vyre.africa/api/v1/webhook/tatum" //The URL of the webhook listener you are using
               }
            }

        const subscribed = await tatumAxiosV4.post('/subscription', data)

        // const subcribed = await prisma.transaction.update({
        //     where:{id: withdrawal_Id },
        //     data:{
        //       status:'SUCCESSFUL',
        //     }
        // })

        return subscribed.data.id

    }


    /**
     * Create exactly ONE wallet, with no namespace expansion.
     *
     * Extracted from createWallet so sibling creation has somewhere to go
     * that does not expand again. Carries its own exists-check, which is what
     * makes a partial set safe to re-run.
     */
    /**
     * Public because the provisioning JOB drives it now.
     *
     * It was private while createWallet did the expansion itself. The job
     * owns the plan today — which currencies, in what order, reporting as it
     * goes — and this is the single-wallet primitive it calls. Still no
     * expansion of its own: that separation is what stopped the recursive
     * cascade when siblings used to go back through createWallet.
     */
    async createOneWallet(
        currency: { id: string; ISO: string; chain: string | null; isStablecoin: boolean },
        userId: string,
    ) {
        const existing = await prisma.wallet.findFirst({
            where: { userId, currencyId: currency.id },
        })
        if (existing) return existing

        if (currency.isStablecoin) {
            switch (currency.ISO) {
                case 'USDC':
                    return await stablecoinService.create_USDC_wallet(currency.chain!, userId, currency.id)
                case 'USDT':
                    return await stablecoinService.create_Tether_wallet(currency.chain!, userId, currency.id)
                default:
                    // Unchanged: an unrecognised stablecoin ISO returns
                    // undefined here exactly as it did before.
                    return
            }
        }
        return await nativecoinService.createWallet(currency.ISO, userId, currency.id)
    }



    async createWallet(payload:{userId:string, currencyId:string})
    {
        const {userId, currencyId} = payload

        const walletExists = await prisma.wallet.findFirst({
            where: { 
                userId,
                currencyId
            }
        })

        if(walletExists) return walletExists

        const currency = await prisma.currency.findUnique({
            where:{id:currencyId},
            select:{
              id: true,
              type: true,
              name: true,
              ISO: true,
              chain: true,
              isStablecoin: true
            }
              
        })

        if(!currency){
            const error = new Error('currency not found');
            error.name = 'CurrencyNotFoundError';
            throw error;
        }

        /**
         * Everything happens in the QUEUE now.
         *
         * This used to create the requested wallet, then loop its namespace
         * siblings, inside the request. A dozen currencies at three serial
         * Tatum round trips each — derive from the xpub, connect to the
         * virtual account, subscribe — plus ~31 seconds of Smart Wallet
         * provisioning for a user's first, came to 45-60 seconds against a
         * client that timed out at 60. The same tap succeeded or failed on
         * network weather, and a failure was a CLIENT abort over work the
         * server had already begun and would finish: an error shown over
         * wallets that existed.
         *
         * Queuing makes none of it faster. It is honest about taking time
         * instead — the response is a job, progress shows on a Live Activity,
         * and a notification arrives when it is done, so closing the app no
         * longer looks like cancelling.
         *
         * ONE job per user at a time. A second tap while the first runs
         * returns the SAME job rather than queueing another: two jobs for one
         * user would race on the provisioning lock, and the loser would
         * report a failure for work the winner was busy completing.
         */
        const inFlight = await prisma.walletProvisionJob.findFirst({
            where: { userId, status: { in: ['QUEUED', 'RUNNING'] } },
            orderBy: { createdAt: 'desc' },
        })
        if (inFlight) {
            return {
                status: 'PROVISIONING' as const,
                jobId: inFlight.id,
                planned: inFlight.planned,
                done: inFlight.created + inFlight.skipped,
                alreadyRunning: true,
            }
        }

        const job = await prisma.walletProvisionJob.create({
            data: { userId, requestedCurrencyId: currency.id, status: 'QUEUED' },
        })

        await this.generalQueue.add(
            'provision-wallets',
            { jobRecordId: job.id, userId, requestedCurrencyId: currency.id },
            {
                /**
                 * Two attempts. The work is idempotent — createOneWallet
                 * carries its own exists-check and provisioning sits behind a
                 * per-user lock — so a retry resumes rather than duplicates.
                 * But each attempt is up to a minute of Tatum calls, and a
                 * currency that failed for a real reason fails again. One
                 * retry covers a transient fault; more only takes longer to
                 * reach the same answer.
                 */
                attempts: 2,
                backoff: { type: 'exponential', delay: 10000 },
                removeOnComplete: 100,
                removeOnFail: 500,
            },
        )

        return {
            status: 'PROVISIONING' as const,
            jobId: job.id,
            planned: 0,
            done: 0,
            alreadyRunning: false,
        }

        
    }

    async blockchain_Transfer(payload:{
        userId: string, 
        currencyId:string,
        amount: string,
        address: string,
        destination_Tag?: number
    })
    {
        const {userId,currencyId,amount,address,destination_Tag} = payload

        const currency = await prisma.currency.findUnique({
            where:{id:currencyId},
            select:{
              id: true,
              type: true,
              name: true,
              ISO: true,
              chain: true,
              isStablecoin: true
            }
              
        })


        if(!currency){
            const error = new Error('currency not found');
            error.name = 'CurrencyNotFoundError';
            throw error;
        }

        const wallet = await prisma.wallet.findFirst({
            where:{
                userId,
                currencyId
            }
        })

        if(!wallet)return
        let result;

        if(currency.isStablecoin){

            const isvalid = transferfeeService.isValidWithdrawal(currency?.chain as any,Number(amount))

            if(!isvalid){
                const error = new Error('Withdrawal amount below minimum');
                error.name = 'Amount Below Minimum';
                throw error;
            }

            switch (currency.ISO) {

                case 'USDC':

                    result = await stablecoinService.Transfer_USDC({
                        chain: currency?.chain as string, 
                        userId, 
                        walletId: wallet.id,
                        amount,
                        index: wallet?.derivationKey as number,
                        address
                    })

                return result
                break;

                case 'USDT':

                    result = await stablecoinService.Transfer_Tether({
                        chain: currency?.chain as string,
                        userId, 
                        walletId: wallet.id,
                        amount,
                        index: wallet?.derivationKey as number,
                        address
                    })

                return result
                break;

                default:
                return
            }


        }else{

            result = await nativecoinService.blockchain_Transfer({
                ISO:currency.ISO, 
                userId, 
                walletId: wallet?.id,
                amount,
                index: wallet?.derivationKey as number,
                address,
                destination_Tag
            })

        }


    
    }

    async offchain_Transfer(payload: {
        userId: string;
        receipientId: string;
        currencyId: string;
        amount: string; // ✅ Changed to string
    }) {
        const { userId, receipientId, currencyId, amount } = payload;
        const startTime = Date.now();
 
        try {
 
            // ✅ Convert amount to Decimal immediately
            const amountDecimal = new Decimal(amount);
 
            // Validate amount
            if (amountDecimal.lessThanOrEqualTo(0)) {
                throw new Error('Transfer amount must be greater than 0');
            }
 
            logger.info('Offchain transfer initiated', {
                userId,
                receipientId,
                currencyId,
                amount: amountDecimal.toString()
            });
 
            // ============================================
            // STEP 1: FETCH DATA IN PARALLEL (OPTIMIZED)
            // ============================================
            const fetchStartTime = Date.now();
 
            const [currency, user_Wallet, receipient_Wallet_Temp] = await Promise.all([
                prisma.currency.findUnique({
                    where: { id: currencyId },
                        select: {
                        id: true,
                        type: true,
                        name: true,
                        ISO: true,
                        chain: true
                    }
                }),
                prisma.wallet.findFirst({
                    where: { userId, currencyId },
                        select: {
                        id: true,
                        userId: true,
                        currencyId: true,
                        availableBalance: true,
                        accountBalance: true
                    }
                }),
                prisma.wallet.findFirst({
                    where: { userId: receipientId, currencyId },
                        select: {
                        id: true,
                        userId: true,
                        currencyId: true,
                        availableBalance: true,
                        accountBalance: true
                    }
                })
 
            ]);
 
            const fetchDuration = Date.now() - fetchStartTime;
            logger.info('⏱️ Data fetch complete', { duration: `${fetchDuration}ms` });
 
            if (!currency) {
              throw new Error('Currency not found');
            }
 
            if (!user_Wallet) {
              throw new Error('User wallet not found');
            }
 
            // ============================================
            // STEP 2: CREATE RECIPIENT WALLET IF NEEDED
            // ============================================
            let receipient_Wallet:any = receipient_Wallet_Temp;
 
            if (!receipient_Wallet) {
                const walletCreateStart = Date.now();
                logger.info('Creating recipient wallet', { receipientId, currencyId });
 
                receipient_Wallet = await this.createWallet({
                    userId: receipientId,
                    currencyId: currencyId as string
                });
 
                const walletCreateDuration = Date.now() - walletCreateStart;
                logger.info('⏱️ Wallet created', { duration: `${walletCreateDuration}ms` });
            }
 
            // ============================================
            // STEP 3: VALIDATE BALANCE
            // ============================================
            const availableBalance = new Decimal(user_Wallet.availableBalance);
 
            if (availableBalance.lessThan(amountDecimal)) {
                throw new Error(
                    `Insufficient balance. Available: ${availableBalance.toFixed(8)} ${currency.ISO}, Required: ${amountDecimal.toFixed(8)} ${currency.ISO}`
                );
            }
 
            // ============================================
            // STEP 4: EXECUTE TRANSFER
            // ============================================
 
 
            logger.info('📡 Executing Offchain Transfer', {
                from: user_Wallet.id,
                to: receipient_Wallet.id,
                amount: amountDecimal.toString(),
                currency: currency.ISO
            });
            const transferStartTime = Date.now();
 
            // Execute transfer
            const response = await virtualAccountService.p2pTransfer({
                fromUserId: userId,
                toUserId: receipientId,
                amount,
                currency: currency?.ISO!,
                blockchain: currency?.chain ?? undefined,
                description: `Offchain transfer of ${currency?.ISO!}`,
            })
 
            // const paymentData = response.data;
            const transferDuration = Date.now() - transferStartTime;
 
            logger.info('🟢 Offchain transfer complete', {
                reference: response.reference,
                duration: `${transferDuration}ms`
            });
 
            // ============================================
            // STEP 5: BACKGROUND POST-PROCESSING
            // ============================================
            // ✅ Move slow operations to background
            setImmediate(async () => {
                const postProcessStart = Date.now();
 
                try {
                    // Sync wallets in parallel
                    await Promise.all([
                        this.getAccount(user_Wallet.id),
                        this.getAccount(receipient_Wallet.id)
                    ]);
 
                    const [sender, recipient] = await Promise.all([
                        prisma.user.findUnique({ where: { id: userId }, select: { id: true, firstName: true } }),
                        prisma.user.findUnique({ where: { id: receipientId }, select: { id: true, firstName: true, lastName:true, email: true, photoUrl: true } })
                    ]);
 
                    // NOTE: these rows go in `Transaction`, NOT `VirtualTransaction`.
                    // /transaction/[id] in the app loads a VirtualTransaction, so no
                    // id created here can ever be a notification `txId`. The only
                    // VirtualTransaction in this flow is the one p2pTransfer created,
                    // which is why txId comes off `response.transaction`.
                    await prisma.transaction.createMany({
                        data: [
                            {
                            userId: userId,
                            currency: currency.ISO,
                            amount: amountDecimal.negated(),
                            reference: response.reference,
                            status: 'SUCCESSFUL',
                            walletId: user_Wallet.id,
                            type: 'P2P_TRANSFER',
                            description: `${currency.name} transfer to ${(recipient?.firstName || 'a user')}`,
                            metadata: {
                                recipientId: receipientId,
                                recipientWalletId: receipient_Wallet.id,
                                currency: currency.ISO,
                                transferType: 'offchain'
                            }
                            },
                            {
                            userId: receipientId,
                            currency: currency.ISO,
                            amount: amountDecimal,
                            reference: response.reference,
                            status: 'SUCCESSFUL',
                            walletId: receipient_Wallet.id,
                            type: 'P2P_TRANSFER',
                            description: `${currency.name} transfer from ${(sender?.firstName || 'a user')}`,
                            metadata: {
                                senderId: userId,
                                senderWalletId: user_Wallet.id,
                                currency: currency.ISO,
                                transferType: 'offchain'
                            }
                            }
                        ]
                    });
 
                    // The original built these inline with `+` and no space before
                    // the ISO, so copy read "1.5USDC". Hoisted and spaced.
                    const display = `${DecimalUtil.roundForDisplay(amountDecimal, currency.ISO)} ${currency.ISO}`;
                    const recipientName = recipient?.firstName || 'a user';
                    const senderName = sender?.firstName || 'a user';
 
                    // One place to look if p2pTransfer's return shape ever moves.
                    // TS flags it here rather than three lines down.
                    const txId = response.transaction.id;
 
                    await Promise.all([
                        // for sender — TRANSFER_LANDED deep-links to /transaction/:txId
                        // and uses txId as its dedupe key, so it must be the
                        // VirtualTransaction id, never a TransferRequest id.
                        notificationService.notify(
                            userId,
                            {
                                kind:   'TRANSFER_LANDED',
                                txId,
                                amount: display,
                                to:     recipientName,
                            },
                            {
                                emailHtml: `Your transfer of <strong>${display}</strong> to ${recipientName} was successful.
                                    <br>Reference: ${response.reference}`,
                            },
                        ),
                        // for recipient — walletId, not txId. The recipient's side of
                        // a p2p transfer is a different row from the sender's, and
                        // `response.transaction` is the sender's. /wallet/:id always
                        // resolves (virtualAccount.id === wallet.id), so it is the
                        // safe link here.
                        notificationService.notify(
                            receipientId,
                            {
                                kind:     'DEPOSIT_CREDITED',
                                walletId: receipient_Wallet.id,
                                amount:   display,
                                ref:      response.reference,
                            },
                            {
                                emailHtml: `You have received <strong>${display}</strong> from ${senderName}. The funds are available in your wallet.`,
                            },
                        ),
                    ]);
 
 
                    try {
                        await createBeneficiary({
                            userId,
                            ISO: currency.ISO,
                            type: 'USER' as any,
                            user: {
                                userId: recipient?.id as string,
                                firstName: recipient?.firstName as string,
                                lastName: recipient?.lastName as string,
                                email: recipient?.email as string,
                                imgUrl: recipient?.photoUrl as string
                            }
                        });
                    } catch (beneficiaryError: any) {
                        // ✅ Don't fail the transfer if beneficiary creation fails
                        logger.warn('Failed to create beneficiary', {
                            reference: response.reference,
                            error: beneficiaryError.message
                        });
                    }
 
                    const postProcessDuration = Date.now() - postProcessStart;
                    logger.info('🔄 Background post-processing complete', {
                    reference: response.reference,
                    duration: `${postProcessDuration}ms`
                    });
 
                } catch (postError: any) {
                    logger.error('⚠️ Background post-processing failed (non-critical)', {
                    reference: response.reference,
                    error: postError.message
                    });
                    // Don't throw - transfer already succeeded
                }
            });
 
            const totalDuration = Date.now() - startTime;
                logger.info('✅ Offchain transfer COMPLETE', {
                reference: response.reference,
                totalDuration: `${totalDuration}ms`
            });
 
            // ✅ Return immediately after Tatum API succeeds
            return {
                success: true,
                reference: response.reference,
                // Surfaced so callers have the real VirtualTransaction id instead of
                // re-deriving it from the reference. Nothing consumes it yet.
                transactionId: response.transaction.id,
                amount: amountDecimal.toString(),
                currency: currency.ISO,
                senderWallet: user_Wallet.id,
                recipientWallet: receipient_Wallet.id
            };
 
        } catch (error: any) {
            const totalDuration = Date.now() - startTime;
 
            logger.error('🔴 Offchain transfer FAILED', {
                error: error.message,
                userId,
                receipientId,
                currencyId,
                amount,
                totalDuration: `${totalDuration}ms`,
                stack: error.stack
            });
            throw error;
        }
    }

    async direct_offchain_Transfer(payload: {
        userId: string;
        receipientId: string;
        currencyId: string;
        amount: string;
        narration?:string
    }) {
        const { userId, receipientId, currencyId, amount, narration } = payload;
        const startTime = Date.now();

        try {
            const amountDecimal = new Decimal(amount);

            if (amountDecimal.lessThanOrEqualTo(0)) {
            throw new Error('Transfer amount must be greater than 0');
            }

            logger.info('🔵 Direct offchain transfer START', {
            userId,
            receipientId,
            currencyId,
            amount: amountDecimal.toString()
            });

            // ============================================
            // STEP 1: FETCH DATA IN PARALLEL
            // ============================================
            const fetchStartTime = Date.now();

            const [currency, user_Wallet, receipient_Wallet] = await Promise.all([
                prisma.currency.findUnique({
                    where: { id: currencyId },
                    select: {
                    id: true,
                    type: true,
                    name: true,
                    ISO: true,
                    chain: true
                    }
                }),
                prisma.wallet.findFirst({
                    where: { userId, currencyId },
                    select: {
                    id: true,
                    userId: true,
                    currencyId: true,
                    availableBalance: true,
                    accountBalance: true
                    }
                }),
                prisma.wallet.findFirst({
                    where: { userId: receipientId, currencyId },
                    select: {
                    id: true,
                    userId: true,
                    currencyId: true,
                    availableBalance: true,
                    accountBalance: true
                    }
                })
            ]);

            const fetchDuration = Date.now() - fetchStartTime;
            logger.info('⏱️ Data fetch complete', { duration: `${fetchDuration}ms` });

            if (!currency) {
              throw new Error('Currency not found');
            }

            if (!user_Wallet) {
              throw new Error('User wallet not found');
            }

            if (!receipient_Wallet) {
                throw new Error(
                    `Recipient wallet not found for user ${receipientId} and currency ${currency.ISO}`
                );
            }

            // ============================================
            // STEP 2: VALIDATE BALANCE
            // ============================================
            const availableBalance = new Decimal(user_Wallet.availableBalance);

            if (availableBalance.lessThan(amountDecimal)) {
            throw new Error(
                `Insufficient balance. Available: ${availableBalance.toFixed(8)} ${currency.ISO}, Required: ${amountDecimal.toFixed(8)} ${currency.ISO}`
            );
            }

            // ============================================
            // STEP 3: EXECUTE OFFCHAIN TRANSFER
            // ============================================
            // const transferData = {
            //     senderAccountId: user_Wallet.id,
            //     recipientAccountId: receipient_Wallet.id, // ✅ Removed optional chaining
            //     amount: DecimalUtil.roundForDisplay(amountDecimal, currency.ISO),
            //     anonymous: false,
            //     compliant: false
            // };

            logger.info('📡 Executing offchain transfer', {
                from: user_Wallet.id,
                to: receipient_Wallet.id, // ✅ Removed optional chaining
                amount: amountDecimal.toString(),
                currency: currency.ISO
            });

            const apiStartTime = Date.now();

            // ✅ Add timeout to prevent hanging
            const response = await virtualAccountService.p2pTransfer({
                fromUserId: userId,
                toUserId: receipientId,
                amount,
                currency: currency?.ISO!,
                blockchain: currency?.chain ?? undefined,
                description: `Offchain transfer of ${currency?.ISO!}`,
            })

            // const paymentData = response.data;
            const apiDuration = Date.now() - apiStartTime;

            logger.info('🟢 Tatum API complete', {
                reference: response.reference,
                // status: response.status,
                duration: `${apiDuration}ms`
            });

            // ============================================
            // STEP 4: BACKGROUND POST-PROCESSING
            // ============================================
            setImmediate(async () => {
            const postProcessStart = Date.now();

            try {
                // Sync wallets in parallel
                await Promise.all([
                this.getAccount(user_Wallet.id),
                this.getAccount(receipient_Wallet.id) // ✅ Removed optional chaining & type assertion
                ]);

                // Create transaction records
                await prisma.transaction.createMany({
                data: [
                    {
                        userId: userId,
                        currency: currency.ISO,
                        amount: amountDecimal.negated(),
                        reference: response.reference,
                        status: 'SUCCESSFUL',
                        walletId: user_Wallet.id,
                        type: 'DEBIT_PAYMENT',
                        description: narration ? narration : `${currency.name} transfer to ${receipientId.slice(0, 8)}`,
                        metadata: {
                            recipientId: receipientId,
                            recipientWalletId: receipient_Wallet.id, // ✅ Removed optional chaining
                            currency: currency.ISO,
                            transferType: 'direct_offchain'
                        }
                    },
                    {
                        userId: receipientId,
                        currency: currency.ISO,
                        amount: amountDecimal,
                        reference: response.reference,
                        status: 'SUCCESSFUL',
                        walletId: receipient_Wallet.id, // ✅ Removed optional chaining
                        type: 'CREDIT_PAYMENT',
                        description: narration ? narration : `${currency.name} transfer from ${userId.slice(0, 8)}`,
                        metadata: {
                            senderId: userId,
                            senderWalletId: user_Wallet.id,
                            currency: currency.ISO,
                            transferType: 'direct_offchain'
                        }
                    }
                ]
                });

                const postProcessDuration = Date.now() - postProcessStart;
                    logger.info('🔄 Background post-processing complete', {
                    reference: response.reference,
                    duration: `${postProcessDuration}ms`
                });

            } catch (postError: any) {
                    logger.error('⚠️ Background post-processing failed (non-critical)', {
                    reference: response.reference,
                    error: postError.message
                });
            }
            });

            const totalDuration = Date.now() - startTime;
                logger.info('✅ Direct offchain transfer COMPLETE', {
                reference: response.reference,
                totalDuration: `${totalDuration}ms`
            });

            return {
                success: true,
                reference: response.reference,
                amount: amountDecimal.toString(),
                currency: currency.ISO,
                senderWallet: user_Wallet.id,
                recipientWallet: receipient_Wallet.id // ✅ Removed optional chaining
            };

        } catch (error: any) {
            const totalDuration = Date.now() - startTime;
            logger.error('🔴 Direct offchain transfer FAILED', {
                error: error.message,
                userId,
                receipientId,
                currencyId,
                amount,
                totalDuration: `${totalDuration}ms`,
                stack: error.stack
            });
            throw error;
        }

    }

    async bank_Transfer(payload:{
        account_number: string,
        bank_code: string, 
        recipient_name: string,
        endpoint: string
    })
    {
        const {account_number,bank_code,recipient_name,endpoint} = payload

        const data = {
            account_number,
            bank_code,
            recipient_name
        }

        const response = await axios.post(endpoint, data)
        console.log('qorepay transfer response',response.data)
        const result = response.data

        return result
    }

    private async processMomoPayment(payload: any) {
        // Implement MOMO payment
        throw new Error('MOMO payment not implemented');
    }

    /**
     * Initiate bank withdrawal notifying the user
    */
    async direct_bank_Transfer(payload:{
        userId:string,
        currencyId:string,

        amount:string,
        email:string, 
        phone:string,
     
        account_number: string,
        bank_code: string, 
        recipient_name: string
     
    })
    {
        const {amount,currencyId, userId} = payload

        try {

            const wallet = await prisma.wallet.findFirst({
                where:{
                userId,
                currencyId
                },
                include:{
                currency: true
                }
            })

            if(!wallet){
                console.log('---------Wallet not found--------')
                throw new Error('Wallet not found - wallet required');
            }

            const result = await qorepayService.bank_Transfer({
                ...payload, 
                walletId: wallet.id, 
                currency: wallet?.currency?.ISO as string
            })

            console.log('---------Wallet to bank withdrawal initiated--------')

            // deduct amount from wallet
            // // debit user wallet
            // await this.debit_Wallet(amount as any, wallet?.id as string)

            // // record transaction
            // await prisma.transaction.create({
            //     data:{
            //     userId,
            //     currency: wallet?.currency?.ISO,
            //     amount,
            //     reference: result.id,
            //     status: 'PENDING',
            //     walletId: wallet?.id,
            //     type:'FIAT_WITHDRAWAL',
            //     description:`${currency} bank withdrawal transfer`
            //     }
            // })  

            return result

        } catch (error:any) {
            logger.error('Bank withdrawal failed:', error);
            throw error;
        }

        

        
    }

    async depositFiat(payload:{
        currency: string,
        amount: number, 
        email: string,
        userId: string,
        walletId: string,
        method?: string
    })
    {
        const { currency, amount, email, userId, walletId, method } = payload
        
        // const details = await qorepayService.deposit_via_Url({
        //     currency,
        //     amount, 
        //     email,
        //     userId,
        //     walletId
        // })

        const details = await qorepayService.deposit_via_Bank({
            currency,
            amount, 
            email,
            userId,
            walletId
        })
    
        return details
    }

    /**
     * process and returns preferred method details for payment for anonymous order
    */
    async getPaymentMethod(payload: {
        currency: string;
        amount: number;
        email: string;
        userId: string;
        walletId: string;
        method?: string;
        awaitingId?: string;
    }) {
        const { method = 'BANK_TRANSFER' } = payload;

        // Add timeout to prevent hanging
        const timeoutPromise = new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error('Payment method timeout')), 8000)
        );

        try {
        switch (method) {
            case 'BANK_TRANSFER':
            return await Promise.race([
                qorepayService.deposit_via_Bank(payload),
                timeoutPromise
            ]);

            case 'MOMO':
            return await Promise.race([
                this.processMomoPayment(payload),
                timeoutPromise
            ]);

            default:
            return await Promise.race([
                qorepayService.deposit_via_Bank(payload),
                timeoutPromise
            ]);
        }
        } catch (error) {
        logger.error('Payment method failed:', { method, error });
          throw error;
        }
    }


    async getRate(currency: string, basePair: string) {
        const response = await tatumAxios.get(`/tatum/rate/${currency}?basePair=${basePair}`);
        const result = response.data;
        console.log('fetched rate',result)
        try {
            // ✅ Use Decimal for financial calculations
            const value = new Decimal(result.value);
            
            return {
                ...result,
                value: value.toFixed(2), // Decimal's toFixed works correctly
                rawValue: value.toString() // Keep full precision
            };
        } catch (error) {
            throw new Error(`Invalid rate value received: ${result.value}`);
        }
    }

    /**
     * Sync and returns wallet data including balances
    */
    async getAccount(id: string) {
        try {
            // ✅ Single query - fetch Tatum data with wallet info in one transaction
            const [account, wallet] = await Promise.all([
                virtualAccountService.getAccountById(id), // ✅ Use service method to get account details
                prisma.wallet.findUnique({
                    where: { id },
                    select: {
                        id: true,
                        currency: {
                            select: {
                                ISO: true,
                                isStablecoin: true
                            }
                        }
                    }
                })
            ]);

            if (!wallet) throw new Error(`Wallet ${id} not found`);

            // const result = tatumResponse.data;
            const currencyISO = wallet.currency?.ISO || 'USDC';

            /**
             * roundForSTORAGE, not roundForDisplay.
             *
             * These two values go straight into Wallet.accountBalance and
             * Wallet.availableBalance, which are Decimal(20,8) storage
             * columns — not a response body. Display rounding here truncated
             * the cached balance of every currency whose display precision
             * is coarser than its storage precision: SOL, TRX, MATIC, XRP,
             * DOGE and ADA are all display 2 / storage 6, so four decimals
             * were lost on each visit to this route. USDC, USD, NGN, BTC and
             * ETH were unaffected, their two precisions being equal.
             *
             * virtualAccountService.syncWalletCache() writes the same two
             * columns from the same ledger fields on the payout path. Two
             * writers of one column must round identically or the column
             * changes value depending on which one touched it last.
             */
            const accountBalance = DecimalUtil.roundForStorage(
                account.balance || 0,
                currencyISO
            ).toString();

            const availableBalance = DecimalUtil.roundForStorage(
                account.available || 0,
                currencyISO
            ).toString();

            // ✅ Single update with all data
            return await prisma.wallet.update({
                where: { id },
                data: {
                    frozen: account.status !== 'ACTIVE' ? true : false,
                    accountBalance,
                    availableBalance,
                    updatedAt: new Date()
                },
                include: {
                    currency: {
                        select: {
                            id: true,
                            name: true,
                            ISO: true,
                            type: true,
                            imgUrl: true,
                            chain: true,
                            chainImgUrl: true,
                            flagEmoji: true,
                            isStablecoin: true
                        }
                    },
                    bankDetails: true
                }
            });

        } catch (error: any) {
            logger.error('Wallet sync failed', {
                walletId: id,
                error: error.message
            });
            throw error;
        }
    }

    async authorize_Withdrawal(currency: string,amount:number, email:string, phone:string)
    {
        const data = {
            client: {
                email,
                phone
              },
              payment: {
                amount: amount * 100,
                currency,
                description: `${currency} withdrawal `,
              },
              sender_name:'Vyre Africa',
              brand_id: config.QOREPAY_BRAND_ID,
        }

        const response = await qorepayAxios.post(`/payouts/`, data)
        console.log('first response',response.data)
        const result = response.data

        const registered = await axios.get(result?.execution_url)
        const payment = registered.data

        // const paymentDetails ={
        //     banks: payment?.detail.data,
        //     url: payment?.payout_url,
        // }

        if(payment?.status === 'error'){
            return null
        }

        return payment?.payout_url
    }

    async debit_Wallet(amount: number, accountId: string){

        const response = await virtualAccountService.debitAccount({
            accountId,
            amount: String(amount)
        })

        const wallet = await this.getAccount(accountId)

        return wallet
        
    }

    async credit_Wallet(amount: number, accountId: string){

        console.log('crediting wallet', accountId)

        const response = await virtualAccountService.creditAccount({
            accountId,
            amount: String(amount)
        })
        // sync wallet
        const wallet = await this.getAccount(accountId)

        return wallet
    }

    // async handleFiatCredit(payload:{amount:number,accountId: string}){
    //     const {amount, accountId} = payload

    //     await this.credit_Wallet(amount,accountId)

        
    // }

    async block_Amount(amount: number, accountId: string){

        const blockResponse = await virtualAccountService.createBlock( {
            accountId,
            amount: String(amount),
            description: 'order amount blocked'
        })

        console.log(blockResponse.id)

        console.log('amount blocked')

        return blockResponse.id
        
    }

    async unblock_Transfer(amount:number | string, blockId:string, recipientAccountId:string){

        const startTime = Date.now();

        try {

            logger.info('🔵 Unblock transfer START', { 
                blockId, 
                recipientAccountId,
                amount: String(amount)
            });

            const blockResponse = await virtualAccountService.transferFromBlock({
                blockId,
                toAccountId: recipientAccountId,
                amount: String(amount),
                description: `Unblock transfer of ${amount} to account ${recipientAccountId}`
            });

            const duration = Date.now() - startTime;

            logger.info('🟢 Unblock transfer API complete', {
                blockId,
                duration: `${duration}ms`
            });

            // ✅ Skip wallet sync - not needed immediately
            // Wallet balance is already updated by Tatum
            // Sync in background if needed
            setImmediate(() => {
                this.getAccount(recipientAccountId).catch(err =>
                    logger.error('Background wallet sync failed (non-critical)', {
                    recipientAccountId,
                    error: err.message
                    })
                );
            });

            const totalDuration = Date.now() - startTime;
            logger.info('✅ Unblock transfer COMPLETE', {
                blockId,
                totalDuration: `${totalDuration}ms`
            });

            return {
                success: true,
                blockId,
                recipientAccountId
            }; 

        } catch (error: any) {

            const duration = Date.now() - startTime;
            logger.error('🔴 Unblock transfer FAILED', {
                blockId,
                recipientAccountId,
                duration: `${duration}ms`,
                error: error.message,
                stack: error.stack
            });

          throw error;
        }


    }

    async unblock_Amount(blockId:string){

        const blockResponse = await virtualAccountService.unblock(blockId)
        console.log(blockResponse)

        return blockResponse
        
    }

    async deletePaymentAccountById(accountId: string): Promise<boolean> {
        try {
          // First try to delete from fiat accounts
          const deletedFiatAccount = await prisma.fiatAccount.deleteMany({
            where: {
              id: accountId
            }
          })
      
          // If a fiat account was deleted, return true
          if (deletedFiatAccount.count > 0) {
            return true
          }
      
          // If no fiat account was found, try crypto accounts
          const deletedCryptoAccount = await prisma.cryptoAccount.deleteMany({
            where: {
              id: accountId
            }
          })
      
          // Return true if a crypto account was deleted
          return deletedCryptoAccount.count > 0
        } catch (error) {
          console.error('Error deleting account:', error)
          return false
        }
    }

    async queue(payload:{
        transferId: string,
        type: 'OFFCHAIN' | 'BLOCKCHAIN' | 'BANK',
    }){

        const {
            transferId,
            type
        } = payload

        if(type === 'OFFCHAIN'){
            return await this.generalQueue.add('offchain-transfer', {
                transferId,
            },
                {
                    attempts: 1, // No retries - fail fast and notify user
                    backoff: {
                    type: 'exponential',
                    delay: 5000 // 3s first retry, 6s if there were more
                    }
                }
            );
        }

        if(type === 'BLOCKCHAIN'){

            return await this.generalQueue.add('blockchain-transfer', {
                transferId
            });
        }

        if(type === 'BANK'){

            return await this.generalQueue.add('bank-transfer', {
                transferId
            });
        }

    }

    // called by worker
    async handle_Vyre_Transfer(transferId: string) {
        try {
            // ✅ Update status to PROCESSING if PENDING, else exit
            const updated = await prisma.transferRequest.updateMany({
                where: {
                    id: transferId,
                    status: 'PENDING'
                },
                data: {
                    status: 'PROCESSING'
                }
            });
    
            if (updated.count === 0) {
                logger.warn('Transfer already being processed or completed', { transferId });
                return;
            }
    
            // ✅ Fetch transfer request (no status filter)
            const transferRequest = await prisma.transferRequest.findUnique({
                where: { id: transferId }
            });
    
            if (!transferRequest) {
                logger.error('Transfer request not found', { transferId });
                return;
            }
    
            // ✅ Validate vyre data exists
            if (!transferRequest.vyre) {
                throw new Error('Invalid transfer request - missing vyre transfer data');
            }
    
            const { amount, currencyId, recipient_id, currencyISO } = transferRequest.vyre as {
                amount: string;
                currencyId: string;
                recipient_id: string;
                idempotencyKey: string;
                currencyISO: string;
            };
    
            // ✅ Execute the transfer
            // Sends both success notifications itself (sender TRANSFER_LANDED,
            // recipient DEPOSIT_CREDITED) from its own background block, which is why
            // there is no success notify here. `currencyISO` above is consequently
            // unused on this path — see the note at the bottom of this file.
            const result = await this.offchain_Transfer({
                userId: transferRequest.userId,
                receipientId: recipient_id,
                currencyId,
                amount
            });
    
            // ✅ Mark as completed
            await prisma.transferRequest.update({
                where: { id: transferId },
                data: {
                    status: 'COMPLETED',
                    completedAt: new Date(),
                    reference: result?.reference
                }
            });
    
            logger.info('Transfer completed successfully', {
                transferId,
                reference: result.reference
            });
    
            return result;
    
        } catch (error: any) {
            logger.error('Transfer handler failed', {
                transferId,
                error: error.message,
                stack: error.stack
            });
    
            // ✅ Safe status update
            try {
                await prisma.transferRequest.update({
                    where: { id: transferId },
                    data: {
                        status: 'FAILED',
                        errorMessage: error?.message,
                        failedAt: new Date()
                    }
                });
            } catch (dbError: any) {
                logger.error('Failed to update transfer status to FAILED', {
                    transferId,
                    originalError: error.message,
                    dbError: dbError.message
                });
            }
    
            // ✅ Send failure notification (non-blocking)
            setImmediate(async () => {
                try {
                    // Fetch user data if not available
                    const transfer = await prisma.transferRequest.findUnique({
                        where: { id: transferId },
                        select: { userId: true, amount: true, vyre: true }
                    });
    
                    // The guard has to come BEFORE the destructure. `transfer?.vyre` is
                    // `undefined` when the row is missing, and destructuring `undefined`
                    // throws — the `as` cast is erased at runtime. So the old
                    // `if (transfer)` sitting below the destructure could never run; a
                    // missing row surfaced as "Failed to send failure notification"
                    // instead of the real reason.
                    if (!transfer) {
                        logger.warn('Transfer row gone before failure notification', { transferId });
                        return;
                    }
    
                    const { currencyISO, idempotencyKey } = (transfer.vyre ?? {}) as {
                        amount: string;
                        currencyId: string;
                        recipient_id: string;
                        idempotencyKey: string;
                        currencyISO: string;
                    };
    
                    const display = `${transfer.amount} ${currencyISO ?? ''}`.trim();
    
                    // TRANSFER_FAILED renders /transaction/${txId} and uses txId as the
                    // dedupe key, so it must be a VirtualTransaction id. `transferId` is
                    // a TransferRequest id — a different table. Passing it would open a
                    // screen that finds nothing AND key the replay guard on the wrong
                    // row.
                    //
                    // There is no transaction id in scope on this path: if p2pTransfer
                    // threw, no VirtualTransaction was ever created. So this lookup
                    // legitimately finds nothing for most failures and the fallback is
                    // the normal path, not a bug. It only resolves when the failure came
                    // after p2pTransfer returned — i.e. in the transferRequest.update
                    // above — and then handleNuvionEvent's convention (VirtualTransaction
                    // keyed by the transfer's idempotencyKey) is the one worth trying.
                    const vtx = idempotencyKey
                        ? await prisma.virtualTransaction.findFirst({
                            where: { reference: idempotencyKey },
                        })
                        : null;
    
                    if (vtx) {
                        await notificationService.notify(
                            transfer.userId,
                            {
                                kind:   'TRANSFER_FAILED',
                                txId:   vtx.id,
                                amount: display,
                                // This block never loads the beneficiary — only
                                // recipient_id, which is a user id, not a name.
                                to:     'the recipient',
                                // `reason` is deliberately omitted. error.message is an
                                // exception string, not copy: a Prisma P2002 or a raw
                                // vendor code on a lock screen reads worse than no
                                // reason at all. The email below still carries it.
                            },
                            {
                                emailHtml: `Your transfer of <strong>${display}</strong> could not be completed.
                                    <br>Reason: ${error?.message}
                                    <br>Please try again or contact support.`,
                            },
                        );
                    } else {
                        logger.warn('No VirtualTransaction for Vyre transfer — notifying without a deep link', {
                            transferId,
                            idempotencyKey,
                        });
                        await notificationService.queue({
                            userId: transfer.userId,
                            title: 'Transfer Failed',
                            type: 'GENERAL',
                            content: `Your transfer of ${display} failed.  Reason: ${error?.message}. Please try again or contact support`
                        });
                    }
                } catch (notifError: any) {
                    logger.error('Failed to send failure notification', {
                        transferId,
                        error: notifError.message
                    });
                }
            });
    
            throw error;
        }

    }
 
    // ─────────────────────────────────────────────────────────────────────────────
    // Left alone, on purpose
    //
    // 1. The re-throw at the end of handle_Vyre_Transfer is safe. It propagates to
    //    BullMQ, which retries; the retry's updateMany looks for status PENDING and
    //    the row is now FAILED, so it count-zeroes and returns. One notification,
    //    not two.
    //
    // 2. `currencyISO` on the success path of handle_Vyre_Transfer is now unused.
    //    Left in the destructure rather than removed, because taking it out is the
    //    kind of tidy-up that hides the real question: whether offchain_Transfer's
    //    two notifications are the only ones this rail should send. If they are,
    //    delete it.
    //
    // 3. prisma.transaction.createMany in offchain_Transfer writes to the wrong
    //    table for deep links but is otherwise untouched — it is presumably what
    //    the activity feed reads, and changing which table a P2P transfer records
    //    into is not a notification change.
    // ─────────────────────────────────────────────────────────────────────────────
    
    // called by worker
    async handle_Blockchain_Transfer(transferId: string)
    {
        try {

            // ✅ Update status to PROCESSING if PENDING, else exit
            const updated = await prisma.transferRequest.updateMany({
                where: { 
                    id: transferId,
                    status: 'PENDING'
                },
                data: { 
                    status: 'PROCESSING'
                }
            });

            if (updated.count === 0) {
                logger.warn('Transfer already being processed or completed', { transferId });
                return;
            }

            // ✅ Fetch transfer request (no status filter)
            const transferRequest = await prisma.transferRequest.findUnique({
                where: { id: transferId }
            });

            if (!transferRequest) {
                logger.error('Transfer request not found', { transferId });
                return;
            }

            // ✅ Validate transfer data exists
            if (!transferRequest.crypto) {
                throw new Error('Invalid transfer request - missing crypto transfer data');
            }

            const { amount, currencyId, address, destinationTag, currencyISO, chain } = transferRequest.crypto as {
                amount: string;
                currencyId: string;
                address: string; 
                destinationTag: number | null;
                idempotencyKey: string;
                currencyISO: string;
                chain: string;
            };

            const result = await this.blockchain_Transfer({
                userId: transferRequest.userId,
                currencyId,
                amount,
                address,
                destination_Tag: destinationTag as number
            });

            // ✅ Mark as completed 
            await prisma.transferRequest.update({
                where: { id: transferId },
                data: { 
                    status: 'COMPLETED',
                    completedAt: new Date(),
                    reference: result?.reference
                }
            });

            // ✅ Background post-processing (doesn't block return)
            setImmediate(async () => {
                try {

                    // Create beneficiary
                    await createBeneficiary({
                        userId: transferRequest.userId,
                        ISO: currencyISO,
                        type: 'CRYPTO' as any,
                        crypto: { address, chain }
                    });

                    logger.info('Background post-processing complete', { transferId });
                } catch (bgError: any) {
                    logger.error('Background post-processing failed (non-critical)', {
                        transferId,
                        error: bgError.message
                    });
                }
            });

            logger.info('Transfer completed successfully', {
                transferId,
                reference: result?.reference
            });

            return result

        } catch (error:any) {

            logger.error('Transfer handler failed', {
                transferId,
                error: error.message,
                stack: error.stack
            });

            // ✅ Safe status update
            try {
                await prisma.transferRequest.update({
                    where: { id: transferId },
                    data: { 
                        status: 'FAILED',
                        errorMessage: error?.message,
                        failedAt: new Date() 
                    }
                });
            } catch (dbError: any) {
                logger.error('Failed to update transfer status to FAILED', {
                    transferId,
                    originalError: error?.message,
                    dbError: dbError?.message
                });
            }

            // ✅ Send failure notification (non-blocking)
            setImmediate(async () => {
                try {
                    // Fetch user data if not available
                    const transfer = await prisma.transferRequest.findUnique({
                        where: { id: transferId },
                        select: { userId: true, amount: true, crypto: true }
                    });

                    const { amount, currencyId, address, destinationTag, currencyISO, chain } = transfer?.crypto as {
                        amount: string;
                        currencyId: string;
                        address: string; 
                        destinationTag: number | null;
                        idempotencyKey: string;
                        currencyISO: string;
                        chain: string;
                    };

                    if (transfer) {
                        await notificationService.queue({
                            userId: transfer.userId,
                            title: 'Transfer Failed',
                            type: 'GENERAL',
                            content: `Your transfer of ${transfer.amount} ${currencyISO} failed. Reason: ${error?.message}. Please try again or contact support.`
                        });
                    }
                } catch (notifError: any) {
                    logger.error('Failed to send failure notification', {
                        transferId,
                        error: notifError.message
                    });
                }
            });

            throw error;

        }

        
        
    }

    // called by worker
    async handle_Bank_Transfer(transferId: string)
    {

        interface BankTransferData {
              amount: string;
              currencyId: string;
              email: string;
              phone: string;
              account_number: string;
              bank_code: string;
              bank_name: string;
              account_name: string;
              idempotencyKey: string;
              currencyISO: string;
              swiftCode?: string; // For international transfers
              iban?: string; // For European banks
              routingNumber?: string; // For US banks
              sortCode?: string;
        }

        try {
            // ✅ Update status to PROCESSING if PENDING, else exit
            const updated = await prisma.transferRequest.updateMany({
                where: { 
                    id: transferId,
                    status: 'PENDING'
                },
                data: { 
                    status: 'PROCESSING'
                }
            });

            if (updated.count === 0) {
                logger.warn('Transfer already being processed or completed', { transferId });
                return;
            }

            // ✅ Fetch transfer request (no status filter)
            const transferRequest = await prisma.transferRequest.findUnique({
                where: { id: transferId }
            });

            if (!transferRequest) {
                logger.error('Transfer request not found', { transferId });
                return;
            }

            // ✅ Validate transfer data exists
            if (!transferRequest.bank) {
                throw new Error('Invalid transfer request - missing bank transfer data');
            }


            const { 
                amount, currencyId, email, phone, 
                account_number, bank_code, bank_name, 
                account_name, currencyISO, swiftCode, 
                iban, routingNumber, sortCode 
            } = transferRequest.bank as unknown as BankTransferData;

            const result = await this.direct_bank_Transfer({
                userId: transferRequest.userId,
                currencyId,
                amount,
                
                email, 
                phone,
            
                account_number,
                bank_code, 
                recipient_name: account_name
            });

            // ✅ Mark as completed 
            await prisma.transferRequest.update({
                where: { id: transferId },
                data: { 
                    status: 'COMPLETED',
                    completedAt: new Date(),
                    reference: result?.id
                }
            });

            // ✅ Background post-processing (doesn't block return)
            setImmediate(async () => {
                try {

                    await notificationService.queue({
                        userId: transferRequest.userId, 
                        title: 'Transfer Sent',
                        content: `Your bank transfer of <strong>${DecimalUtil.roundForDisplay(amount, currencyISO)} ${currencyISO}</strong> to ${account_name} (${bank_name}) was successful.
                                    <br>Reference: ${result.id}
                                    <br>Account: ${account_number.slice(0, 4)}****${account_number.slice(-4)}`,
                        type: 'GENERAL'
                    });

                    // Create beneficiary
                    await createBeneficiary({
                        userId: transferRequest.userId,
                        ISO: currencyISO,
                        type: 'BANK' as any,
                        bank: { 
                            accountNumber: account_number,
                            accountName: account_name,
                            bankName: bank_name,
                            bankCode: bank_code, // Optional - not all countries use bank codes
                            swiftCode, // For international transfers
                            iban, // For European banks
                            routingNumber, // For US banks
                            sortCode // For UK banks 
                        }
                    });

                    logger.info('Background post-processing complete', { transferId });
                } catch (bgError: any) {
                    logger.error('Background post-processing failed (non-critical)', {
                        transferId,
                        error: bgError.message
                    });
                }
            });

            logger.info('Transfer completed successfully', {
                transferId,
                reference: result?.id
            });

            return result


        } catch (error:any) {

            logger.error('Transfer handler failed', {
                transferId,
                error: error.message,
                stack: error.stack
            });

            // ✅ Safe status update
            try {
                await prisma.transferRequest.update({
                    where: { id: transferId },
                    data: { 
                        status: 'FAILED',
                        errorMessage: error?.message,
                        failedAt: new Date()
                    }
                });
            } catch (dbError: any) {
                logger.error('Failed to update transfer status to FAILED', {
                    transferId,
                    originalError: error.message,
                    dbError: dbError.message
                });
            }

            // ✅ Send failure notification (non-blocking)
            setImmediate(async () => {
                try {
                    // Fetch user data if not available
                    const transfer = await prisma.transferRequest.findUnique({
                        where: { id: transferId },
                        select: { userId: true, amount: true, bank: true }
                    });

                    const {currencyISO} = transfer?.bank as unknown as BankTransferData;

                    if (transfer) {
                        await notificationService.queue({
                            userId: transfer.userId,
                            title: 'Transfer Failed',
                            type: 'GENERAL',
                            content: `Your transfer of ${transfer.amount} ${currencyISO} failed.  Reason: ${error?.message}. Please try again or contact support`
                        });
                    }
                } catch (notifError: any) {
                    logger.error('Failed to send failure notification', {
                        transferId,
                        error: notifError.message
                    });
                }
            });

            throw error;


        }

        
        
    }

   

    
}

export default new WalletService()