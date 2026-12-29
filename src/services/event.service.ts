import { Request, Response } from 'express';
import { CHAIN_CONFIG } from '../config/blockchain.config';

/**
 * The largest single deposit this system will credit without a human.
 *
 * Not a risk limit — a SANITY limit. Its job is to catch a number that is
 * wrong by six or eighteen orders of magnitude, which is what raw token
 * units look like when they reach a field expecting a decimal amount.
 *
 * Deliberately generous: a real deposit above this is refused and logged at
 * error, and somebody looks at it. That is the correct handling for both a
 * scaling bug and a genuinely large transfer.
 *
 * Override with MAX_PLAUSIBLE_DEPOSIT when a real one needs to go through.
 */
const MAX_PLAUSIBLE_DEPOSIT = Number(process.env.MAX_PLAUSIBLE_DEPOSIT ?? 500_000);
import { Prisma } from '@prisma/client';
import prisma from '../config/prisma.client';
import { OrderType, AwaitingStatus, Awaiting, Wallet, Currency } from '@prisma/client';
import walletService from './wallet.service';
import orderService from './order.service';
import ablyService from './ably.service';
import Decimal from 'decimal.js';
import { hasSufficientBalance, amountSufficient } from '../utils';
import { Queue } from 'bullmq'; // Using BullMQ for job queue
import config from '../config/env.config';
import logger from '../config/logger'
import notificationService from './notification.service';
import connection from '../config/redis.config';
import anonService from './anon.service';
import { DecimalUtil } from './decimal.util';
import orderslotService from './orderslot.service';
import sweepService from './sweep.service';
import gaspumpService from './gaspump.service';
import virtualAccountService from './virtualAccount.service';
import { currency } from '../globals';
import { trackKycUsage, kycRatePerUsd } from '../services/kycLimits.service';
import { getAccount } from './nuvion.service';
import { toNuvionCurrencyCode } from './nuvionpayout.service';
import internalOfframpService from './internalOfframp.service';

import { scheduleReplenishmentForPayout } from './nuvionpayout.service';
import { depositEventFromNuvion, handleDepositConfirmed } from './treasuryConversion.service';

// Both the tier numbers and the notification copy come from the limits
// table — the same file the enforcement check reads, so there is exactly one
// place a tier or a limit is written down. Adjust the import path to
// wherever that file lives in this repo.
import { TIER_FOR_GRANT, upgradeMessage } from '../services/kycLimits.service';



  // {
  //   "address": "0xF64E82131BE01618487Da5142fc9d289cbb60E9d",
  //   "amount": "0.001",
  //   "asset": "ETH",
  //   "blockNumber": 2913059,
  //   "counterAddress": "0x690B9A9E9aa1C9dB991C7721a92d351Db4FaC990",
  //   "txId": "0x062d236ccc044f68194a04008e98c3823271dc26160a4db9ae9303f9ecfc7bf6",
  //   "type": "native",
  //   "chain": "ethereum-mainnet",
  //   "subscriptionType": "ADDRESS_EVENT"
  // }

//   {
// 	"chain": "base-mainnet",
// 	"type": "native",
// 	"address": "0xb0a7a90ec013d3897a8a861bb499fad985936e81",
// 	"counterAddress": "0xf6efbde3b57ff9413c8262315ab0ca350881b1e1",
// 	"amount": "0.0004",
// 	"asset": "ETH_BASE",
// 	"currency": "ETH_BASE",
// 	"subscriptionId": "699d1ef9f927dbe59141fa4a",
// 	"subscriptionType": "ADDRESS_EVENT",
// 	"txId": "0x565fd6d8a6a8dd988bde406d360359e68eeda90412474ce2ff525eb83af8b8d5",
// 	"blockNumber": 43876905,
// 	"timestamp": 1774543157000
// }

// {
// 	"chain": "base-mainnet",
// 	"type": "token",
// 	"address": "0xf6efbde3b57ff9413c8262315ab0ca350881b1e1",
// 	"counterAddress": "0xc7263ca36bf6cf7cb6c94ad47b4638a40192f487",
// 	"amount": "2.5",
// 	"asset": "0x9e023532926d8f39f14f5242cd364787a090a0f0",
// 	"currency": "ETH_BASE",
// 	"contractAddress": "0x9e023532926d8f39f14f5242cd364787a090a0f0",
// 	"tokenId": "2500000",
// 	"subscriptionId": "694debfef186c15820f75302",
// 	"subscriptionType": "ADDRESS_EVENT",
// 	"txId": "0x81813e112285d2a5b6776346ca7d32f2cfe6dfee38754248e6b220cdadcc9803",
// 	"blockNumber": 43853661,
// 	"timestamp": 1774496669000
// }

  interface QorepayDVAPayload {
      payment_intent_id: string;
      reference: string;
      paid_amount: number;
      fees: number;
      currency: string;
      provider: 'PAYSTACK' | 'FLUTTERWAVE' | string;
      channel: 'TRANSFER' | 'CARD' | 'BANK' | string;
      customer_id: string;
      dva: {
        id: string;
        account_number: string;
        account_name: string;
        bank_name: string;
        customer_id: string;
      };
  }

  interface QorepayPurchasePayload {
    reference: string;
    brand_id: string;
    amount: number;
    currency: string;
    status: string;
    fees: number;
    customer: {
      name: string;
      email: string;
    };
    metadata: any;
  }

  interface QorepayVirtualAccount {
    id: string;
    account_number: string;
    account_name: string;
    bank_name: string;
    status: string;
    customer_id: string;
    merchant_id: string;
  }

  function toDecimal(value: number | string | Decimal): Decimal {
    return new Decimal(value.toString());
  }

class eventService {

  private orderProcessingQueue: Queue;  

  constructor() {
    // Initialize the processing queue
    this.orderProcessingQueue = new Queue('general-process', {
      connection
    });
  }

  // private async processRefundJob(jobData: { 
  //   awaitingId: string;
  //   senderAddress: string;
  //   currencyType: string;
  // }) {
  //   const { awaitingId, senderAddress, currencyType } = jobData;

  //   try {
  //     const awaiting = await prisma.awaiting.findUnique({
  //       where: { id: awaitingId },
  //       include: {
  //         wallet: true
  //       }
  //     });

  //     if (!awaiting) {
  //       throw new Error(`Awaiting record ${awaitingId} not found`);
  //     }

  //     if (currencyType === "CRYPTO") {
  //       await walletService.blockchain_Transfer({
  //         userId: awaiting?.userId as string,
  //         currencyId: awaiting?.currencyId as string,
  //         amount: Number(awaiting.wallet?.availableBalance),
  //         address: senderAddress
  //       });
  //     } else {
  //       // FIAT refund logic would go here
  //     }

  //     await prisma.awaiting.update({
  //       where: { id: awaitingId },
  //       data: { status: 'REFUNDED' }
  //     });

  //     await ablyService.awaiting_Order_Update(awaitingId);

  //   } catch (error) {
  //     console.error(`Refund failed for ${awaitingId}:`, error);
  //     throw error;
  //   }
  // }

  async queue(payload:{
   
    // QorePay_Event?: 'purchase' | 'payout';
    QorePay_Event?: 'transaction.created' | 'dva.created' | 'purchase.success' | 'purchase.failed' | 'payout.pending' | 'payout.completed' | 'payout.failed' | 'payment.expired' | 'payment.failed' | 'payment.success';
    data?: object;

    Tatum_Address?: string;
    Tatum_CounterAddress?: string;
    Tatum_Chain?: string; 
    Tatum_Type?: string;
    Tatum_ContractAddress?: string;
    Tatum_Asset?: string;
    Tatum_Amount?: any;
    Tatum_SubscriptionId?: string;
    Tatum_EventType?: string;
    Tatum_TxId?: string;
    Tatum_currency?: string;


    type: 'TATUM' | 'QOREPAY' | 'FERN'
  }){
    console.log('new event queue', payload)

    const {
      type, 
      QorePay_Event, 
      data,
      
      Tatum_Address, 
      Tatum_CounterAddress,
      Tatum_Chain,
      Tatum_Type,
      Tatum_ContractAddress,
      Tatum_Asset,
      Tatum_Amount, 
      Tatum_SubscriptionId, 
      Tatum_EventType,
      Tatum_currency,
      Tatum_TxId
    } = payload


    if(type === 'QOREPAY'){
      return await this.orderProcessingQueue.add('Qorepay_Event', {
        event: QorePay_Event,
        data
      });
    }

    if(type === 'TATUM'){
      return await this.orderProcessingQueue.add('Tatum_Event', {
        address: Tatum_Address,
        counterAddress: Tatum_CounterAddress,

        chain: Tatum_Chain,
        type: Tatum_Type,
        contractAddress: Tatum_ContractAddress,
        asset: Tatum_Asset,

        amount: Tatum_Amount,
        subscriptionId: Tatum_SubscriptionId,
        eventType: Tatum_EventType,
        txId: Tatum_TxId,
        currency: Tatum_currency

        
      });
    }

  }



  public async handleQorepayEvent(payload: {
    // event: 'purchase' | 'payout';
    event: 'transaction.created'| 'dva.created' | 'purchase.success' | 'purchase.failed' | 'payout.pending' | 'payout.completed' | 'payout.failed' | 'payment.expired' | 'payment.failed' | 'payment.success';
    data: any;
  }) {
    const {event, data} = payload;


    try {

      if(event ==='dva.created'){
        const result = await this.handle_DVA_Created(data)
        return result
      }

      // FOR DVA DEPOSITS
      if(event === 'transaction.created'){
        const result = await this.handle_DVA_Event(data)
        return result
      } 

      // FOR FIAT DEPOSITS
      if(event === 'purchase.success'){
        const result = await this.handleFiatEvent({event:'CREDIT', data })
        return result
      } 
        
      if(event === 'purchase.failed'){
        const result = await this.handleFiatEvent({event:'CREDIT_FAILED', data })
        return result
      }


      // FOR FIAT WITHDRAWALS OR PAYOUTS
      if(event === 'payout.pending'){
        return { status: 'processed', action: 'wallet-payout-created' }
      }

      if(event === 'payout.completed'){
        const result = await this.handleFiatEvent({event:'DEBIT', data })
        return result
      }
        
      if(event === 'payout.failed'){
        const result = await this.handleFiatEvent({event:'DEBIT_FAILED', data })
        return result
      }

     

    } catch (error:any) {
      logger.error(`Error handling webhook for : ${data.reference}:`, error);
      console.error('Error handling webhook:', error);
      throw error;
    }
  }

  public async handleTatumEvent(payload: {
    address: string;
    counterAddress: string;
    chain: string;
    type: string;
    contractAddress?: string;
    asset: string;


    amount: any;
    subscriptionId: string;
    txId: string;
    eventType: string;
    currency?: string;

  }) {
    console.log('-----------Tatum event received------------')
    console.log(payload)

    const {
      address, 
      amount, 
      subscriptionId, 
      type, 
      txId,


      asset,
      eventType,
      chain, 
      contractAddress,
      counterAddress
    } = payload;

    try {

      /**
       * ── Gate 0: Only process INCOMING_FUNGIBLE_TX ─────────────
       *
       * `if (eventType && ...)` let a payload with NO eventType through.
       * An absent field is not a reason to trust something; it is a reason
       * to distrust it. Fails closed now.
       */
      if (eventType !== 'INCOMING_FUNGIBLE_TX') {
          logger.info('Ignored — not an incoming fungible tx', { eventType: eventType ?? '(absent)', txId });
          return { status: 'ignored', reason: 'unsupported_subscription_type' };
      }

      // Gate 2 — token must have a contract address
      if (!contractAddress) {
        logger.warn('Ignored — missing contractAddress', { txId, chain })
        return { status: 'ignored', reason: 'missing_contract' }
      }

      // ── Gate 8: Ignore events from known user addresses ───────────
      // Prevents sweep feedback and internal transfers from being processed
      const senderIsKnownUser = await this.isKnownUserAddress(counterAddress);
      if (senderIsKnownUser) {
          logger.info('Ignored — sender is a known user address', { counterAddress, txId });
          return { status: 'ignored', reason: 'known_user_address' };
      }

      /**
       * ── Gate 3: THE TOKEN MUST BE ONE WE HOLD ─────────────────────
       *
       * This is the gate that was missing, and its absence is why scam
       * tokens reached the notification.
       *
       * The allowlist existed, but it was consulted twenty lines later by
       * isAboveMinimumAmount — as a THRESHOLD SELECTOR, not a filter:
       *
       *     const minAmount = isStablecoin ? 1 : 0.0001;
       *
       * so an UNKNOWN token was treated MORE permissively than a real one.
       * A scam token sending 1,000,000 units passed the gate meant to stop
       * it, and only a database lookup and validateContract later did
       * anything object.
       *
       * Now the allowlist is the FIRST question asked, before any database
       * work: this chain, this contract — is it an asset we hold? If not,
       * the event is over. Nothing downstream can be fooled by what never
       * reaches it, and we stop paying for a Prisma round trip per scam
       * token.
       *
       * Logged at info with the contract, so the dropped ones stay visible
       * rather than becoming a silence nobody can audit.
       */
      const chainKeyGate = this.WEBHOOK_CHAIN_MAP[chain];
      const assetGate = this.isoForContract(contractAddress, chainKeyGate);
      if (!assetGate) {
        logger.info('Ignored — token is not one we hold', {
          contractAddress, chain, chainKey: chainKeyGate ?? '(unknown chain)', amount, txId,
        });
        return { status: 'ignored', reason: 'unsupported_token' };
      }

      /**
       * ── Gate 3b: the amount must be plausible ─────────────────────
       *
       * Taken at face value with no decimals normalisation, and the parser
       * reads `body.amount ?? body.value` across two different Tatum
       * templates. If either ever carries RAW token units, one USDT arrives
       * as 1000000 — and a notification saying a million dollars landed is
       * the LEAST of it, because the same number is what gets credited.
       *
       * A ceiling cannot tell a real large deposit from a scaling bug, so
       * it does not try: anything above it is refused and logged at ERROR,
       * which is the right outcome for both. A genuine deposit that large
       * should be looked at by a person anyway.
       */
      const amountNum = parseFloat(String(amount));
      if (!Number.isFinite(amountNum)) {
        logger.warn('Ignored — amount is not a number', { amount, txId });
        return { status: 'ignored', reason: 'malformed_amount' };
      }
      if (amountNum > MAX_PLAUSIBLE_DEPOSIT) {
        logger.error('REFUSED — deposit above the plausible ceiling, not credited', {
          amount, amountNum, ceiling: MAX_PLAUSIBLE_DEPOSIT, contractAddress, chain, txId,
          note: 'Either a real deposit needing a human, or raw token units reaching us as a decimal amount.',
        });
        return { status: 'ignored', reason: 'implausible_amount' };
      }

      // ── Gate 7: Ignore amounts below minimum threshold ────────────
      if (!this.isAboveMinimumAmount(amount, contractAddress)) {
        logger.info('Ignored — amount below minimum threshold', { amount, contractAddress, txId });
        return { status: 'ignored', reason: 'below_minimum_amount' };
      }


      await this.handleCryptoEvent({
        address,
        subscriptionId,
        amount,
        counterAddress,
        contractAddress,
        txId,

        type: 'token',    // always token for INCOMING_FUNGIBLE_TX,
        asset, 
        eventType, 
        chain
      })

    } catch (error) {
      logger.error(`Error handling tatum event : ${address}:`, error);
      console.error('Error handling tatum event:', error);
      throw error;
    }
  }

  /**
   * Handles incoming webhook events from payment provider
   * Responds immediately and queues processing work
   */
  public async handleCryptoEvent(payload: {
    address: string;
    subscriptionId: string;
    amount: string;
    contractAddress: string;
    counterAddress: string;
    txId: string;

    type: string;
    asset: string;
    eventType: string;
    chain: string;

  }) {
    const { type, asset, eventType, chain, address, amount, contractAddress, counterAddress, subscriptionId, txId } = payload;

    try {

      logger.info('Received crypto webhook event', {
        address,
        amount,
        counterAddress,
        txId
      });

      // ✅ CRITICAL: Check for zero or invalid amount FIRST
      const amountDecimal = new Decimal(amount);

      if (amountDecimal.lessThanOrEqualTo(0)) {
          logger.warn('Ignoring zero or negative amount transaction', {
            address,
            amount: amountDecimal.toString(),
            txId
          });
          return { 
            status: 'ignored', 
            reason: 'zero_amount',
            message: 'Transaction amount is zero or negative' 
          };
      }

      logger.info('Valid amount detected', {
          amount: amountDecimal.toString(),
          txId
      });


      // 1. Find wallet with relations
      

      /**
       * Which wallet is this deposit for?
       *
       * It used to be `where: { subscriptionId }`, and that was right while
       * every wallet had its own address and so its own subscription.
       *
       * Smart Wallets pool ONE address across all six EVM chains, and Tatum
       * allows one subscription per address per chain — its uniqueness key
       * is the chain's NATIVE currency, not the token. So USDC/BASE and
       * USDT/BASE now SHARE a subscription id. Looking up by that id
       * returns whichever of them happens to hold it, validateContract()
       * then sees a token mismatch, and a real deposit is silently ignored.
       *
       * The address, the chain and the contract together name exactly one
       * wallet, and all three are in the payload. So resolve on those.
       *
       * subscriptionId is kept in the logs — it is still how a webhook is
       * traced back to Tatum's dashboard — but it no longer decides
       * anything.
       */
      const chainKeyForLookup = this.WEBHOOK_CHAIN_MAP[chain];
      const expectedIso = this.isoForContract(contractAddress, chainKeyForLookup);

      if (!chainKeyForLookup) {
        logger.warn('Ignored — unknown webhook chain', { chain, txId });
        return { status: 'ignored', reason: 'unknown_chain' };
      }
      if (!expectedIso) {
        logger.warn('Ignored — contract is not one we hold', {
          contractAddress, chain: chainKeyForLookup, txId,
        });
        return { status: 'ignored', reason: 'unsupported_token' };
      }

      /**
       * EVM addresses are case-insensitive; we store them checksummed and
       * Tatum sends them lowercased — its own refusal message reads
       * 0xe97ad448108ee1bc…, where the wallet row holds 0xe97ad448108eE1Bc….
       * An exact match would miss EVERY EVM deposit, and miss it silently as
       * "no matching wallet".
       *
       * Solana mints and Tron addresses are case-sensitive Base58, so they
       * are matched exactly. Lowercasing those would be the mirror-image
       * bug.
       */
      const EVM_CHAINS = new Set(['ETHEREUM', 'BASE', 'BSC', 'POLYGON', 'ARBITRUM', 'OPTIMISM']);
      const addressFilter = EVM_CHAINS.has(chainKeyForLookup)
        ? { equals: address, mode: 'insensitive' as const }
        : address;

      const [wallet, adminWallet] = await Promise.all([
        prisma.wallet.findFirst({
              where: {
                depositAddress: addressFilter,
                currency: { ISO: expectedIso, chain: chainKeyForLookup },
              },
              include: {
                currency: {
                  select: {
                    id: true,
                    ISO: true,
                    name: true,
                    type: true,
                    chain: true
                  }
                },
                user: {
                  select: {
                    id: true,
                    email: true,
                    firstName: true,
                    lastName: true
                  }
                }
              }
        }),

        prisma.wallet.findFirst({
          where: { userId: config.Admin_Id },
          select: { depositAddress: true }
        })

      ])

      console.log('wallet',wallet)

      if (!wallet) {
        logger.warn('Ignored — no matching wallet', {
          address, chain: chainKeyForLookup, iso: expectedIso, subscriptionId, txId,
        })
        return { status: 'ignored', reason: 'wallet_not_found' }
      }

      if (!adminWallet) {
        logger.warn('Ignored — admin wallet not found', { txId })
        return { status: 'ignored', reason: 'admin_wallet_not_found' }
      }

      // ── Step 3: Validate token contract ──────────────────────────────
      const ignored = this.validateContract(contractAddress, chain, wallet, txId)
      if (ignored) return ignored

      // ── Step 4: Ignore our own sweep transactions ─────────────────────
      if (this.isSweepFeedback(address, counterAddress, wallet, adminWallet, chain)) {
        logger.info('Ignored — sweep feedback', { txId, chain })
        return { status: 'ignored', reason: 'sweep_feedback' }
      }

      // ── Step 5: Idempotency check ─────────────────────────────────────
      const existingTx = await prisma.transaction.findFirst({
        where: { reference: txId, walletId: wallet.id }
      })

      if (existingTx) {
        logger.info('Ignored — duplicate transaction', { txId })
        return { status: 'ignored', reason: 'duplicate' }
      }

        // ── Step 6: Determine transfer type ──────────────────────
        // let transferType: 'CREDIT' | 'DEBIT';
        // ── Transfer type is always CREDIT for INCOMING_FUNGIBLE_TX ──
        const transferType = 'CREDIT';
        const actualSender = counterAddress; // sender is always counterAddress

        const walletAddress = wallet.depositAddress?.toLowerCase();

        // // Fee type — always a debit (gas cost)
        // if (type === 'fee') {
        //     transferType = 'DEBIT';
        //     actualSender = address;
        // }
        // // Token transfer
        // else if (type === 'token') {
        //     // token CREDIT: counterAddress = our wallet
        //     // token DEBIT:  address = our wallet
        //     transferType = counterAddress?.toLowerCase() === walletAddress ? 'CREDIT' : 'DEBIT';
        //     actualSender = transferType === 'CREDIT' ? address : counterAddress;
        // }
        // // Native transfer
        // else {
        //     // native: address = our wallet for both CREDIT and DEBIT
        //     // use amount sign or check if we are sending or receiving
        //     // For native — address is always our wallet, so check amount sign
        //     transferType = parseFloat(amount) >= 0 ? 'CREDIT' : 'DEBIT';
        //     actualSender = counterAddress;
        // }

        console.log('Transfer type determined', {
            walletAddress,
            address,
            counterAddress,
            type,
            transferType,
            actualSender,
            txId
        });

        logger.info('Transfer type determined', {
            walletAddress,
            address,
            counterAddress,
            type,
            transferType,
            actualSender,
            txId
        });


      // // ── Step 6: Sync VA balance from Tatum ───────────────────────────
      // logger.info('Syncing wallet balance', { walletId: wallet.id });
      // const syncedWallet = await walletService.getAccount(wallet.id);
      // if (!syncedWallet) {
      //   throw new Error(`Failed to sync wallet ${wallet.id}`);
      // }
      // logger.info('Wallet synced', {
      //   walletId: wallet.id,
      //   newBalance: syncedWallet.accountBalance?.toString()
      // });


      // ── Step 7: Detect transfer direction ─────────────────────────────
      // const { transferType, balanceDifference } = this.detectTransferType(
      //   wallet.accountBalance,
      //   syncedWallet.accountBalance,
      //   amountDecimal,
      //   txId
      // )

      // const transferType = address.toLowerCase() === wallet.depositAddress?.toLowerCase()
      // ? 'CREDIT'
      // : 'DEBIT';

      // ── Step 8: Resolve actual sender ─────────────────────────────────
      // const actualSender = wallet.depositAddress === address ? counterAddress : address

      // ── Step 9: Find pending awaiting order ───────────────────────────
      const awaiting = await prisma.awaiting.findFirst({
        where: { triggerAddress: wallet.depositAddress, status: 'PENDING', isSynthetic: false },
        include: { currency: true, wallet: true, order: true }
      })

      logger.info('Awaiting payment check', {
        found: !!awaiting,
        awaitingId: awaiting?.id,
        expectedAmount: awaiting?.amount?.toString()
      });

      // ── Step 10: Process in DB transaction ────────────────────────────
      const roundedAmount = DecimalUtil.roundForStorage(
        amountDecimal,
        wallet.currency?.ISO as string
      ).toString()


      // return await prisma.$transaction(async (tx) => {
        if (transferType === 'CREDIT') {
          return await this.handleCreditTransaction({
            wallet, amount: roundedAmount,
            sender: actualSender,
            awaiting, txId, chain, contractAddress
          })
        }

        if (transferType === 'DEBIT') {
          return await this.handleDebitTransaction({
            wallet,
            amount: roundedAmount,
            txId
          })
        }

        throw new Error(`Unable to determine transfer type`)

      // }, {
      //   maxWait:        10000,
      //   timeout:        30000,
      //   isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted
      // })


    } catch (error) {
      logger.error('Error handling crypto event:', {
        address,
        txId,
        error: error instanceof Error ? error.message : error
      });
      throw error;
    }
  }

  public async handleFiatEvent(payload: {
    data: QorepayPurchasePayload;
    event: 'CREDIT'|'DEBIT'|'CREDIT_FAILED'|'DEBIT_FAILED'
  }) {
    const {event} = payload;
    const {reference, amount, metadata } = payload.data
    const {walletId, userId, currency} = metadata
  
    console.log('event', event)
    const processedAmount = (Number(amount)) / 100
  
    // Find awaiting transfer (used by both CREDIT and DEBIT)
    const awaiting = await prisma.awaiting.findFirst({
      where: {
        reference,
        status: 'PENDING'
      },
      include: {
        currency: true,
        wallet: true
      }
    });
  
    console.log('awaiting', awaiting)
  
    try {
  
      // ========================================
      // CREDIT: User deposits money INTO Vyre
      // ========================================
      if(event === 'CREDIT'){
        console.log('CREDIT TRANSACTION - User depositing money')
  
        // Credit wallet for successful deposit
        await Promise.all([
          walletService.credit_Wallet(processedAmount, walletId),
          prisma.transaction.create({
            data:{
              userId,
              currency,
              amount: processedAmount,
              reference,
              status: 'SUCCESSFUL',
              walletId,
              type: 'FIAT_DEPOSIT', // ✅ Changed from WITHDRAWAL
              description: `${currency} deposit via bank transfer`,
              metadata: {
                type: 'Bank-Deposit',
                amount: processedAmount,
                reference
              }
            }
          })
        ])
  
        // CHECK FOR AWAITING TRANSFER 
        if (awaiting) {
          // User deposited to complete an order
          await this.orderProcessingQueue.add('process-order', {
            awaitingId: awaiting.id
          });
  
          await prisma.awaiting.update({
            where: { id: awaiting.id },
            data: { status: 'CONFIRMED' }
          });
  
          await ablyService.awaiting_Order_Update(awaiting.id);
          await anonService.cancelAwaitingExpiry(awaiting.id);
  
          logger.info(`Deposit processed and queued for order, reference: ${reference}`);
          return { status: 'queued', action: 'order-processing' };
  
        } else {
          // Regular deposit (no order)
          await notificationService.notify(
              userId,
              {
                  kind:     'DEPOSIT_CREDITED',
                  walletId,
                  amount:   `${processedAmount} ${currency}`,
                  ref:      reference,
              },
              {
                  emailHtml: `Your deposit of <strong>${processedAmount} ${currency}</strong> has been processed successfully. The funds are now available in your wallet.`,
              },
          );
  
          logger.info(`Direct deposit processed and notification sent, reference: ${reference}`);
          return { status: 'processed', action: 'wallet-credit-and-notify' };
        }
      }
  
      // ========================================
      // CREDIT_FAILED: Deposit failed
      // ========================================
      if(event === 'CREDIT_FAILED'){
        await prisma.transaction.create({
          data:{
            userId,
            currency,
            amount: processedAmount,
            reference,
            status: 'FAILED',
            walletId,
            type: 'FIAT_DEPOSIT', // ✅ Changed from WITHDRAWAL
            description: `${currency} deposit failed`
          }
        })
  
        // Notify user of failed deposit
        await notificationService.notify(
          userId,
          {
            kind:     'DEPOSIT_FAILED',
            walletId,
            amount:   `${processedAmount} ${currency}`,
            ref:      reference,
          },
          {
            emailHtml: `Your deposit of <strong>${processedAmount} ${currency}</strong> could not be processed. Please contact support if funds were debited from your account.`,
          },
        );
  
        logger.info(`Failed deposit processed, reference: ${reference}`);
        return { status: 'processed', action: 'deposit-failed' };
      }
  
      // ========================================
      // DEBIT: User withdraws money FROM Vyre wallet
      // Withdrawal was successful - DEBIT their Vyre wallet
      // ========================================
      if(event === 'DEBIT'){
        console.log('DEBIT TRANSACTION - User withdrawing to bank (successful)')
  
        if(!walletId || !userId || !currency){
          logger.warn(`WalletId or userId not provided for withdrawal: ${reference}`);
          return { status: 'failed', action: 'WalletId-or-userId-not-found' };
        }

        const virtualTransaction = await prisma.virtualTransaction.findUnique({
          where: { reference }
        })

        if(!virtualTransaction){
          logger.warn(`Virtual account transaction not found for reference: ${reference}`);
          return { status: 'failed', action: 'virtual-transaction-not-found' };
        }
  
        // ✅ DEBIT wallet (user is withdrawing OUT of Vyre)
        await Promise.all([

          virtualAccountService.completeBankWithdrawal({
            transactionId: virtualTransaction.id,
            blockId: virtualTransaction.blockId as string,
            externalRef: reference
          }),
        
          prisma.transaction.create({
            data:{
              userId,
              currency,
              amount: processedAmount,
              reference,
              status: 'SUCCESSFUL',
              walletId,
              type: 'FIAT_WITHDRAWAL',
              description: `${currency} withdrawal to bank account`,
              metadata: {
                type: 'Bank-Withdrawal',
                amount: processedAmount,
                reference,
                account_number: metadata.account_number,
                bank_code: metadata.bank_code
              }
            }
          })
        ])

        // await prisma.transaction.create({
        //     data:{
        //       userId,
        //       currency,
        //       amount: processedAmount,
        //       reference,
        //       status: 'SUCCESSFUL',
        //       walletId,
        //       type: 'FIAT_WITHDRAWAL',
        //       description: `${currency} withdrawal to bank account`,
        //       metadata: {
        //         type: 'Bank-Withdrawal',
        //         amount: processedAmount,
        //         reference,
        //         account_number: metadata.account_number,
        //         bank_code: metadata.bank_code
        //       }
        //     }
        // })
  
        // CHECK FOR AWAITING TRANSFER (order completion)
        if (awaiting) {
          // User withdrew to complete an order
          await this.orderProcessingQueue.add('process-order', {
            awaitingId: awaiting.id
          });
  
          await prisma.awaiting.update({
            where: { id: awaiting.id },
            data: { status: 'CONFIRMED' }
          });
  
          await ablyService.awaiting_Order_Update(awaiting.id);
          await anonService.cancelAwaitingExpiry(awaiting.id);
  
          logger.info(`Withdrawal processed and queued for order, reference: ${reference}`);
          return { status: 'queued', action: 'order-processing' };
  
        } else {
          // Regular withdrawal (no order)
          await notificationService.notify(
              userId,
              {
                  kind:   'TRANSFER_LANDED',
                  txId:   virtualTransaction.id,
                  amount: `${processedAmount} ${currency}`,
                  to:     'your bank account',
              },
              {
                  emailHtml: `Your withdrawal of <strong>${processedAmount} ${currency}</strong> has been sent to your bank account. It should arrive within 24 hours.`,
              },
          );
  
          logger.info(`Withdrawal processed and notification sent, reference: ${reference}`);
          return { status: 'processed', action: 'withdrawal-success-and-notify' };
        }
      }
  
      // ========================================
      // DEBIT_FAILED: Withdrawal failed
      // ========================================
      if(event === 'DEBIT_FAILED'){
        console.log('DEBIT_FAILED - Withdrawal failed, releasing blocked funds');

        const virtualTransaction = await prisma.virtualTransaction.findUnique({
          where: { reference }
        })

        if(!virtualTransaction){
          logger.warn(`Virtual account transaction not found for reference: ${reference}`);
          return { status: 'failed', action: 'virtual-transaction-not-found' };
        }

        await Promise.all([
          virtualAccountService.failBankWithdrawal({
            transactionId: virtualTransaction.id,
            blockId: virtualTransaction.blockId as string,
            reason: 'Withdrawal failed from bank - marked as failed in Vyre'
          }),
          prisma.transaction.create({
            data:{
                userId,
                currency,
                amount: processedAmount,
                reference,
                status: 'FAILED',
                walletId,
                type: 'FIAT_WITHDRAWAL',
                description: `${currency} withdrawal failed`,
                metadata: {
                  type: 'Bank-Withdrawal-Failed',
                  amount: processedAmount,
                  reference
                }
            }
          })
        ])
  
        // Notify user of failed withdrawal
        if(!awaiting){
          await notificationService.notify(
              userId,
              {
                  kind:   'TRANSFER_FAILED',
                  txId:   virtualTransaction.id,
                  amount: `${processedAmount} ${currency}`,
                  to:     'your bank account',
              },
              {
                  emailHtml: `Your withdrawal of <strong>${processedAmount} ${currency}</strong> could not be processed. Your funds remain in your wallet. Please try again or contact support.`,
              },
          );
        }
  
        logger.info(`Failed withdrawal processed, reference: ${reference}`);
        return { status: 'processed', action: 'withdrawal-failed' };
      }
  
    } catch (error) {
      logger.error(`Error handling webhook for: ${reference}:`, error);
      console.error('Error handling webhook:', error);

      throw error;
    }
  }

  public async handle_DVA_Event(payload: QorepayDVAPayload) {
    
    console.log('data', payload)
 
    const {payment_intent_id,
      reference,
      paid_amount,
      fees,
      provider,
      channel,
      customer_id, 
      currency, 
      dva 
    } = payload
 
    try {
 
      // 1. Check for duplicate
      const existingTransaction = await prisma.transaction.findFirst({
        where: { reference }
      });
 
      if (existingTransaction) {
        console.log(`Duplicate webhook for reference: ${reference}`);
        logger.warn(`Duplicate webhook for reference: ${reference}`);
        return { status: 'success', reason: 'already_processed', transactionId: existingTransaction.id };
      }
 
      if (!dva || !dva.id) {
        console.log(`DVA not found for reference: ${reference}`);
        logger.warn(`DVA not found for reference: ${reference}`);
        return { status: 'success', reason: 'dva_not_found', reference };
      }
 
      // 3. Find bank details
      const bankDetails = await prisma.bankDetails.findUnique({
        where: { id: dva.id },
        include: { wallet: true }
      });
 
      if (!bankDetails || !bankDetails.wallet) {
        // Real money has already landed with Qorepay by the time this
        // webhook fires — this is not a normal warning, it's an
        // unreconciled deposit that needs a human, not just a log line
        // that scrolls past. The webhook always returns 200 regardless
        // of this outcome, so Qorepay will NOT retry — this table is the
        // only remaining trace unless someone looks for it.
        logger.error(`UNRECONCILED DEPOSIT — bank details/wallet not found for DVA id: ${dva.id}`, {
          reference, paid_amount, dva,
        });
 
        await prisma.unreconciledDeposit.create({
          data: {
            dvaId: dva.id,
            reference,
            amount: paid_amount / 100,
            rawPayload: payload as any,
          },
        }).catch((e) => logger.error('Failed to record unreconciled deposit', e));
 
        return { status: 'rejected', reason: 'wallet_not_found' };
      }
 
      const wallet = bankDetails.wallet;
 
      // Confirmed against a real settlement record: paid_amount is the
      // GROSS amount the customer transferred (e.g. Harvey sent ₦5,000).
      // `fees` is Qorepay's charge to Vyre (merchant), deducted from
      // Vyre's settlement balance — the customer never sees it, and the
      // user's wallet must be credited with the full gross amount, not
      // amount minus fees. Do not reintroduce a netAmount-based credit
      // here without re-confirming against Qorepay's settlement report.
      const amount = paid_amount / 100; // convert back to naira from Kobo
      const feeAmount = fees / 100;      // Qorepay's fee charged to Vyre — a business cost, not a user-facing deduction
 
      await walletService.credit_Wallet(Number(amount), wallet.id)
 
      // 1. create transaction record
      const transaction = await prisma.transaction.create({
          data: {
            userId: wallet.userId,
            currency,
            amount,
            platformFeeAmount: feeAmount, // queryable business cost — see metadata for full raw payload too
            reference,
            status: 'SUCCESSFUL',
            
            walletId: wallet.id,
            type: 'FIAT_DEPOSIT',
            description: `${currency} deposit`,
 
            metadata: {
              payment_intent_id,
              reference,
              paid_amount,
              fees,
              currency,
              provider,
              channel,
              customer_id,
              dva
            }
          }
      });
 
      console.log('transaction',transaction)
 
      await notificationService.notify(
          transaction.userId as string,
          {
              kind:     'DEPOSIT_CREDITED',
              walletId: wallet.id,
              amount:   `${transaction.amount} ${currency}`,
              ref:      reference,
          },
          {
              emailHtml: `Your deposit of <strong>${transaction.amount} ${currency}</strong> has been processed successfully. The funds are now available in your wallet.`,
          },
      );
 
      await walletService.getAccount(wallet.id)
 
      return { status: 'success', transactionId: transaction.id };
 
    } catch (error:any) {
        logger.error(`Error handling webhook for: ${reference}`, {
          error: error.message,
          stack: error.stack
        });
        
        return { 
          status: 'error', 
          reason: error.message || 'internal_error',
          reference 
        };
    }
  }
 

  public async handle_DVA_Created(payload: QorepayVirtualAccount) {

    console.log('DVA Created webhook data:', payload);

    const {
      id,
      account_number,
      account_name,
      bank_name,
      status,
      customer_id,
      merchant_id
    } = payload;

    try {
      // 1. Find bank details with wallet and currency
      const bankDetails = await prisma.bankDetails.findUnique({
        where: { id },
        include: { 
          wallet: {
            include: {
              currency: true
            }
          } 
        }
      });

      if (!bankDetails || !bankDetails.wallet) {
        logger.warn(`Bank details or wallet not found for DVA id: ${id}`);
        return { status: 'rejected', reason: 'wallet_not_found' };
      }

      // 2. Check if already active (idempotency)
      if (bankDetails.status === 'ACTIVE') {
        logger.info(`Bank details already active for DVA id: ${id}`);
        return { status: 'success', reason: 'already_active', id: bankDetails.id };
      }

      // 3. Check if status is PENDING
      if (bankDetails.status !== 'PENDING') {
        logger.warn(`Invalid status transition for DVA id: ${id}. Current status: ${bankDetails.status}`);
        return { status: 'rejected', reason: 'invalid_status_transition' };
      }

      const wallet = bankDetails.wallet;
      const currency = wallet.currency?.ISO || 'NGN';

      // 4. Update bank details to ACTIVE
      const updated = await prisma.bankDetails.update({
        where: { id: bankDetails.id },
        data: {
          account_number,
          account_name,
          bank_name,
          status: 'ACTIVE'
        }
      });

      logger.info(`Bank account activated: ${updated.id}`, {
        account_number,
        bank_name,
        customer_id
      });

      // 5. Send notification to user
      await notificationService.notify(
          wallet.userId as string,
          { kind: 'WALLET_CREATED', walletId: wallet.id, currency },
          {
              emailHtml: `Your ${currency} bank account has been successfully activated! You can now deposit funds to <strong>${account_number}</strong> (${bank_name}). Deposits will be automatically credited to your wallet.`,
          },
      );

      return { 
        status: 'success', 
        id: updated.id,
        account_number: updated.account_number 
      };

    } catch (error: any) {
      logger.error(`Error handling DVA created webhook for: ${id}`, {
        error: error.message,
        stack: error.stack,
        payload
      });
      
      return { 
        status: 'error', 
        reason: error.message || 'internal_error',
        id
      };
    }
  }

  private async handleCreditTransaction(params: {
      wallet: any;
      amount: string;
      sender: string;
      awaiting: any;
      txId: string;
      chain: string;
      contractAddress: string;
  }) {
      const { wallet, sender, awaiting, txId, amount, chain, contractAddress } = params;
 
      logger.info('Processing credit transaction', { walletId: wallet.id, amount, txId });
 
      // ── 1. Credit virtual account (has its own transaction) ───
      await virtualAccountService.cryptoDeposit({
          userId:          wallet.userId,
          currency:        wallet.currency.ISO,
          amount,
          txHash:          txId,
          accountId:       wallet.id,
          walletAddress:   wallet.depositAddress,
          contractAddress,
          metadata: {
              sender,
              contractAddress,
              subscriptionId: wallet.subscriptionId
          }
      });
 
      logger.info('Virtual account credited', { walletId: wallet.id, amount, txId });
 
      // ── 2. Sync wallet balance ────────────────────────────────
      const syncedWallet = await walletService.getAccount(wallet.id);
      if (!syncedWallet) throw new Error(`Failed to sync wallet ${wallet.id}`);
 
      // ── 3. Record transaction — no tx needed ─────────────────
      const transaction = await prisma.transaction.create({
          data: {
              userId:      wallet.userId,
              currency:    wallet.currency.ISO,
              amount:      DecimalUtil.roundForStorage(amount, wallet.currency?.ISO as string),
              status:      'SUCCESSFUL',
              reference:   txId,
              walletId:    wallet.id,
              type:        'CRYPTO_DEPOSIT',
              description: `Wallet credited with ${amount}`,
              metadata: {
                  sender,
                  blockchainBalance: syncedWallet.accountBalance,
                  previousBalance:   wallet.accountBalance
              }
          }
      });
 
      logger.info('Transaction recorded', { transactionId: transaction.id, txId });
 
      // ── 3b. NEW — settle any wallet fundings waiting on this deposit ──
      //
      // Quidax delivers wallet-funding crypto to the ADMIN (master)
      // address. If its webhook arrived before this on-chain credit, the
      // funding deferred to AWAITING_DEPOSIT because admin didn't hold
      // the balance yet. Now it does — settle them.
      //
      // Placement matters: this runs AFTER cryptoDeposit has committed
      // and the wallet has been synced, so settleWalletFunding re-reads a
      // balance that already includes this deposit. Any earlier and it
      // would defer again.
      //
      // Wrapped so a settlement failure can never break the deposit
      // itself — the credit above has already succeeded and must stand.
      if (wallet.userId === config.Admin_Id) {
          try {
              await this.settleDeferredWalletFundings(wallet);
          } catch (err: any) {
              logger.error('Deferred wallet funding sweep failed (non-critical to this deposit)', {
                  walletId: wallet.id,
                  txId,
                  error: err.message,
              });
          }
      }
 
      // ── 4. Queue sweep ────────────────────────────────────────
      this.queueSweep({ wallet, txId, amount, chain, contractAddress });
 
      // ── 5. Route — awaiting order or plain deposit ────────────
      if (awaiting) {
          return await this.handleAwaitingOrder({
              awaiting,
              syncedWallet,
              amount,
              sender,
              transaction
          });
      }
 
      // CHANGED — suppressed for admin wallets.
      //
      // This fires for every plain deposit, including the master address
      // receiving wallet-funding crypto from Quidax. That produced a
      // second, confusing notification on top of the funding one, and on
      // a real shared admin account it would notify on every user's
      // funding deposit.
      //
      // settleWalletFunding sends the user-facing notification for that
      // flow instead.
      if (wallet.userId !== config.Admin_Id) {
          await notificationService.notify(
              wallet.userId,
              {
                  kind:     'DEPOSIT_CREDITED',
                  walletId: wallet.id,
                  amount:   DecimalUtil.formatWithCurrency(amount, wallet.currency?.ISO as string),
                  ref:      txId,
              },
              {
                  emailHtml: `<strong>${DecimalUtil.formatWithCurrency(amount, wallet.currency?.ISO as string)}</strong> was sent to you and is available in your wallet. Thanks for choosing Vyre.`,
              },
          );
      }
 
      return {
          status:        'success',
          action:        'credit-completed',
          transactionId: transaction.id
      };
  }
 
  // ── NEW — settle fundings that were waiting on an admin deposit ────
  private async settleDeferredWalletFundings(wallet: any) {
 
      // Filtering on currencyId (a real scalar FK on this table) rather
      // than a nested `currency: { ISO: ... }` relation filter. Two
      // reasons: it can use the composite index, and the wallet already
      // carries currencyId so there's nothing extra to resolve.
      const awaitingFundings = await prisma.walletFundingRequest.findMany({
          where: {
              status: 'AWAITING_DEPOSIT',
              quidaxConfirmedAt: { not: null },
              currencyId: wallet.currencyId,
              chain: wallet.currency?.chain,
          },
          include: { currency: true },
          orderBy: { createdAt: 'asc' },   // oldest claim settles first
      });
 
      if (!awaitingFundings.length) return;
 
      logger.info('Admin credit received — settling deferred wallet fundings', {
          count: awaitingFundings.length,
          currency: wallet.currency?.ISO,
          chain: wallet.currency?.chain,
      });
 
      for (const req of awaitingFundings) {
          try {
              // settleWalletFunding does its own findUnique WITH the
              // include, so the records here don't need it.
              await this.settleWalletFunding(req.id);
          } catch (err: any) {
              logger.error('Deferred wallet funding settlement failed', {
                  requestId: req.id, error: err.message,
              });
          }
      }
  }

  private async handleDebitTransaction(params: {
    wallet: any;
    amount: string;
    txId: string;
  }) {
    const { wallet, amount, txId } = params;

    // Sync VA balance  ───────────────────────────
      logger.info('Syncing wallet balance', { walletId: wallet.id });
      const syncedWallet = await walletService.getAccount(wallet.id);
      if (!syncedWallet) {
        throw new Error(`Failed to sync wallet ${wallet.id}`);
      }
      logger.info('Wallet synced', {
        walletId: wallet.id,
        newBalance: syncedWallet.accountBalance?.toString()
      });

    // 1. Create transaction record
    const transaction = await prisma.transaction.create({
      data: {
        userId: wallet.userId,
        currency: wallet.currency.ISO,
        amount: DecimalUtil.roundForStorage(amount,wallet.currency?.ISO as string),
        status: 'SUCCESSFUL',
        reference: txId,
        walletId: wallet.id,
        type: 'CRYPTO_WITHDRAWAL',
        description: `Wallet debited with ${amount}`,
        metadata: {
          blockchainBalance: syncedWallet.accountBalance,
          previousBalance: wallet.accountBalance
        }
      }
    });

    // 2. Send notification (skip for admin)
    if (config.Admin_Id !== wallet.userId) {
      /* The deep link needs a VirtualTransaction id — that is the source of
         truth and what /transaction/[id] loads. The row created above is a
         `Transaction`, a different table, so its id would open nothing.
         
         `txId` is a BLOCKCHAIN hash (0x…), not a row id either. It is used
         here the way handleFiatEvent uses it: as the `reference` a
         VirtualTransaction is found by.
         
         Guarded, because it is not established that a crypto withdrawal
         creates one. With a row we send a push carrying a working link;
         without, this falls through to exactly the behaviour it had before
         — email and an in-app row, no push. The log line says which
         happened, so the first real withdrawal answers the question. */
      const vtx = await prisma.virtualTransaction.findFirst({ where: { reference: txId } });

      const body = `Transfer of <strong>${DecimalUtil.formatWithCurrency(amount,wallet.currency?.ISO as string)}</strong> was successful. Thanks for choosing Vyre.`;

      if (vtx) {
        await notificationService.notify(
          wallet.userId,
          {
            kind:   'TRANSFER_LANDED',
            txId:   vtx.id,
            amount: DecimalUtil.formatWithCurrency(amount, wallet.currency?.ISO as string),
            to:     'the destination',
          },
          { emailHtml: body },
        );
      } else {
        logger.warn('No VirtualTransaction for debit — notifying without a deep link', { txId, walletId: wallet.id });
        await notificationService.queue({
          userId: wallet.userId,
          title: 'Transaction Notification',
          type: 'GENERAL',
          content: body,
        });
      }
    }

    return { 
      status: 'success', 
      action: 'debit-completed',
      transactionId: transaction.id
    };
  }


  // /**
  //  * Process queued order (called by worker)
  // */
  // public async processOrderJob(jobData: { awaitingId: string }) {
  //   const { awaitingId } = jobData;

  //   try {
  //     const awaiting = await prisma.awaiting.findUnique({
  //       where: { id: awaitingId },
  //       include: {
  //         order: {
  //           include: {
  //             pair: {
  //               include: {
  //                 baseCurrency: true,
  //                 quoteCurrency: true
  //               }
  //             }
  //           }
  //         },
  //         currency: true,
  //         wallet: true
  //       }
  //     });

  //     if (!awaiting) {
  //       throw new Error(`Awaiting record ${awaitingId} not found`);
  //     }

  //     // Update status to processing
  //     await prisma.awaiting.update({
  //       where: { id: awaitingId },
  //       data: { status: 'PROCESSING' }
  //     });

  //     await ablyService.awaiting_Order_Update(awaitingId);

  //     // Find required wallets
  //     const [userBaseWallet, userQuoteWallet] = await Promise.all([
  //       prisma.wallet.findFirst({
  //         where: {
  //           userId: awaiting.userId,
  //           currencyId: awaiting.order?.pair?.baseId
  //         }
  //       }),
  //       prisma.wallet.findFirst({
  //         where: {
  //           userId: awaiting.userId,
  //           currencyId: awaiting.order?.pair?.quoteId
  //         }
  //       })
  //     ]);

  //     if (!userBaseWallet || !userQuoteWallet) {
  //       throw new Error('Required wallets not found');
  //     }

  //     // Process the order
  //     const result = await orderService.processOrder({
  //       userId: awaiting?.userId as string,
  //       orderId: awaiting?.orderId as string,
  //       amount: Number(awaiting.amount),
  //       userBaseWallet,
  //       userQuoteWallet
  //     });

  //     await prisma.awaiting.update({
  //       where: { id: awaitingId },
  //       data: {
  //         status: 'SUCCESS',
  //       }
  //     });

  //     await ablyService.awaiting_Order_Update(awaitingId);

  //     // Queue order for post Action processing
  //     await this.orderProcessingQueue.add('process-post-action', {
  //       awaitingId
  //     });

  //     logger.info(`order processed and queued for post action: ${result?.id}`);

  //     return { status: 'queued', action: 'process-post-action' };

  //   } catch (error) {
  //     console.error(`Order processing failed for ${awaitingId}:`, error);

  //     await orderslotService.cancelAwaiting(
  //       awaitingId,
  //       `Order processing failed for ${awaitingId}:`
  //     );

  //     await ablyService.awaiting_Order_Update(awaitingId);
      
  //     throw error;
  //   }
  // }

  /**
   * Process queued refund (called by worker)
  */
  public async processRefundJob(jobData: { 
    awaitingId: string;
    senderAddress: string;
    currencyType: string;
  }) {
    const { awaitingId, senderAddress, currencyType } = jobData;

    try {
      const awaiting = await prisma.awaiting.findUnique({
        where: { id: awaitingId },
        include: {
          wallet: true
        }
      });

      if (!awaiting) {
        throw new Error(`Awaiting record ${awaitingId} not found`);
      }

      if (currencyType === "CRYPTO") {
        await walletService.blockchain_Transfer({
          userId: awaiting?.userId as string,
          currencyId: awaiting?.currencyId as string,
          amount: awaiting.wallet?.availableBalance.toString() as string,
          address: senderAddress
        });
      } else {
        // FIAT refund logic would go here, already handled by service provider:QOREPAY 
      }

      await orderslotService.cancelAwaiting(
        awaitingId,
        `Amount refunded for ${awaitingId}:`
      );

      await ablyService.awaiting_Order_Update(awaitingId);

    } catch (error) {
      console.error(`Refund failed for ${awaitingId}:`, error);
      throw error;
    }
  }

  /**
   * Process queued postActions (called by worker)
  */
  public async process_Post_Action_Job(jobData: { 
    awaitingId: string
  }) {
    const { awaitingId } = jobData;

    try {
      // 1. Fetch awaiting record with all relations
      const awaiting = await prisma.awaiting.findUnique({
        where: { id: awaitingId },
        include: {
          order: {
            include: {
              pair: {
                include: {
                  baseCurrency: true,
                  quoteCurrency: true
                }
              }
            }
          },
          currency: true
        }
      });

      if (!awaiting) {
        throw new Error(`Awaiting record ${awaitingId} not found`);
      }

      // 2. Validate awaiting status
      if (awaiting.status !== 'SUCCESS') {
        logger.warn(`Awaiting ${awaitingId} was not SUCCESSFUL: ${awaiting.status}`);
        return { 
          status: 'skipped', 
          reason: 'awaiting_status_not_successful', 
          currentStatus: awaiting.status 
        };
      }

      // 3. Fetch user details
      const user = await prisma.user.findUnique({
        where: { id: awaiting.userId as string },
        select: {
          id: true,
          email: true,
          phoneNumber: true,
          firstName: true,
          lastName: true
        }
      });

      if (!user) {
        throw new Error(`User ${awaiting.userId} not found`);
      }

      // 4. Fetch post details
      const postDetails = await prisma.postDetails.findFirst({
        where: { 
          awaitingId, 
          userId: awaiting.userId 
        }
      });

      if (!postDetails || postDetails.status !== 'PENDING') {
        logger.warn(`Post details for awaiting ${awaitingId} not found or already processed`);
        return { 
          status: 'Not Found or Already Processed', 
          reason: `Post details not found for awaiting ${awaitingId} or already processed. Status: ${postDetails?.status || 'NOT_FOUND'}`, 
        };
      }

      // 5. Fetch wallet with currency details
      const wallet = await prisma.wallet.findUnique({
        where: { id: postDetails.walletId as string },
        include: {
          currency: {
            select: {
              id: true,
              ISO: true,
              isStablecoin: true,
              type: true
            }
          }
        }
      });

      if (!wallet) {
        throw new Error(`Wallet ${postDetails.walletId} not found`);
      }

      // ✅ Convert wallet balance to Decimal
      const availableBalance = new Decimal(wallet.availableBalance);
      const accountBalance = new Decimal(wallet.accountBalance);
      const transferAmount = new Decimal(postDetails.amount);

      // ✅ Validate balance is greater than 0
      if (availableBalance.lessThanOrEqualTo(0)) {
        throw new Error(
          `Insufficient balance in wallet. Available: ${availableBalance.toString()} ${wallet.currency?.ISO}`
        );
      }

      logger.info(`Processing post action for awaiting ${awaitingId}`, {
        orderType: awaiting.order?.type,
        availableBalance: availableBalance.toString(),
        accountBalance: accountBalance.toString(),
        transferAmount,
        currency: wallet.currency?.ISO as string,
        walletId: wallet.id
      });

      // 7. Execute transfer based on order type
      let transferResult;

      if (awaiting.order?.type === 'BUY') {
        // BUY order: Send fiat to user's bank account
        
        if (!postDetails.accountNumber || !postDetails.bankCode || !postDetails.recipient_Name) {
          throw new Error('Missing bank details for fiat transfer');
        }

        logger.info(`Initiating bank transfer for awaiting ${awaitingId}`, {
          amount: transferAmount,
          currency: wallet.currency?.ISO,
          recipient: postDetails.recipient_Name,
          accountNumber: postDetails.accountNumber,
          bankCode: postDetails.bankCode
        });

        transferResult = await walletService.direct_bank_Transfer({
          userId: awaiting.userId as string,
          currencyId: wallet.currencyId as string,
          amount: transferAmount.toString(), // ✅ Pass as string
          email: user.email as string,
          phone: user.phoneNumber as string,
          account_number: postDetails.accountNumber as string,
          bank_code: postDetails.bankCode as string,
          recipient_name: postDetails.recipient_Name as string
        });

      } else if (awaiting.order?.type === 'SELL') {
        // SELL order: Send crypto to user's wallet address
        
        if (!postDetails.address) {
          throw new Error('Missing crypto address for blockchain transfer');
        }

        // if (!postDetails.chain) {
        //   throw new Error('Missing blockchain network/chain information');
        // }

        logger.info(`Initiating blockchain transfer for awaiting ${awaitingId}`, {
          amount: availableBalance.toString(),
          currency: wallet.currency?.ISO,
          chain: postDetails.chain,
          address: postDetails.address
        });

        transferResult = await walletService.blockchain_Transfer({
          userId: wallet.userId as string,
          currencyId: wallet.currencyId as string,
          amount: transferAmount.toString(), // ✅ Pass as string
          address: postDetails.address as string,
        });

      } else {
        throw new Error(`Unknown order type: ${awaiting.order?.type}`);
      }

      // 8. Verify transfer was successful
      if (!transferResult) {
        throw new Error('Transfer failed: No result returned from transfer service');
      }

      logger.info(`Transfer successful for awaiting ${awaitingId}`, {
        currency: wallet.currency?.ISO,
        amount: transferAmount.toString(),
        transferId: transferResult.id,
        orderType: awaiting.order?.type
      });

      // 9. Update database records atomically
      const updated = await prisma.$transaction(
        async (tx) => {
          // Update awaiting status to SUCCESS
          const updated_Awaiting = await tx.awaiting.update({
            where: { id: awaitingId },
            data: {
              // status: 'SUCCESS',
              metadata: {
                transferCompleted: true,
                transferId: transferResult?.id || null,
                transferReference: transferResult?.reference || null,
                transferAmount: transferAmount.toString(),
                completedAt: new Date().toISOString(),
                orderType: awaiting.order?.type
              }
            }
          });

          // Update postDetails status to SUCCESS
          const updated_PostDetails = await tx.postDetails.updateMany({
            where: {
              awaitingId,
              userId: awaiting.userId
            },
            data: {
              status: 'SUCCESS'
            }
          });

          const deactivatedUser = await tx.user.update({
            where: { id: awaiting.userId as string },
            data: { isDeactivated: true, deactivationReason: 'Completed anon order' }
          });

          return {
            awaiting: updated_Awaiting,
            postDetails: updated_PostDetails,
            user: deactivatedUser
          };
        },
        {
          maxWait: 10000,
          timeout: 30000,
          isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted,
        }
      );

      trackKycUsage({
        userId:      awaiting.userId as string,
        amount:      transferAmount.toNumber(),
        currencyIso: awaiting?.order?.type === 'BUY'
          ? (awaiting?.order?.pair?.quoteCurrency?.ISO ?? 'NGN')   // fiat — needs conversion
          : (awaiting?.order?.pair?.baseCurrency?.ISO ?? 'USDC'),  // crypto — already USD
        /**
         * The order's own price first, then the shared table. NEVER 1.
         *
         * `?? 1` was here, and toUsd DIVIDES by this: with the price absent,
         * a ₦50,000 BUY was recorded as fifty thousand dollars of usage and
         * the user's monthly cap emptied on that one transfer. The SELL leg
         * was unaffected only because its currency is a stablecoin, which
         * toUsd returns untouched.
         *
         * kycRatePerUsd returns null for a currency nobody configured, and
         * null becomes NaN here deliberately: recordUsage throws on NaN and
         * trackKycUsage logs it, so the usage goes UNRECORDED and visible,
         * rather than recorded as a number that is wrong by three orders of
         * magnitude. Under-counting one transfer is recoverable; locking a
         * legitimate user out for a month is the louder failure.
         */
        ratePerUsd:  Number(awaiting?.order?.price)
          || kycRatePerUsd(
               awaiting?.order?.type === 'BUY'
                 ? (awaiting?.order?.pair?.quoteCurrency?.ISO ?? 'NGN')
                 : (awaiting?.order?.pair?.baseCurrency?.ISO ?? 'USDC'),
             )
          || Number.NaN,
        context:     `process_Post_Action_Job | awaitingId=${awaitingId} | type=${awaiting?.order?.type}`,
      });

      logger.info(`Post action completed successfully`, {
        awaitingId,
        awaitingStatus: updated.awaiting.status,
        postDetailsUpdated: updated.postDetails.count
      });

      // 10. Trigger Ably real-time update
      try {
        await ablyService.awaiting_Order_Update(awaitingId);
        logger.info(`Ably notification sent for awaiting ${awaitingId}`);
      } catch (ablyError) {
        logger.error(`Failed to send Ably notification for ${awaitingId}`, {
          error: ablyError
        });
        // Don't fail the whole job if notification fails
      }

      // 11. Send user notification
      // try {
      //   await notificationService.queue({
      //     userId: awaiting.userId as string,
      //     title: awaiting.order?.type === 'BUY' 
      //       ? 'Payment Sent!' 
      //       : 'Crypto Transfer Complete!',
      //     type: 'ORDER',
      //     content: awaiting.order?.type === 'BUY'
      //       ? `Your payment of ${wallet.currency?.ISO} ${availableBalance.toFixed(2)} has been sent to your bank account.`
      //       : `Your ${wallet.currency?.ISO} ${availableBalance.toFixed(8)} has been sent to your wallet.`
      //   });
      // } catch (notifError) {
      //   logger.error(`Failed to queue notification for ${awaitingId}`, {
      //     error: notifError
      //   });
      //   // Don't fail the job if notification fails
      // }

      return {
        status: 'success',
        awaitingId,
        transferAmount: transferAmount.toString(),
        currency: wallet.currency?.ISO,
        orderType: awaiting.order?.type
      };

    } catch (error: any) {
      logger.error(`Post action failed for ${awaitingId}`, {
        error: error.message,
        stack: error.stack
      });
      
      // Update awaiting to FAILED status
      try {
        await prisma.awaiting.update({
          where: { id: awaitingId },
          data: {
            status: 'FAILED',
            metadata: {
              error: error.message,
              failedAt: new Date().toISOString()
            }
          }
        });
      } catch (updateError) {
        logger.error(`Failed to update awaiting status to FAILED`, {
          awaitingId,
          error: updateError
        });
      }
      
      throw error;
    }
  }

  private async sendOrderSuccessNotification(params: {
    userId: string;
    orderId: string;
    amount: number;
    baseCurrency?: string;
    quoteCurrency?: string;
  }) {
    const { userId, baseCurrency, quoteCurrency, amount, orderId } = params;

    let notificationContent: string;
    let notificationTitle: string;

    const order = await prisma.order.findUnique({
      where:{id: orderId}
    })

    if(!order){
      return 
    }

    let amountProcessed;
    // Convert inputs to Decimal
    const amountDecimal = new Decimal(amount);
    const priceDecimal = new Decimal(order.price);

    
    if (order?.type === "BUY") {
      // User is sending base, calculate quote amount
      amountProcessed = amountDecimal.times(priceDecimal);
    } else {
      // User is sending quote, calculate base amount
      amountProcessed = amountDecimal.dividedBy(priceDecimal);
    }


    const baseAmount = order?.type === "BUY" ? amount : amountProcessed;
    const quoteAmount = order?.type === "BUY" ? amountProcessed : amount

    if (order.type === 'BUY') {

      notificationTitle = '🎉 Order Completed Successfully!';
      notificationContent = `
        <div style="font-family: Arial, sans-serif;">
          <h3 style="color: #112044; margin-bottom: 10px;">Your BUY order has been completed!</h3>
          
          <div style="background: #f5f5f5; padding: 15px; border-radius: 8px; margin: 15px 0;">
            <p style="margin: 5px 0;"><strong>Order Type:</strong> BUY ${baseCurrency}</p>
            <p style="margin: 5px 0;"><strong>Amount Sold:</strong> ${baseAmount} ${baseCurrency}</p>
            <p style="margin: 5px 0;"><strong>Amount Received:</strong> ${quoteAmount} ${quoteCurrency}</p>
            <p style="margin: 5px 0;"><strong>Exchange Rate:</strong> ${Number(order.price).toLocaleString('en-US')} ${quoteCurrency}</p>
            <p style="margin: 5px 0;"><strong>Order ID:</strong> <code>${orderId}</code></p>
          </div>

          <p style="color: #666; font-size: 14px; margin-top: 15px;">
            Thanks for choosing Vyre! If you have any questions, please contact our support team.
          </p>
        </div>
      `;

    } else {
      // SELL: User paid fiat, received crypto

      notificationTitle = '🎉 Order Completed Successfully!';
      notificationContent = `
        <div style="font-family: Arial, sans-serif;">
          <h3 style="color: #112044; margin-bottom: 10px;">Your SELL order has been completed!</h3>
          
          <div style="background: #f5f5f5; padding: 15px; border-radius: 8px; margin: 15px 0;">
            <p style="margin: 5px 0;"><strong>Order Type:</strong> SELL ${baseCurrency}</p>
            <p style="margin: 5px 0;"><strong>Amount Paid:</strong> ${quoteAmount} ${quoteCurrency}</p>
            <p style="margin: 5px 0;"><strong>Amount Received:</strong> ${baseAmount} ${baseCurrency}</p>
            <p style="margin: 5px 0;"><strong>Exchange Rate:</strong> ${Number(order.price).toLocaleString('en-US')} ${quoteCurrency}</p>
            <p style="margin: 5px 0;"><strong>Order ID:</strong> <code>${orderId}</code></p>
          </div>

          <p style="color: #666; font-size: 14px; margin-top: 15px;">
            Thanks for choosing Vyre! If you have any questions, please contact our support team.
          </p>
        </div>
      `;
    }

    /* The push gets one line; the email keeps the styled table built
       above. That table is a receipt — order type, both amounts, the rate,
       the order id — and it is exactly what should NOT go on a lock
       screen. This is the clearest case in the file for why `emailHtml`
       exists. */
    await notificationService.notify(
      userId,
      {
        kind:    'ORDER_COMPLETED',
        orderId,
        side:    order.type === 'BUY' ? 'BUY' : 'SELL',
        got:     order.type === 'BUY'
                   ? `${quoteAmount} ${quoteCurrency}`
                   : `${baseAmount} ${baseCurrency}`,
        paid:    order.type === 'BUY'
                   ? `${baseAmount} ${baseCurrency}`
                   : `${quoteAmount} ${quoteCurrency}`,
      },
      { emailHtml: notificationContent },
    );
  }

  SUPPORTED_CONTRACTS: Record<string, string> = {
    // USDC
    'USDC_BASE':      '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913',
    'USDC_ETHEREUM':  '0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48',
    'USDC_POLYGON':   '0x3c499c542cef5e3811e1192ce70d8cc03d5c3359',
    'USDC_BSC':       '0x8ac76a51cc950d9822d68b83fe1ad97b32cd580d',
    'USDC_ARBITRUM':  '0xaf88d065e77c8cc2239327c5edb3a432268e5831',
    'USDC_OPTIMISM':  '0x0b2c639c533813f4aa9d7837caf62653d097ff85',
    'USDC_SOLANA': 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v',
    // USDT
    'USDT_ETHEREUM':  '0xdac17f958d2ee523a2206206994597c13d831ec7',
    'USDT_BASE':      '0xfde4c96c8593536e31f229ea8f37b2ada2699bb2',
    'USDT_POLYGON':   '0xc2132d05d31c914a87c6611c10748aeb04b58e8f',
    'USDT_BSC':       '0x55d398326f99059ff775485246999027b3197955',
    'USDT_ARBITRUM':  '0xfd086bc7cd5c481dcc9c85ebe478a1c0b69fcbb9',
    'USDT_OPTIMISM':  '0x94b008aa00579c1307b0ef2c499ad98a8ce58e58',
    'USDT_TRON':      'TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t',
    'USDT_SOLANA': 'Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB'
  }
  WEBHOOK_CHAIN_MAP: Record<string, string> = {
    'ethereum-mainnet': 'ETHEREUM',
    'base-mainnet':     'BASE',
    'bsc-mainnet':      'BSC',
    'polygon-mainnet':  'POLYGON',
    'arb-one-mainnet':  'ARBITRUM',
    'optimism-mainnet': 'OPTIMISM',
    'tron-mainnet':     'TRON',
    'solana-mainnet':   'SOLANA'
  }


  // private validateContract(
  //     contractAddress: string,
  //     chain: string,
  //     wallet: any,
  //     txId: string
  // ): { status: string; reason: string; message: string } | null {

  //     const chainKey        = this.WEBHOOK_CHAIN_MAP[chain]
  //     const lookupKey       = `${wallet.currency?.ISO}_${chainKey}`
  //     const expectedContract = this.SUPPORTED_CONTRACTS[lookupKey]

  //     if (!expectedContract) {
  //         logger.warn('Ignored — no contract configured', { lookupKey, txId })
  //         return { status: 'ignored', reason: 'unsupported_chain_currency', message: `No contract for ${lookupKey}` }
  //     }

  //     // Solana mint addresses are case-sensitive — compare exact case.
  //     // EVM contract addresses are case-insensitive — compare lowercased.
  //     const matches = chainKey === 'SOLANA'
  //       ? contractAddress === expectedContract
  //       : contractAddress.toLowerCase() === expectedContract.toLowerCase();
        

  //     if (!matches) {
  //       logger.warn('Ignored — contract mismatch', { received: contractAddress, expected: expectedContract, txId })
  //       return { status: 'ignored', reason: 'unsupported_token', message: `Token ${contractAddress} not supported` }
  //     }

  //   return null

  // }

  /**
   * Which asset is this contract, on this chain?
   *
   * The inverse of SUPPORTED_CONTRACTS, which is keyed `ISO_CHAIN`. Built
   * once rather than scanned per webhook, and it answers null for anything
   * we do not hold — a spam token, a chain we do not serve — which is what
   * replaces the Tatum-side `conditions` filter that not every chain
   * accepts.
   *
   * EVM contract addresses are compared lowercased; Solana mint addresses
   * are case-sensitive Base58 and are NOT lowercased. Getting that backwards
   * would silently drop every Solana deposit.
   */
  private static contractIndex: Map<string, string> | null = null;

  private isoForContract(contractAddress?: string, chainKey?: string): string | null {
    if (!contractAddress || !chainKey) return null;

    if (!eventService.contractIndex) {
      const index = new Map<string, string>();

      /**
       * Built from CHAIN_CONFIG, not from SUPPORTED_CONTRACTS.
       *
       * The same contract address was written down in three places: here,
       * SUPPORTED_CONTRACTS, and the STABLECOIN_CONTRACTS set inside
       * isAboveMinimumAmount. Three lists that must agree and nothing making
       * them agree.
       *
       * CHAIN_CONFIG is the one that already matters: it is what the
       * SUBSCRIPTION is created with. If the gate used a different list, a
       * deposit could arrive through a subscription for a contract the gate
       * had never heard of — filtered in by Tatum and filtered out by us.
       *
       * So the gate now reads the same source the subscription does, and a
       * test asserts the other lists still agree with it rather than hoping.
       */
      for (const [key, cfg] of Object.entries(CHAIN_CONFIG as Record<string, any>)) {
        if (!cfg?.isToken || !cfg?.tokenMint || !cfg?.blockchain || !cfg?.currency) continue;
        const iso = String(cfg.currency);
        const chain = String(cfg.blockchain);
        const contract = String(cfg.tokenMint);
        index.set(`${chain}:${contract}`, iso);
        index.set(`${chain}:${contract.toLowerCase()}`, iso);
        // Tron's webhook sends a symbol in place of the contract.
        index.set(`${chain}:${key}`, iso);
        if (cfg.tokenSymbol) index.set(`${chain}:${cfg.tokenSymbol}`, iso);
      }

      // Anything the hand-written list has that the config does not. Kept so
      // removing an entry from CHAIN_CONFIG cannot silently narrow the gate.
      for (const [key, contract] of Object.entries(this.SUPPORTED_CONTRACTS)) {
        const cut = key.indexOf('_');
        if (cut < 0) continue;
        const iso = key.slice(0, cut);
        const chain = key.slice(cut + 1);
        index.set(`${chain}:${contract}`, iso);
        index.set(`${chain}:${contract.toLowerCase()}`, iso);

        /**
         * Also index the KEY itself — 'TRON:USDT_TRON' → 'USDT'.
         *
         * Tron's INCOMING_FUNGIBLE_TX webhook delivers contractAddress as a
         * symbolic ticker label rather than the on-chain contract. Tatum
         * documents it ("Tron Mainnet: contractAddress Returning a Symbol")
         * and a commented-out branch in validateContract records it as
         * confirmed live: "USDT_TRON", not TR7NHq….
         *
         * It mattered less while the subscription's `conditions` filtered to
         * the real contract at Tatum's end. Tron rejects `templateId`, so
         * the advanced attributes are now dropped there — which means the
         * label arrives unfiltered and must resolve here or the deposit is
         * ignored as an unknown token.
         *
         * A contract address can never equal 'USDC_BASE', so indexing the
         * key for every chain adds no ambiguity.
         */
        index.set(`${chain}:${key}`, iso);
      }
      eventService.contractIndex = index;
    }

    return (
      eventService.contractIndex.get(`${chainKey}:${contractAddress}`) ??
      eventService.contractIndex.get(`${chainKey}:${contractAddress.toLowerCase()}`) ??
      null
    );
  }

  private validateContract(contractAddress: string, chain: string, wallet: any, txId: string) {
    const chainKey = this.WEBHOOK_CHAIN_MAP[chain]
    const lookupKey = `${wallet.currency?.ISO}_${chainKey}`
    const expectedContract = this.SUPPORTED_CONTRACTS[lookupKey]

    if (!expectedContract) {
        logger.warn('Ignored — no contract configured', { lookupKey, txId })
        return { status: 'ignored', reason: 'unsupported_chain_currency', message: `No contract for ${lookupKey}` }
    }

    // // TRON's INCOMING_FUNGIBLE_TX webhook delivers contractAddress as a
    // // symbolic ticker label (confirmed live: "USDT_TRON"), NOT the real
    // // on-chain contract address the way EVM and Solana payloads do. Since
    // // our subscription's `conditions` already filter at the Tatum level
    // // to the real contract, anything that reaches us here is already
    // // guaranteed correct — compare against the same label convention
    // // instead of the raw contract hash for this chain specifically.
    // if (chainKey === 'TRON') {
    //     if (contractAddress !== lookupKey) {
    //         logger.warn('Ignored — unexpected TRON token label', { received: contractAddress, expected: lookupKey, txId })
    //         return { status: 'ignored', reason: 'unsupported_token', message: `Unexpected TRON token label ${contractAddress}` }
    //     }
    //     return null // valid
    // }

    const matches = chainKey === 'SOLANA'
        ? contractAddress === expectedContract
        : contractAddress.toLowerCase() === expectedContract.toLowerCase();

    if (!matches) {
        logger.warn('Ignored — contract mismatch', { received: contractAddress, expected: expectedContract, txId })
        return { status: 'ignored', reason: 'unsupported_token', message: `Token ${contractAddress} not supported` }
    }

    return null
  }

  // private isSweepFeedback(
  //   address:      string,
  //   counterAddress: string,
  //   wallet:       any,
  //   adminWallet:  any
  // ): boolean {
  //     if (!adminWallet?.depositAddress) return false

  //     const masterAddress  = adminWallet.depositAddress.toLowerCase()
  //     const isInvolved     = counterAddress?.toLowerCase() === masterAddress || address?.toLowerCase() === masterAddress
  //     const isNotMaster    = wallet.depositAddress?.toLowerCase() !== masterAddress

  //     return isInvolved && isNotMaster
  // }

  private isSweepFeedback(
      address:        string,
      counterAddress: string,
      wallet:         any,
      adminWallet:    any,
      chain?:      string  // pass this in from the caller — needed to know when NOT to lowercase
  ): boolean {

      const chainKey = this.WEBHOOK_CHAIN_MAP[chain!]
     
      if (!adminWallet?.depositAddress) return false

      const caseSensitive = chainKey === 'TRON' || chainKey === 'SOLANA'

      const masterAddress = caseSensitive
          ? adminWallet.depositAddress
          : adminWallet.depositAddress.toLowerCase()

      const normalizedCounter = caseSensitive ? counterAddress : counterAddress?.toLowerCase()
      const normalizedAddress = caseSensitive ? address : address?.toLowerCase()
      const normalizedWalletDeposit = caseSensitive
          ? wallet.depositAddress
          : wallet.depositAddress?.toLowerCase()

      const isInvolved  = normalizedCounter === masterAddress || normalizedAddress === masterAddress
      const isNotMaster = normalizedWalletDeposit !== masterAddress

      return isInvolved && isNotMaster
  }

  private detectTransferType(
      previousBalance: any,
      currentBalance:  any,
      receivedAmount:  Decimal,
      txId:            string
  ): { transferType: 'CREDIT' | 'DEBIT'; balanceDifference: Decimal } {

      const prev             = new Decimal(previousBalance)
      const curr             = new Decimal(currentBalance)
      const balanceDifference = curr.minus(prev)
      const transferType     = balanceDifference.greaterThan(0) ? 'CREDIT' : 'DEBIT'

      logger.info('Transfer analysis', {
          previousBalance:  prev.toString(),
          currentBalance:   curr.toString(),
          balanceDifference: balanceDifference.toString(),
          receivedAmount:   receivedAmount.toString(),
          transferType,
          txId
      })

      // Warn on discrepancy but don't block
      if (transferType === 'CREDIT') {
          const discrepancy   = balanceDifference.minus(receivedAmount).abs()
          const maxDiscrepancy = new Decimal('0.00001')

          if (discrepancy.greaterThan(maxDiscrepancy)) {
              logger.warn('Balance increase mismatch', {
                  expected:    receivedAmount.toString(),
                  actual:      balanceDifference.toString(),
                  discrepancy: discrepancy.toString(),
                  txId
              })
          }
      }

      return { transferType, balanceDifference }
  }

  // ── Awaiting order handler — extracted from handleCreditTransaction ────────
  private async handleAwaitingOrder(params: {
      awaiting:     any
      syncedWallet: any
      amount:       string
      sender:       string
      transaction:  any
  }) {
      const { awaiting, syncedWallet, amount, sender, transaction } = params

      const expectedAmount   = new Decimal(awaiting.amount.toString())
      const availableBalance = new Decimal(syncedWallet.availableBalance)

      // Insufficient payment — queue refund
      if (availableBalance.lessThan(expectedAmount)) {
          const shortfall = expectedAmount.minus(availableBalance)

          logger.warn('Insufficient payment — queuing refund', {
              awaitingId:       awaiting.id,
              availableBalance: availableBalance.toString(),
              expectedAmount:   expectedAmount.toString(),
              shortfall:        shortfall.toString()
          })

          await this.orderProcessingQueue.add('initiate-refund', {
              awaitingId:     awaiting.id,
              senderAddress:  sender,
              currencyType:   awaiting.currency?.type,
              receivedAmount: amount,
              expectedAmount: expectedAmount.toString(),
              transactionId:  transaction.id
          })

          await prisma.awaiting.update({
              where: { id: awaiting.id },
              data:  { metadata: { receivedAmount: amount, expectedAmount: expectedAmount.toString() } }
          })

          return {
              status: 'queued',
              action: 'refund-insufficient-amount',
              details: { expected: expectedAmount.toString(), received: amount }
          }
      }

      // Sufficient payment — process order
      await orderService.process_Order_Queue({
          awaitingId:    awaiting.id,
          transactionId: transaction.id
      })

      await prisma.awaiting.update({ where: { id: awaiting.id }, data: { status: 'CONFIRMED' } })
      await ablyService.awaiting_Order_Update(awaiting.id)
      await anonService.cancelAwaitingExpiry(awaiting.id)

      return {
          status:        'queued',
          action:        'order-processing',
          awaitingId:    awaiting.id,
          transactionId: transaction.id
      }
  }

  // ── Sweep queuing — extracted from handleCreditTransaction ────────────────
  private queueSweep(params: {
      wallet:          any
      txId:            string
      amount:          string
      chain:           string
      contractAddress: string
  }) {
      const { wallet, txId, amount, chain, contractAddress } = params
      const internalChain = this.WEBHOOK_CHAIN_MAP[chain]

      if (!internalChain) return

      setImmediate(async () => {
          let sweepLog: any = null

          try {
              // Activate gas pump address first if needed
              if (gaspumpService.isGasPumpChain(internalChain)) {
                  console.log(`[GasPump] Activating ${wallet.depositAddress} on ${internalChain}`)
                  await gaspumpService.activateAddress(wallet.depositAddress, internalChain, wallet.currencyId)
                  console.log(`[GasPump] Activation complete`)
              }

              const shouldSweep =
                  wallet.userId !== config.Admin_Id &&
                  wallet.depositAddress &&
                  wallet.currencyId

              if (!shouldSweep) {
                  console.log(`[Sweep] Skipping — conditions not met`, {
                      isAdmin: wallet.userId === config.Admin_Id,
                      hasAddress: !!wallet.depositAddress,
                      hasCurrencyId: !!wallet.currencyId,
                  });
                  return;
              }

              sweepLog = await prisma.sweepLog.create({
                  data: {
                      walletId:    wallet.id,
                      userId:      wallet.userId,
                      depositTxId: txId,
                      amount,
                      stablecoin:  wallet.currency?.ISO || '',
                      chain:       internalChain,
                      status:      'QUEUED'
                  }
              })

              await sweepService.getSweepQueue(internalChain).add(
                  `sweep-${txId}`,
                  {
                      currencyId:     wallet.currencyId,
                      userId:         wallet.userId,
                      depositAddress: wallet.depositAddress,
                      derivationKey:  wallet.derivationKey,
                      amount,
                      chain:          internalChain,
                      contractAddress,
                      depositTxId:    txId,
                      sweepLogId:     sweepLog.id
                  },
                  { jobId: txId, attempts: 3, backoff: { type: 'exponential', delay: 5000 } }
              )

              console.log(`[Sweep] Queued — chain: ${internalChain}, txId: ${txId}`)

          } catch (err) {
              console.error(`[Sweep] Failed for ${txId}:`, err)
              if (sweepLog?.id) {
                  await prisma.sweepLog.update({
                      where: { id: sweepLog.id },
                      data:  { status: 'FAILED', error: (err as Error).message }
                  }).catch(console.error)
              }
          }
      })
  }

  private isAboveMinimumAmount(amount: string, contractAddress?: string): boolean {
    const STABLECOIN_CONTRACTS = new Set([
        '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913', // USDC BASE
        '0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48', // USDC ETH
        '0x3c499c542cef5e3811e1192ce70d8cc03d5c3359', // USDC POLYGON
        '0x8ac76a51cc950d9822d68b83fe1ad97b32cd580d', // USDC BSC
        '0xaf88d065e77c8cc2239327c5edb3a432268e5831', // USDC ARBITRUM
        '0x0b2c639c533813f4aa9d7837caf62653d097ff85', // USDC OPTIMISM
        '0xdac17f958d2ee523a2206206994597c13d831ec7', // USDT ETH
        '0xfde4c96c8593536e31f229ea8f37b2ada2699bb2', // USDT BASE
        '0xc2132d05d31c914a87c6611c10748aeb04b58e8f', // USDT POLYGON
        '0x55d398326f99059ff775485246999027b3197955', // USDT BSC
        '0xfd086bc7cd5c481dcc9c85ebe478a1c0b69fcbb9', // USDT ARBITRUM
        '0x94b008aa00579c1307b0ef2c499ad98a8ce58e58', // USDT OPTIMISM
        'TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t',         // USDT TRON
        'TEkxiTehnzSmSe2XqrBj4w32RUN966rdz8',          // USDC TRON
    ]);

    // Solana mint addresses are case-sensitive Base58 — never lowercase
    // these, unlike the EVM contracts above.
    const SOLANA_STABLECOIN_MINTS = new Set([
        'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v', // USDC SOLANA
        'Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB', // USDT SOLANA
    ]);

    const isStablecoin = !!contractAddress && (
        STABLECOIN_CONTRACTS.has(contractAddress.toLowerCase()) ||
        SOLANA_STABLECOIN_MINTS.has(contractAddress) // exact case, no .toLowerCase()
    );

    /**
     * By the time this runs, Gate 3 has already established the token is
     * one we hold — so `isStablecoin` is true for every caller that
     * matters, and the 0.0001 branch is a leftover.
     *
     * It is kept, but NOT as the permissive fallback it used to be. When
     * this was the only allowlist check, an unknown token got the LOWER
     * threshold: the function that was supposed to stop scam tokens waved
     * them through faster than real ones. If an unknown contract reaches
     * here now, something upstream has changed and the safe answer is no.
     */
    if (!isStablecoin) {
        logger.warn('Minimum-amount check reached with an unknown contract — refusing', {
            contractAddress,
            note: 'Gate 3 should have stopped this. Check the allowlist and WEBHOOK_CHAIN_MAP.',
        });
        return false;
    }

    return parseFloat(amount) >= 1;
  }

  // private isAboveMinimumAmount(amount: string, contractAddress?: string, chainKey?: string): boolean {
  //   const STABLECOIN_CONTRACTS = new Set([
  //       '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913', // USDC BASE
  //       '0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48', // USDC ETH
  //       '0x3c499c542cef5e3811e1192ce70d8cc03d5c3359', // USDC POLYGON
  //       '0x8ac76a51cc950d9822d68b83fe1ad97b32cd580d', // USDC BSC
  //       '0xaf88d065e77c8cc2239327c5edb3a432268e5831', // USDC ARBITRUM
  //       '0x0b2c639c533813f4aa9d7837caf62653d097ff85', // USDC OPTIMISM
  //       '0xdac17f958d2ee523a2206206994597c13d831ec7', // USDT ETH
  //       '0xfde4c96c8593536e31f229ea8f37b2ada2699bb2', // USDT BASE
  //       '0xc2132d05d31c914a87c6611c10748aeb04b58e8f', // USDT POLYGON
  //       '0x55d398326f99059ff775485246999027b3197955', // USDT BSC
  //       '0xfd086bc7cd5c481dcc9c85ebe478a1c0b69fcbb9', // USDT ARBITRUM
  //       '0x94b008aa00579c1307b0ef2c499ad98a8ce58e58', // USDT OPTIMISM
  //       // TRON removed from here — see TRON_STABLECOIN_LABELS below.
  //       // These were previously stored mixed-case in a set that gets
  //       // lowercase-compared, meaning they could never have matched even
  //       // before Tatum's ticker-label quirk was discovered.
  //   ]);

  //   // Solana mint addresses are case-sensitive Base58 — never lowercase these.
  //   const SOLANA_STABLECOIN_MINTS = new Set([
  //       'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v', // USDC SOLANA
  //       'Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB', // USDT SOLANA
  //   ]);

  //   // TRON's INCOMING_FUNGIBLE_TX webhook delivers contractAddress as a
  //   // symbolic ticker label (confirmed live: "USDT_TRON"), not the real
  //   // contract hash — see validateContract's identical carve-out.
  //   const TRON_STABLECOIN_LABELS = new Set(['USDT_TRON', 'USDC_TRON']);

  //   const isStablecoin = !!contractAddress && (
  //       STABLECOIN_CONTRACTS.has(contractAddress.toLowerCase()) ||
  //       SOLANA_STABLECOIN_MINTS.has(contractAddress) ||       // exact case
  //       TRON_STABLECOIN_LABELS.has(contractAddress)            // exact case
  //   );

  //   const minAmount = isStablecoin ? 1 : 0.0001;

  //   return parseFloat(amount) >= minAmount;
  // }

  private async isKnownUserAddress(address: string | undefined): Promise<boolean> {

      if (!address) return false; // fail closed, never silently match on undefined

      const knownAddress = await prisma.virtualAccountAddress.findFirst({
          where: {
              address: { equals: address, mode: 'insensitive' },
              isActive: true,
              virtualAccount: {
                  userId: { not: undefined }
              }
          },
          select: { id: true }
      });

      return !!knownAddress;
  }



  //  _____________________________________________ //
  // ----------------------------------------------//
  // ______________________________________________//

  async processRampWebhook(body: any) {
    const { event, data } = body
 
    logger.info('Ramp webhook received', { event, merchantReference: data.merchant_reference })
 
    // NEW — branch to the wallet-funding flow FIRST, before any Awaiting
    // lookup at all. This flow has no Awaiting record; routing it through
    // the existing logic below would just log "awaiting not found" and
    // silently drop the webhook, exactly the same class of bug as the
    // Nuvion outflows.completed dedup collision from earlier.
    console.log('🔍 TRACE [9] processRampWebhook entered', {
        event,
        merchantReference: data?.merchant_reference,
    });
 
    if (data.merchant_reference?.startsWith('WALLETFUND_')) {
        console.log('🔍 TRACE [9a] routing to processWalletFundingWebhook');
        return this.processWalletFundingWebhook(event, data)
    }
 
    if (data.merchant_reference?.startsWith('WALLETOFFRAMP_')) {
        console.log('🔍 TRACE [9b] routing to processInternalOfframpWebhook');
        return this.processInternalOfframpWebhook(event, data)
    }
 
    console.log('🔍 TRACE [9c] falling through to Awaiting-based P2P order logic', {
        reference: data.merchant_reference,
    });
 
    // Find the awaiting by merchant reference
    // Include pair + currencies so trackKycUsage can convert to USD
    const awaiting = await prisma.awaiting.findFirst({
        where:   { reference: data.merchant_reference },
        include: {
            order: {
                include: {
                    pair: {
                        include: {
                            baseCurrency:  true,
                            quoteCurrency: true,
                        }
                    }
                }
            }
        }
    })
 
    if (!awaiting) {
        logger.warn('Ramp webhook — awaiting not found', { reference: data.merchant_reference })
        return
    }
 
    if (!awaiting.isSynthetic) {
        logger.warn('Ramp webhook — awaiting is not synthetic', { awaitingId: awaiting.id })
        return
    }
 
    // Route to correct handler based on Quidax event names
    switch (event) {
 
      // ── SELL order (user pays fiat → receives crypto) = Quidax ONRAMP ────────
        case 'buy_transaction.processing':
            await this.handleOnrampProcessing(awaiting)
            break
 
        case 'buy_transaction.successful':
            await this.handleOnrampCompleted(awaiting)
            break
 
        case 'buy_transaction.failed':
            await this.handleRampFailed(awaiting, 'onramp')
            break
 
      // ── BUY order (user sends crypto → receives fiat) = Quidax OFFRAMP ───────
        case 'sell_transaction.processing':
            await this.handleOfframpProcessing(awaiting)
            break
 
        case 'sell_transaction.successful':
            await this.handleOfframpCompleted(awaiting, data)
            break
 
        case 'sell_transaction.failed':
            await this.handleRampFailed(awaiting, 'offramp')
            break
 
        default:
            logger.warn('Ramp webhook — unhandled event', { event })
    }
  }

  // ── ONRAMP: Quidax received the fiat, processing now ───────
  private async handleOnrampProcessing(awaiting: any) {
      await prisma.awaiting.update({
          where: { id: awaiting.id },
          data:  { status: 'PROCESSING' }
      })

      await ablyService.awaiting_Order_Update(awaiting.id)

      logger.info('Onramp processing', { awaitingId: awaiting.id })
  }

  // ── ONRAMP: Quidax has sent crypto to our deposit address ──
  // Tatum/Moralis will independently detect this same deposit
  // and run handleCreditTransaction() — we just update status
  // and notify frontend here, nothing more
  
  private async handleOnrampCompleted(awaiting: any) {
      await prisma.awaiting.update({
          where: { id: awaiting.id },
          data:  { status: 'SUCCESS' }
      })
  
      await ablyService.awaiting_Order_Update(awaiting.id)
  
      logger.info('Onramp completed — crypto delivered to admin wallet', {
          awaitingId: awaiting.id
      })
  
      // Queue post-action job — process_Post_Action_Job will find postDetails
      // (walletId = admin wallet, address = user's destination) and execute
      // the blockchain transfer from admin wallet to the user's wallet address
      const postDetails = await prisma.postDetails.findFirst({
          where: { awaitingId: awaiting.id, status: 'PENDING' }
      })
  
      if (postDetails) {
          await this.orderProcessingQueue.add('process-post-action', {
              awaitingId: awaiting.id
            },{ jobId: `post-action-${awaiting.id}` })
  
          logger.info('Queued post-action for onramp completion', {
              awaitingId: awaiting.id
          })
      } else {
          logger.warn('No pending postDetails found for completed onramp', {
              awaitingId: awaiting.id
          })
      }
  }
  


  // ── OFFRAMP: Quidax received the crypto, processing now ────
  private async handleOfframpProcessing(awaiting: any) {
      await prisma.awaiting.update({
          where: { id: awaiting.id },
          data:  { status: 'PROCESSING' }
      })

      await ablyService.awaiting_Order_Update(awaiting.id)

      logger.info('Offramp processing', { awaitingId: awaiting.id })
  }

  // ── OFFRAMP: Quidax has sent fiat to user's bank/momo ──────
  // This is the FINAL step for offramp — no Tatum involved
  // We trigger postActions ourselves here
  // ── OFFRAMP: Quidax has sent fiat to user's bank/momo ──────
  private async handleOfframpCompleted(awaiting: any, data: any) {
      await prisma.awaiting.update({
          where: { id: awaiting.id },
          data:  { status: 'SUCCESS' }
      });

      console.log('Offramp completed — user paid out', { awaitingId: awaiting.id, data });

      // ── Non-blocking KYC usage recording ──────────────────────────────────────
      // Offramp = SELL: user committed fiat (quoteCurrency), receives crypto.
      // awaiting.amount is in quoteCurrency — convert to USD via pair rate.
      trackKycUsage({
        userId:      awaiting.userId as string,
        amount:      Number(awaiting.amount),
        currencyIso: awaiting.order?.pair?.baseCurrency?.ISO ?? 'USDC',  // ✅ FIXED — crypto, not fiat
        // The order's price, then the shared table, never 1. See the note at
        // the process_Post_Action_Job call site for what `?? 1` did here.
        ratePerUsd:  Number(awaiting.order?.price)
          || kycRatePerUsd(String(awaiting?.order?.pair?.quoteCurrency?.ISO ?? 'NGN'))
          || Number.NaN,
        context:     `handleOfframpCompleted | awaitingId=${awaiting.id}`,
      });
  
      // if (awaiting.userId) {
      //     await ablyService.notifyUser(
      //         awaiting.userId,
      //         'Withdrawal Successful',
      //         `${awaiting.paymentDetails?.toAmount ?? ''} has been sent to your account.`
      //     );
      // }

      await ablyService.awaiting_Order_Update(awaiting.id);
      console.log('Offramp completed — user paid out passed through Ably', { awaitingId: awaiting.id, data });

      //  Send user notification
      if (awaiting.userId) {
        try {
            const payoutAmount = `${awaiting.paymentDetails?.toAmount ?? ''} ${awaiting.order?.pair?.quoteCurrency?.ISO ?? ''}`.trim();
            const payoutBody = `Your withdrawal of ${payoutAmount} has been sent to your bank account.`;

            /* The deep link needs a VirtualTransaction id. Nothing in this
               handler holds one — `awaiting` is fetched with only its order
               and pair included, and Awaiting carries no
               virtualTransactionId the way InternalOfframpRequest does.
               
               But `awaiting.reference` IS the Quidax merchant reference,
               and both handleFiatEvent and handleNuvionEvent find their
               VirtualTransaction by `reference`. So the same convention is
               tried here — guarded, because it is a convention and not a
               foreign key. With a row the user gets a push and a working
               receipt; without, this falls through to exactly what it did
               before, and the log says which. The first real offramp
               answers it. */
            const vtx = await prisma.virtualTransaction.findFirst({
                where: { reference: awaiting.reference },
            });

            if (vtx) {
                await notificationService.notify(
                    awaiting.userId,
                    {
                        kind:   'TRANSFER_LANDED',
                        txId:   vtx.id,
                        amount: payoutAmount,
                        to:     'your bank account',
                    },
                    { emailHtml: payoutBody },
                );
            } else {
                logger.warn('No VirtualTransaction for offramp payout — notifying without a deep link', {
                    awaitingId: awaiting.id,
                    reference:  awaiting.reference,
                });
                await notificationService.queue({
                    userId:  awaiting.userId,
                    title:   'Withdrawal Successful',
                    type:    'ORDER',
                    content: payoutBody,
                });
            }
        } catch (notifError) {
            logger.error(`Failed to queue notification for offramp completion ${awaiting.id}`, {
                error: notifError
            });
            // Don't fail the job if notification fails
        }
      }

      
      if (awaiting.order?.isSynthetic) {
          await prisma.order.update({
              where: { id: awaiting.order.id },
              data:  { status: 'OPEN', amount: awaiting.order.amount }
          });
          console.log('Offramp completed — user paid out passed through order update', { awaitingId: awaiting.id, data });
      }
  
      logger.info('Offramp completed — user paid out finally', { awaitingId: awaiting.id });
  }

  
  // ── Shared failure handler ──────────────────────────────────
  private async handleRampFailed(awaiting: any, type: 'onramp' | 'offramp') {
    await prisma.awaiting.update({
        where: { id: awaiting.id },
        data:  { status: 'FAILED' }   // ← already exists
    });

    if (awaiting.userId) {
        await ablyService.notifyUser(
            awaiting.userId,
            `${type === 'onramp' ? 'Purchase' : 'Withdrawal'} Failed`,
            type === 'onramp'
                ? 'Your purchase could not be processed. If you made payment, please contact support.'
                : 'Your withdrawal could not be processed. If funds were sent, please contact support immediately.'
        );
    }

    await ablyService.awaiting_Order_Update(awaiting.id);
    logger.error(`${type} failed`, { awaitingId: awaiting.id });
  }

  // ═══════════════════════════════════════════════════════════════════════
  // NEW — wallet-funding flow (direct top-up, no Awaiting/order involved)
  // ═══════════════════════════════════════════════════════════════════════
  
  private async processWalletFundingWebhook(event: string, data: any) {
    
      const record = await prisma.walletFundingRequest.findUnique({
          where: { merchantReference: data.merchant_reference },
          include: { currency: true },
      })
  
      if (!record) {
          logger.warn('Wallet funding webhook — record not found', { reference: data.merchant_reference })
          return
      }
  
      switch (event) {
          case 'buy_transaction.processing':
              await prisma.walletFundingRequest.update({
                  where: { id: record.id },
                  data: { status: 'PROCESSING' },
              })
              logger.info('Wallet funding processing', { id: record.id })
              break
  
          case 'buy_transaction.successful':
              await this.handleWalletFundingCompleted(record)
              break
  
          case 'buy_transaction.failed':
              await prisma.walletFundingRequest.update({
                  where: { id: record.id },
                  data: { status: 'FAILED', failureReason: 'Quidax reported transaction failed' },
              })
              await notificationService.notify(
                  record.userId,
                  {
                      kind:   'DEPOSIT_FAILED',
                      // No walletId on a funding request — the catalogue
                      // falls back to the activity list, where the failed
                      // funding is visible anyway.
                      amount: `${record.fiatAmount ?? ''} ${record.fiatCurrency ?? ''}`.trim(),
                      ref:    record.merchantReference,
                  },
                  {
                      emailHtml: 'Your wallet funding could not be processed. If you made payment, please contact support.',
                  },
              )
              logger.error('Wallet funding failed', { id: record.id })
              break
  
          default:
              logger.warn('Wallet funding webhook — unhandled event', { event })
      }
  }

  private async handleWalletFundingCompleted(record: any) {
 
      // Claim the record so a duplicate webhook can't double-process.
      // Only COMPLETED is terminal here — PROCESSING and
      // AWAITING_DEPOSIT must both still be claimable.
      const claimed = await prisma.$transaction(async (tx) => {
          const rows = await tx.$queryRaw<Array<{ id: string; status: string }>>`
              SELECT id, status FROM "WalletFundingRequest"
              WHERE id = ${record.id}
              FOR UPDATE
          `;
 
          if (!rows.length) return null;
          if (rows[0].status === 'COMPLETED') return null;
 
          await tx.walletFundingRequest.update({
              where: { id: record.id },
              data: { quidaxConfirmedAt: new Date() },
          });
 
          return true;
      }, { isolationLevel: 'Serializable' });
 
      if (!claimed) {
          logger.info('Wallet funding already completed — skipping', { id: record.id });
          return;
      }
 
      await this.settleWalletFunding(record.id);
  }

  private async settleWalletFunding(requestId: string) {
 
      const record = await prisma.walletFundingRequest.findUnique({
          where: { id: requestId },
          include: { currency: true },      // REQUIRED — see note above
      });
 
      if (!record) {
          logger.warn('settleWalletFunding — record not found', { requestId });
          return;
      }
 
      if (record.status === 'COMPLETED') {
          logger.info('Wallet funding already settled', { requestId });
          return;
      }
 
      if (record.status === 'FAILED') {
          logger.info('Wallet funding previously failed — not retrying automatically', { requestId });
          return;
      }
 
      if (!record.quidaxConfirmedAt) {
          logger.info('Wallet funding — Tatum credited but Quidax has not confirmed, deferring', { requestId });
          return;
      }
 
      // Guard the relation itself. If the include were ever dropped in a
      // refactor this fails loudly here rather than throwing an opaque
      // "cannot read ISO of undefined" three lines later.
      if (!record.currency?.ISO) {
          logger.error('Wallet funding — currency relation missing or not included', { requestId });
          await prisma.walletFundingRequest.update({
              where: { id: record.id },
              data: { status: 'FAILED', failureReason: 'Currency record missing' },
          });
          return;
      }
 
      const currencyISO = record.currency.ISO;
      const amount = record.expectedCryptoAmount.toString();

      /**
       * The buyer IS the treasury.
       *
       * Funding settles by moving the bought coin from the admin account to
       * the buyer's. When the admin funds their own wallet — a treasury
       * top-up, or testing from the admin account — source and destination
       * are one account, p2pTransfer refuses with "Cannot transfer to
       * yourself", and this used to be recorded as a FAILURE with "funds
       * held by admin but user not credited".
       *
       * That alert was the dangerous part: the deposit has already landed
       * in the destination, so acting on it means moving money that is
       * already correct, and double-crediting the treasury. A self-funding
       * is COMPLETE the moment the deposit lands; there is nothing to
       * transfer, which is not the same as nothing having happened.
       *
       * The deposit itself is verified first — below, by the balance check
       * that follows — so this does not mark anything settled before the
       * coin actually arrived.
       */
      const buyerIsTreasury = record.userId === config.Admin_Id;
 
      // ── Has the deposit reached admin yet? ────────────────────────
      let adminAccount;
      try {
          adminAccount = await virtualAccountService.getAccount(
              config.Admin_Id,
              currencyISO,
              'STANDARD',
              record.chain ?? undefined
          );
      } catch (err: any) {
          // getAccount THROWS when no account exists — it doesn't return
          // null. Without this catch the handler blows up on a
          // misconfigured currency rather than failing cleanly.
          logger.error('Wallet funding — admin account not found', {
              requestId, currency: currencyISO, chain: record.chain, error: err.message,
          });
          await prisma.walletFundingRequest.update({
              where: { id: record.id },
              data: { status: 'FAILED', failureReason: `Admin account not found for ${currencyISO}` },
          });
          return;
      }
 
      if (new Decimal(adminAccount.available).lt(new Decimal(amount))) {
          await prisma.walletFundingRequest.update({
              where: { id: record.id },
              data: { status: 'AWAITING_DEPOSIT' },
          });
 
          logger.info('Wallet funding — admin balance insufficient, awaiting on-chain deposit', {
              requestId,
              required: amount,
              adminAvailable: adminAccount.available.toString(),
          });
          return;
      }
 
      if (buyerIsTreasury) {
          /**
           * The balance check above has confirmed the coin is here, and
           * "here" is already the destination. Settle it without a
           * transfer, and say in the record why there is no transfer
           * reference against it — a COMPLETED funding with no movement
           * would otherwise look like a bug to whoever reads it next.
           */
          await prisma.walletFundingRequest.update({
              where: { id: record.id },
              data: { status: 'COMPLETED', completedAt: new Date() },
          });

          logger.info('Wallet funding settled — buyer is the treasury, no transfer needed', {
              requestId, amount, currency: currencyISO, chain: record.chain,
          });
          return;
      }

      try {
          const result = await virtualAccountService.p2pTransfer({
              fromUserId:  config.Admin_Id,
              toUserId:    record.userId,
              amount,
              currency:    currencyISO,
              blockchain:  record.chain ?? undefined,
              description: `Wallet funding — ${record.merchantReference}`,
              metadata: {
                  walletFundingRequestId: record.id,
                  merchantReference:      record.merchantReference,
                  quidaxReference:        record.quidaxReference,
                  fiatAmount:             record.fiatAmount?.toString(),
                  fiatCurrency:           record.fiatCurrency,
              },
          });
 
          await prisma.walletFundingRequest.update({
              where: { id: record.id },
              data: { status: 'COMPLETED', completedAt: new Date() },
          });
 
          trackKycUsage({
              userId:      record.userId,
              amount:      Number(record.expectedCryptoAmount),
              currencyIso: currencyISO,
              ratePerUsd:  1,
              context:     `walletFunding | id=${record.id}`,
          });
 
          await notificationService.notify(
              record.userId,
              {
                  kind:   'DEPOSIT_CREDITED',
                  // p2pTransfer returns the VirtualTransaction itself — it
                  // carries blockId, which only that table has. So this is
                  // the row /transaction/[id] loads, and the tap opens the
                  // receipt rather than just the wallet balance.
                  txId:   result.transaction.id,
                  amount: `${amount} ${currencyISO}`,
                  // merchantReference, not result.reference: the dedupe key
                  // should identify the FUNDING, which is stable however
                  // many times Quidax redelivers this webhook.
                  ref:    record.merchantReference,
              },
              {
                  emailHtml: `Your wallet has been credited with <strong>${amount} ${currencyISO}</strong>. Thanks for choosing Vyre.`,
              },
          );
 
          logger.info('Wallet funding settled — admin→user transfer complete', {
              requestId, reference: result.reference, amount,
          });
 
      } catch (error: any) {
          // Distinguish a balance race from a real failure. p2pTransfer
          // re-checks balance inside its own transaction, so a concurrent
          // debit can fail it even though the check above passed. That's
          // retryable, not terminal.
          const isBalanceIssue =
              error?.message?.includes('Insufficient balance') ||
              error?.message?.includes('could not serialize access');
 
          if (isBalanceIssue) {
              await prisma.walletFundingRequest.update({
                  where: { id: record.id },
                  data: { status: 'AWAITING_DEPOSIT' },
              });
              logger.warn('Wallet funding — transfer hit a balance race, will retry on next admin credit', {
                  requestId, error: error.message,
              });
              return;
          }
 
          logger.error('Wallet funding settlement FAILED', { requestId, error: error.message });
 
          await prisma.walletFundingRequest.update({
              where: { id: record.id },
              data: { status: 'FAILED', failureReason: error.message },
          });
 
          logger.error(
              'MANUAL ACTION REQUIRED — funds held by admin but user not credited',
              { requestId, userId: record.userId, amount, currency: currencyISO }
          );
      }
  }

  private async processInternalOfframpWebhook(event: string, data: any) {
     
    console.log('🔍 TRACE [10] processInternalOfframpWebhook entered', {
          event,
          merchantReference: data.merchant_reference,
      });

      const record = await prisma.internalOfframpRequest.findUnique({
          where: { merchantReference: data.merchant_reference },
      })
 
      if (!record) {
          logger.warn('Internal offramp webhook — record not found', {
              reference: data.merchant_reference,
          })
          return
      }

      console.log('🔍 TRACE [10b] found record', { id: record.id, currentStatus: record.status });
 
      switch (event) {
 
          case 'sell_transaction.processing':
              // Quidax has seen our on-chain deposit and is processing
              // the fiat payout. Nothing to move yet.
              console.log('🔍 TRACE [11-processing] handling sell_transaction.processing');

              if (record.status !== 'COMPLETED') {
                  await prisma.internalOfframpRequest.update({
                      where: { id: record.id },
                      data: { status: 'PROCESSING' },
                  })
              }
              logger.info('Internal offramp processing', { id: record.id })
              break
 
          case 'sell_transaction.successful':
           console.log('🔍 TRACE [11-success] handling sell_transaction.successful — calling complete()');


              let completed: Awaited<ReturnType<typeof internalOfframpService.complete>> = null;
              try {
                  // Captured, where it used to be discarded. complete() returns
                  // the InternalOfframpRequest — which carries
                  // virtualTransactionId, the row /transaction/[id] loads — and
                  // returns NULL when the request was already COMPLETED. So
                  // this doubles as a replay guard: a redelivered Quidax
                  // webhook gets null and sends nothing, without relying on the
                  // dedupe key to catch it afterwards.
                  completed = await internalOfframpService.complete({
                      merchantReference: data.merchant_reference,
                      actualFiatAmount: data.to_amount ?? data.amount ?? undefined,
                  })
                  console.log('🔍 TRACE [11-success-a] complete() returned without throwing');
              } catch (err: any) {
                  console.log('🔍 TRACE [11-success-b] ❌ complete() THREW', { error: err?.message });
                  throw err;
              }
 
              // KYC usage — the stablecoin amount IS the USD value
              trackKycUsage({
                  userId:      record.userId,
                  amount:      Number(record.cryptoAmount),
                  currencyIso: record.cryptoCurrency,
                  ratePerUsd:  1,
                  context:     `internalOfframp | id=${record.id}`,
              })
 
              if (completed) {
                  await notificationService.notify(
                      completed.userId,
                      {
                          kind:   'DEPOSIT_CREDITED',
                          // The crypto-side payout transaction. That IS the
                          // withdrawal from the user's point of view — their
                          // stablecoin leaving is the event, the naira arriving
                          // is its result. Nullable on the record, and the
                          // catalogue falls back to the activity list.
                          txId:   completed.virtualTransactionId ?? undefined,
                          /* The FIAT figure, not the crypto one: this
                             notification is about money landing in their NGN
                             wallet. The email below keeps the conversion story.
                             
                             NOT completed.actualFiatAmount. complete() reads
                             the request inside its transaction, updates it,
                             then returns the PRE-update copy — so that field
                             is still null here and the push would have read
                             "NGN has landed in your wallet" with no number in
                             it. The webhook's own figure is the same one
                             complete() just wrote, and it resolves in the same
                             order complete() does. */
                          amount: `${data.to_amount ?? data.amount ?? completed.expectedFiatAmount?.toString() ?? ''} ${completed.fiatCurrency}`.trim(),
                          ref:    completed.merchantReference,
                      },
                      {
                          emailHtml: `Your ${record.cryptoAmount} ${record.cryptoCurrency} has been converted and credited to your ${record.fiatCurrency} wallet.`,
                      },
                  );
              }
              break
 
          case 'sell_transaction.failed':
              // ⚠️ SERIOUS CASE: our crypto may already be sitting with
              // Quidax. Releasing the user's block makes them whole, but
              // Vyre is then short the crypto until it's recovered.
              // Deliberately flagged loudly rather than handled silently.
              console.log('🔍 TRACE [11-failed] handling sell_transaction.failed');
              logger.error(
                  'Internal offramp FAILED at Quidax — crypto may already have been sent. MANUAL RECONCILIATION REQUIRED.',
                  {
                      id: record.id,
                      txHash: record.txHash,
                      merchantReference: record.merchantReference,
                  }
              )
 
              await internalOfframpService.failRequest(
                  record.id,
                  'Quidax reported the sell transaction failed'
              )
 
              {
                  const failBody = 'Your withdrawal could not be completed and your funds have been returned to your wallet. Please contact support if you have questions.';

                  /* TRANSFER_FAILED requires a txId, and deliberately so: its
                     dedupe key is `transfer:<txId>:failed`. Letting that be
                     undefined would key every failed withdrawal in the system
                     to the same string, so the second one ever would be
                     swallowed as a replay of the first.
                     
                     virtualTransactionId is set right after the payout block
                     is created, so it is almost always present — but it is
                     nullable on the model, and "almost always" is not a type.
                     Without it, fall through to the old path: email and an
                     in-app row, exactly as before, no push. */
                  if (record.virtualTransactionId) {
                      await notificationService.notify(
                          record.userId,
                          {
                              kind:   'TRANSFER_FAILED',
                              // The same VirtualTransaction failRequest()
                              // releases just above.
                              txId:   record.virtualTransactionId,
                              amount: `${record.cryptoAmount} ${record.cryptoCurrency}`,
                              to:     'your bank account',
                              // Deliberately no `reason`. Quidax's wording is
                              // for the reconciliation log above, not a lock
                              // screen, and the catalogue already says the
                              // money is back.
                          },
                          { emailHtml: failBody },
                      );
                  } else {
                      logger.warn('Offramp failure has no virtualTransactionId — notifying without a deep link', { id: record.id });
                      await notificationService.queue({
                          userId: record.userId,
                          title: 'Withdrawal Failed',
                          type: 'GENERAL',
                          content: failBody,
                      });
                  }
              }
              break
 
          default:
            console.log('🔍 TRACE [11-unhandled] unrecognised event type', { event });
              logger.warn('Internal offramp webhook — unhandled event', { event })
      }
  }



  // async handleNuvionEvent(jobData: { eventType: string; data: any; rawBody: any }) {
  //     const { eventType, data, rawBody } = jobData;
 
  //     logger.info('Processing Nuvion event (async)', { eventType });
  //     logger.info('Nuvion webhook raw payload', { eventType, rawBody });
 
  //     switch (eventType) {
 
  //         case 'accounts.created': {
  //             const account = data?.account;
  //             if (!account?.id) {
  //                 logger.warn('accounts.created — no account.id in payload, check raw payload above');
  //                 break;
  //             }
  //             const existing = await prisma.nuvionTreasuryAccount.findUnique({ where: { nuvionAccountId: account.id } });
  //             if (existing) {
  //                 logger.info(`NuvionTreasuryAccount for ${account.id} already exists — skipping`);
  //                 break;
  //             }
  //             const chain = account.meta?.asset_type === 'stablecoin' ? account.meta?.network : null;
  //             await prisma.nuvionTreasuryAccount.create({
  //                 data: {
  //                     currency: account.currency,
  //                     nuvionAccountId: account.id,
  //                     accountType: account.type,
  //                     displayName: account.display_name,
  //                     chain,
  //                     isActive: true,
  //                 },
  //             });
  //             logger.info(`NuvionTreasuryAccount created for ${account.currency}${chain ? ` (${chain})` : ''}: ${account.id}`);
  //             break;
  //         }
 
  //         case 'account_details.created': {
  //             const accountDetails = data?.account_details;
  //             if (!accountDetails?.id) {
  //                 logger.warn('account_details.created — no account_details.id in payload, check raw payload above');
  //                 break;
  //             }
  //             if (accountDetails.asset_type !== 'stablecoin') {
  //                 logger.info('account_details.created for a non-stablecoin account — no treasury action needed', { accountDetailsId: accountDetails.id });
  //                 break;
  //             }
  //             const treasuryAccount = await prisma.nuvionTreasuryAccount.findFirst({ where: { nuvionAccountId: accountDetails.account_id } });
  //             if (!treasuryAccount) {
  //                 logger.warn(`account_details.created for stablecoin wallet ${accountDetails.id} — no matching NuvionTreasuryAccount for account_id ${accountDetails.account_id}`);
  //                 break;
  //             }
  //             if (treasuryAccount.nuvionAccountDetailsId) {
  //                 logger.info(`NuvionTreasuryAccount ${treasuryAccount.id} already has a wallet recorded — skipping`);
  //                 break;
  //             }
  //             await prisma.nuvionTreasuryAccount.update({
  //                 where: { id: treasuryAccount.id },
  //                 data: {
  //                     chain: accountDetails.chain,
  //                     walletAddress: accountDetails.account_number,
  //                     nuvionAccountDetailsId: accountDetails.id,
  //                     walletStatus: accountDetails.status,
  //                 },
  //             });
  //             logger.info(`Wallet recorded (pending) on NuvionTreasuryAccount ${treasuryAccount.id} — ${accountDetails.chain}: ${accountDetails.account_number}`);
  //             break;
  //         }
 
  //         case 'account_details.updated': {
  //             const detailsId = data?.id;
  //             const newStatus = data?.status;
  //             if (!detailsId) {
  //                 logger.warn('account_details.updated — no id in payload, check raw payload above');
  //                 break;
  //             }
  //             const treasuryAccount = await prisma.nuvionTreasuryAccount.findUnique({ where: { nuvionAccountDetailsId: detailsId } });
  //             if (!treasuryAccount) {
  //                 logger.warn(`account_details.updated for ${detailsId} — no matching NuvionTreasuryAccount found`);
  //                 break;
  //             }
  //             if (treasuryAccount.walletStatus === newStatus) {
  //                 logger.info(`NuvionTreasuryAccount ${treasuryAccount.id} wallet already "${newStatus}" — skipping duplicate update`);
  //                 break;
  //             }
  //             await prisma.nuvionTreasuryAccount.update({
  //                 where: { id: treasuryAccount.id },
  //                 data: { walletStatus: newStatus, walletAddress: data?.account_number ?? treasuryAccount.walletAddress },
  //             });
  //             if (newStatus === 'active') {
  //                 logger.info(`✅ Wallet on NuvionTreasuryAccount ${treasuryAccount.id} (${treasuryAccount.chain}) is now ACTIVE: ${treasuryAccount.walletAddress}`);
  //             } else {
  //                 logger.info(`NuvionTreasuryAccount ${treasuryAccount.id} wallet status updated to "${newStatus}"`);
  //             }
  //             break;
  //         }
 
  //         case 'outflows.created': {
  //             logger.info('outflows.created received — informational only, no action needed', {
  //                 nuvionOutflowId: data?.id, uniqueReference: data?.unique_reference,
  //             });
  //             break;
  //         }
 
  //         case 'outflows.completed': {
  //             const nuvionOutflowId = data?.id;
  //             const uniqueReference = data?.unique_reference;
  //             if (!uniqueReference && !nuvionOutflowId) {
  //                 logger.warn('outflows.completed — could not identify the transfer, check raw payload above');
  //                 break;
  //             }
  //             const transferRequest = uniqueReference
  //                 ? await prisma.transferRequest.findUnique({ where: { idempotencyKey: uniqueReference }, include:{ currency: true } })
  //                 : await prisma.transferRequest.findFirst({ where: { reference: nuvionOutflowId }, include:{ currency: true } });
  //             if (!transferRequest) {
  //                 logger.warn(`No matching TransferRequest for outflows.completed (id=${nuvionOutflowId}, ref=${uniqueReference})`);
  //                 break;
  //             }
  //             if (transferRequest.status !== 'PROCESSING') {
  //                 logger.info(`TransferRequest ${transferRequest.id} is "${transferRequest.status}", not PROCESSING — skipping outflows.completed`);
  //                 break;
  //             }
 
  //             // UNIFIED — both CRYPTO and BANK types now have a real
  //             // VirtualTransaction/Block, found the exact same way.
  //             const transaction = await prisma.virtualTransaction.findFirst({ where: { reference: transferRequest.idempotencyKey } });
  //             if (!transaction || !transaction.blockId) {
  //                 logger.error(`[NUVION OUTFLOW — MANUAL ACTION NEEDED] TransferRequest ${transferRequest.id} has no matching VirtualTransaction/Block`);
  //                 break;
  //             }
 
  //             // Only genuine remaining difference — which function
  //             // actually completes the block.
  //             if (transferRequest.type === 'CRYPTO') {
  //                 await virtualAccountService.completeGlobalPayoutBlock({ transactionId: transaction.id, blockId: transaction.blockId, externalRef: nuvionOutflowId });
  //             } else {
  //                 await virtualAccountService.completeBankWithdrawal({ transactionId: transaction.id, blockId: transaction.blockId, externalRef: nuvionOutflowId });
  //             }
 
  //             await prisma.transferRequest.update({
  //                 where: { id: transferRequest.id },
  //                 data: {
  //                     status: 'COMPLETED',
  //                     completedAt: new Date(),
  //                     ...(!transferRequest.reference && nuvionOutflowId && { reference: nuvionOutflowId }),
  //                     ...(transferRequest.actualFeeUsd == null && data?.applicable_fee != null && {
  //                         actualFeeUsd: toDecimal(Number(data.applicable_fee) / 100), // minor units, like every Nuvion amount
  //                     }),
  //                 } as any,
  //             });
 
  //             const completedAccount = await prisma.virtualAccount.findUnique({ where: { id: transaction.fromAccountId! } });

  //             const paymentMethod = transferRequest.beneficiaryPaymentDetailId
  //               ? await prisma.beneficiaryPaymentDetail.findUnique({ where: { id: transferRequest.beneficiaryPaymentDetailId } })
  //               : null;
 
  //             const beneficiary = transferRequest.beneficiaryId
  //             ? await prisma.beneficiary.findUnique({ where: { id: transferRequest.beneficiaryId } })
  //             : null;
    
  //             const currency = await prisma.currency.findUnique({
  //               where: { id: transferRequest.currencyId },
  //               select: { ISO: true },
  //             });

  //             const readableCode = currency ? toNuvionCurrencyCode(currency.ISO) : transferRequest.currencyId;
    
  //             const displayAmount = DecimalUtil.roundForDisplay(transferRequest.amount, readableCode);

  //             const maskedAccount = paymentMethod?.accountNumber
  //             ? `${String(paymentMethod.accountNumber).slice(0, 4)}****${String(paymentMethod.accountNumber).slice(-4)}`
  //             : 'N/A';

  //             if (completedAccount) {
  //                 await notificationService.queue({
  //                     userId: completedAccount.userId,
  //                     title: 'Transfer Sent',
  //                     content: `Your global transfer of <strong>${displayAmount} ${readableCode}</strong> to ${(beneficiary?.bank as any)?.accountName ?? 'the recipient'} (${paymentMethod?.bankName ?? 'N/A'}) was successful.
  //                                 <br>Reference: ${transferRequest.reference}
  //                                 <br>Account: ${maskedAccount}`,
  //                     type: 'GENERAL',
  //                 });
  //             }

              

  //             logger.info(`TransferRequest ${transferRequest.id} completed via outflows.completed webhook`);
  //             break;
  //         }
 
  //         case 'outflows.failed':
  //         case 'outflows.cancelled':
  //         case 'outflows.refunded': {
  //             const nuvionOutflowId = data?.id;
  //             const uniqueReference = data?.unique_reference;
  //             const statusReason = data?.status_reason;
  //             if (!uniqueReference && !nuvionOutflowId) {
  //                 logger.warn(`${eventType} — could not identify the transfer, check raw payload above`);
  //                 break;
  //             }
  //             const transferRequest = uniqueReference
  //                 ? await prisma.transferRequest.findUnique({ where: { idempotencyKey: uniqueReference }, include:{ currency: true } })
  //                 : await prisma.transferRequest.findFirst({ where: { reference: nuvionOutflowId }, include:{ currency: true } });
  //             if (!transferRequest) {
  //                 logger.warn(`No matching TransferRequest for ${eventType} (id=${nuvionOutflowId}, ref=${uniqueReference})`);
  //                 break;
  //             }
  //             if (transferRequest.status !== 'PROCESSING') {
  //                 logger.info(`TransferRequest ${transferRequest.id} is "${transferRequest.status}", not PROCESSING — skipping ${eventType}`);
  //                 break;
  //             }
 
  //             // UNIFIED — same lookup for both types now.
  //             const transaction = await prisma.virtualTransaction.findFirst({ where: { reference: transferRequest.idempotencyKey } });
  //             if (!transaction || !transaction.blockId) {
  //                 logger.error(`[NUVION OUTFLOW — MANUAL ACTION NEEDED] TransferRequest ${transferRequest.id} has no matching VirtualTransaction/Block`);
  //                 break;
  //             }
 
  //             let failed;
  //             if (transferRequest.type === 'CRYPTO') {
  //                 failed = await virtualAccountService.failGlobalPayoutBlock({ transactionId: transaction.id, blockId: transaction.blockId, reason: statusReason ?? `Nuvion reported ${eventType}` });
  //             } else {
  //                 failed = await virtualAccountService.failBankWithdrawal({ transactionId: transaction.id, blockId: transaction.blockId, reason: statusReason ?? `Nuvion reported ${eventType}` });
  //             }
 
  //             await prisma.transferRequest.update({
  //                 where: { id: transferRequest.id },
  //                 data: { status: 'FAILED', errorMessage: statusReason ?? eventType, failedAt: new Date() },
  //             });

  //             const currency = await prisma.currency.findUnique({
  //                 where: { id: transferRequest.currencyId },
  //                 select: { ISO: true },
  //             });
  //             const readableCode = currency ? toNuvionCurrencyCode(currency.ISO) : transferRequest.currencyId;
 
  //             const failedAccount = await prisma.virtualAccount.findUnique({ where: { id: transaction.fromAccountId! } });

  //             if (failedAccount) {
  //                 await notificationService.queue({
  //                     userId: failedAccount.userId,
  //                     title: 'Transfer Unsuccessful',
  //                     content: `Your global transfer of <strong>${DecimalUtil.roundForDisplay(transferRequest.amount, readableCode)} ${readableCode}</strong> could not be completed.
  //                                 <br>Reason: ${statusReason ?? eventType}
  //                                 <br>The funds have been returned to your balance.`,
  //                     type: 'GENERAL',
  //                 });
  //             }

  //             // The user's funds are released above. The treasury's cached
  //             // figure is a separate thing: blockCryptoPayout reserved
  //             // amount + Nuvion fee against it when the funds were frozen, and
  //             // the transfer never went out, so Nuvion's real balance never
  //             // moved. Re-sync it from the source of truth, the same way
  //             // inflows.completed does. Idempotent, so a repeated webhook is
  //             // harmless.
  //             if (transferRequest.type === 'CRYPTO') {
  //                 const txnMeta = transaction.metadata as any;
  //                 if (txnMeta?.treasuryAccountId) {
  //                     const treasury = await prisma.nuvionTreasuryAccount.findUnique({ where: { id: txnMeta.treasuryAccountId } });
  //                     if (treasury) {
  //                         const account = await getAccount(treasury.nuvionAccountId);
  //                         if (account.success && account.balance) {
  //                             await prisma.nuvionTreasuryAccount.update({
  //                                 where: { id: treasury.id },
  //                                 data: { lastKnownAvailable: account.balance.available, lastSyncedAt: new Date() },
  //                             });
  //                             logger.info(`Treasury ${treasury.id} re-synced after a failed payout: ${account.balance.available}`);
  //                         } else {
  //                             logger.error(`Treasury ${treasury.id} could not be re-synced after a failed payout`, { error: account.error });
  //                         }
  //                     }
  //                 }
  //             }
              
  //             logger.info(`TransferRequest ${transferRequest.id} failed via ${eventType} webhook — funds released`);
  //             break;
  //         }

  //         case 'inflows.completed': {
  //             const accountId = data?.account_id;
  //             const amount = data?.amount;
 
  //             if (!accountId) {
  //                 logger.warn('inflows.completed — no account_id in payload, check raw payload above');
  //                 break;
  //             }
 
  //             const treasury = await prisma.nuvionTreasuryAccount.findUnique({ where: { nuvionAccountId: accountId } });
  //             if (!treasury) {
  //                 logger.info(`inflows.completed for account ${accountId} — not a tracked treasury account, ignoring`);
  //                 break;
  //             }
 
  //             // Real re-sync from source of truth, not local arithmetic —
  //             // avoids any ambiguity about fee deduction or unit
  //             // conversion (amount here is in the smallest unit, e.g.
  //             // cents, and applicable_fee complicates a naive add).
  //             const account = await getAccount(treasury.nuvionAccountId);
  //             if (account.success && account.balance) {
  //                 await prisma.nuvionTreasuryAccount.update({
  //                     where: { id: treasury.id },
  //                     data: {
  //                         lastKnownAvailable: account.balance.available,
  //                         lastSyncedAt: new Date(),
  //                         // Real top-up confirmed — reset the manual
  //                         // tracking counter automatically, rather than
  //                         // relying on ops to remember to do it.
  //                         pendingManualTopupUsd: 0,
  //                     },
  //                 });
  //                 logger.info(`✅ Treasury ${treasury.id} re-synced after inflow: ${account.balance.available} ${treasury.currency}. pendingManualTopupUsd reset.`);
  //             } else {
  //                 logger.error(`inflows.completed — treasury ${treasury.id} found but getAccount() failed to re-sync`, { error: account.error });
  //             }
  //             break;
  //         }
 
  //         // ── Genuinely unknown event families — logged only ─────────
  //         // accounts.updated / accounts.deleted / account_details.deleted
  //         // inflows.completed / inflows.failed (Feature A — still blocked)
  //         // funding_sessions.updated
  //         // payment_intent.completed / failed / cancelled
  //         // payment_dispute.created / completed
  //         // payment_refund.completed / failed
 
  //         default:
  //             logger.info(`Nuvion webhook event "${eventType}" received but not yet handled`, { rawBody });
  //     }
  // }

  async handleNuvionEvent(jobData: { eventType: string; data: any; rawBody: any }) {
      const { eventType, data, rawBody } = jobData;
 
      logger.info('Processing Nuvion event (async)', { eventType });
      logger.info('Nuvion webhook raw payload', { eventType, rawBody });
 
      switch (eventType) {
 
          case 'accounts.created': {
              const account = data?.account;
              if (!account?.id) {
                  logger.warn('accounts.created — no account.id in payload, check raw payload above');
                  break;
              }
              const existing = await prisma.nuvionTreasuryAccount.findUnique({ where: { nuvionAccountId: account.id } });
              if (existing) {
                  logger.info(`NuvionTreasuryAccount for ${account.id} already exists — skipping`);
                  break;
              }
              const chain = account.meta?.asset_type === 'stablecoin' ? account.meta?.network : null;
              await prisma.nuvionTreasuryAccount.create({
                  data: {
                      currency: account.currency,
                      nuvionAccountId: account.id,
                      accountType: account.type,
                      displayName: account.display_name,
                      chain,
                      isActive: true,
                  },
              });
              logger.info(`NuvionTreasuryAccount created for ${account.currency}${chain ? ` (${chain})` : ''}: ${account.id}`);
              break;
          }
 
          case 'account_details.created': {
              const accountDetails = data?.account_details;
              if (!accountDetails?.id) {
                  logger.warn('account_details.created — no account_details.id in payload, check raw payload above');
                  break;
              }
              if (accountDetails.asset_type !== 'stablecoin') {
                  logger.info('account_details.created for a non-stablecoin account — no treasury action needed', { accountDetailsId: accountDetails.id });
                  break;
              }
              const treasuryAccount = await prisma.nuvionTreasuryAccount.findFirst({ where: { nuvionAccountId: accountDetails.account_id } });
              if (!treasuryAccount) {
                  logger.warn(`account_details.created for stablecoin wallet ${accountDetails.id} — no matching NuvionTreasuryAccount for account_id ${accountDetails.account_id}`);
                  break;
              }
              if (treasuryAccount.nuvionAccountDetailsId) {
                  logger.info(`NuvionTreasuryAccount ${treasuryAccount.id} already has a wallet recorded — skipping`);
                  break;
              }
              await prisma.nuvionTreasuryAccount.update({
                  where: { id: treasuryAccount.id },
                  data: {
                      chain: accountDetails.chain,
                      walletAddress: accountDetails.account_number,
                      nuvionAccountDetailsId: accountDetails.id,
                      walletStatus: accountDetails.status,
                  },
              });
              logger.info(`Wallet recorded (pending) on NuvionTreasuryAccount ${treasuryAccount.id} — ${accountDetails.chain}: ${accountDetails.account_number}`);
              break;
          }
 
          case 'account_details.updated': {
              const detailsId = data?.id;
              const newStatus = data?.status;
              if (!detailsId) {
                  logger.warn('account_details.updated — no id in payload, check raw payload above');
                  break;
              }
              const treasuryAccount = await prisma.nuvionTreasuryAccount.findUnique({ where: { nuvionAccountDetailsId: detailsId } });
              if (!treasuryAccount) {
                  logger.warn(`account_details.updated for ${detailsId} — no matching NuvionTreasuryAccount found`);
                  break;
              }
              if (treasuryAccount.walletStatus === newStatus) {
                  logger.info(`NuvionTreasuryAccount ${treasuryAccount.id} wallet already "${newStatus}" — skipping duplicate update`);
                  break;
              }
              await prisma.nuvionTreasuryAccount.update({
                  where: { id: treasuryAccount.id },
                  data: { walletStatus: newStatus, walletAddress: data?.account_number ?? treasuryAccount.walletAddress },
              });
              if (newStatus === 'active') {
                  logger.info(`✅ Wallet on NuvionTreasuryAccount ${treasuryAccount.id} (${treasuryAccount.chain}) is now ACTIVE: ${treasuryAccount.walletAddress}`);
              } else {
                  logger.info(`NuvionTreasuryAccount ${treasuryAccount.id} wallet status updated to "${newStatus}"`);
              }
              break;
          }
 
          case 'outflows.created': {
              logger.info('outflows.created received — informational only, no action needed', {
                  nuvionOutflowId: data?.id, uniqueReference: data?.unique_reference,
              });
              break;
          }
 
          case 'outflows.completed': {
              const nuvionOutflowId = data?.id;
              const uniqueReference = data?.unique_reference;
              if (!uniqueReference && !nuvionOutflowId) {
                  logger.warn('outflows.completed — could not identify the transfer, check raw payload above');
                  break;
              }
 
              // B1 — a treasury conversion's own outflow leg, not a customer
              // payout. It has no TransferRequest by design (the replenishment
              // row tracks it), so letting it reach the lookup below produced
              // "No matching TransferRequest" on every successful conversion.
              //
              // This is also the genuine settlement confirmation: the row is
              // marked CONVERTED when the transfer is ACCEPTED, and this event
              // is Nuvion saying it actually settled.
              if (uniqueReference?.startsWith('NVCONV-')) {
                  logger.info(`${eventType}: treasury conversion ${uniqueReference} settled at Nuvion`, { nuvionOutflowId });
                  break;
              }
 
              const transferRequest = uniqueReference
                  ? await prisma.transferRequest.findUnique({ where: { idempotencyKey: uniqueReference }, include:{ currency: true } })
                  : await prisma.transferRequest.findFirst({ where: { reference: nuvionOutflowId }, include:{ currency: true } });
              if (!transferRequest) {
                  logger.warn(`No matching TransferRequest for outflows.completed (id=${nuvionOutflowId}, ref=${uniqueReference})`);
                  break;
              }
              if (transferRequest.status !== 'PROCESSING') {
                  logger.info(`TransferRequest ${transferRequest.id} is "${transferRequest.status}", not PROCESSING — skipping outflows.completed`);
                  break;
              }
 
              // UNIFIED — both CRYPTO and BANK types now have a real
              // VirtualTransaction/Block, found the exact same way.
              const transaction = await prisma.virtualTransaction.findFirst({ where: { reference: transferRequest.idempotencyKey } });
              if (!transaction || !transaction.blockId) {
                  logger.error(`[NUVION OUTFLOW — MANUAL ACTION NEEDED] TransferRequest ${transferRequest.id} has no matching VirtualTransaction/Block`);
                  break;
              }
 
              // Only genuine remaining difference — which function
              // actually completes the block.
              if (transferRequest.type === 'CRYPTO') {
                  await virtualAccountService.completeGlobalPayoutBlock({ transactionId: transaction.id, blockId: transaction.blockId, externalRef: nuvionOutflowId });
              } else {
                  await virtualAccountService.completeBankWithdrawal({ transactionId: transaction.id, blockId: transaction.blockId, externalRef: nuvionOutflowId });
              }
 
              await prisma.transferRequest.update({
                  where: { id: transferRequest.id },
                  data: {
                      status: 'COMPLETED',
                      completedAt: new Date(),
                      ...(!transferRequest.reference && nuvionOutflowId && { reference: nuvionOutflowId }),
                      // CHANGED — was toDecimal(), which is module-private in
                      // nuvionpayout.service.ts and so may not exist here. This
                      // line runs AFTER the block is committed, so a throw here
                      // leaves the money moved and the request at PROCESSING.
                      ...(transferRequest.actualFeeUsd == null && data?.applicable_fee != null && {
                          actualFeeUsd: new Decimal(Number(data.applicable_fee) / 100), // minor units, like every Nuvion amount
                      }),
                  } as any,
              });
 
              const completedAccount = await prisma.virtualAccount.findUnique({ where: { id: transaction.fromAccountId! } });
 
              const paymentMethod = transferRequest.beneficiaryPaymentDetailId
                ? await prisma.beneficiaryPaymentDetail.findUnique({ where: { id: transferRequest.beneficiaryPaymentDetailId } })
                : null;
 
              const beneficiary = transferRequest.beneficiaryId
              ? await prisma.beneficiary.findUnique({ where: { id: transferRequest.beneficiaryId } })
              : null;
 
              const currency = await prisma.currency.findUnique({
                where: { id: transferRequest.currencyId },
                select: { ISO: true },
              });
 
              const readableCode = currency ? toNuvionCurrencyCode(currency.ISO) : transferRequest.currencyId;
 
              const displayAmount = DecimalUtil.roundForDisplay(transferRequest.amount, readableCode);
 
              const maskedAccount = paymentMethod?.accountNumber
              ? `${String(paymentMethod.accountNumber).slice(0, 4)}****${String(paymentMethod.accountNumber).slice(-4)}`
              : 'N/A';
 
              if (completedAccount) {
                  await notificationService.notify(
                      completedAccount.userId,
                      {
                          kind:   'TRANSFER_LANDED',
                          // transaction.id, NOT transferRequest.id. These are
                          // different tables: the app's /transaction/[id] loads
                          // a VirtualTransaction, and `transaction` above is
                          // exactly that, looked up by the transfer's
                          // idempotencyKey. A transferRequest id here compiles,
                          // sends, and opens a screen that finds nothing.
                          // Non-null: the guard above breaks out without one.
                          txId:   transaction.id,
                          amount: `${displayAmount} ${readableCode}`,
                          to:     (beneficiary?.bank as any)?.accountName ?? 'the recipient',
                      },
                      {
                          // CHANGED — transferRequest is the copy read BEFORE the
                          // update above, so on the duplicate-reference path its
                          // reference is still null even though the row now has it.
                          emailHtml: `Your global transfer of <strong>${displayAmount} ${readableCode}</strong> to ${(beneficiary?.bank as any)?.accountName ?? 'the recipient'} (${paymentMethod?.bankName ?? 'N/A'}) was successful.
                                  <br>Reference: ${transferRequest.reference ?? nuvionOutflowId}
                                  <br>Account: ${maskedAccount}`,
                      },
                  );
              }
 
              // NEW — the payout is done and the user is debited. Now send that
              // stablecoin on to Nuvion so the USD treasury gets its money back.
              // Never throws, and decides for itself whether the amount is worth
              // sending: below the chain threshold it goes on
              // pendingManualTopupUsd instead of being sent.
              //
              // Placed after the notification so a problem here cannot stop the
              // user being told their transfer succeeded.
              if (transferRequest.type === 'CRYPTO') {
                  await scheduleReplenishmentForPayout(transferRequest.id);
              }
 
              logger.info(`TransferRequest ${transferRequest.id} completed via outflows.completed webhook`);
              break;
          }
 
          case 'outflows.failed':
          case 'outflows.cancelled':
          case 'outflows.refunded': {
              const nuvionOutflowId = data?.id;
              const uniqueReference = data?.unique_reference;
              const statusReason = data?.status_reason;
              if (!uniqueReference && !nuvionOutflowId) {
                  logger.warn(`${eventType} — could not identify the transfer, check raw payload above`);
                  break;
              }
 
              // B2 — the conversion's own outflow leg FAILING is serious, not
              // noise. The replenishment row is set to CONVERTED when Nuvion
              // ACCEPTS the transfer, not when it settles, so if it later fails
              // the row is lying and the USD treasury never received the money.
              // Dropping this event (as "No matching TransferRequest" did)
              // leaves a silently false CONVERTED.
              if (uniqueReference?.startsWith('NVCONV-')) {
                  // NVCONV-<transferRequestId> or NVCONV-<transferRequestId>-r<generation>
                  const convTransferId = uniqueReference
                      .slice('NVCONV-'.length)
                      .replace(/-r\d+$/, '');
 
                  // Guarded, so a repeated delivery cannot drag a row back after
                  // a person has already recovered it.
                  const moved = await prisma.treasuryReplenishment.updateMany({
                      where: { transferRequestId: convTransferId, status: 'CONVERTED' },
                      data: {
                          status: 'CONVERT_FAILED',
                          statusUpdatedAt: new Date(),
                          note: `Nuvion reported ${eventType} on the conversion transfer ${nuvionOutflowId}: ${statusReason ?? 'no reason given'}`,
                      },
                  });
 
                  logger.error(
                      `[TREASURY CONVERSION ${eventType.toUpperCase()}] ${uniqueReference} — the USD treasury was NOT replenished`,
                      {
                          transferRequestId: convTransferId,
                          nuvionOutflowId,
                          statusReason,
                          rowCorrected: moved.count === 1,
                          note: moved.count === 1
                              ? 'Row moved CONVERTED -> CONVERT_FAILED. The stablecoin should still be in the stablecoin account; confirm, then retry the conversion.'
                              : 'Row was not in CONVERTED — check its current status before doing anything.',
                      },
                  );
                  break;
              }
 
              const transferRequest = uniqueReference
                  ? await prisma.transferRequest.findUnique({ where: { idempotencyKey: uniqueReference }, include:{ currency: true } })
                  : await prisma.transferRequest.findFirst({ where: { reference: nuvionOutflowId }, include:{ currency: true } });
              if (!transferRequest) {
                  logger.warn(`No matching TransferRequest for ${eventType} (id=${nuvionOutflowId}, ref=${uniqueReference})`);
                  break;
              }
              if (transferRequest.status !== 'PROCESSING') {
                  logger.info(`TransferRequest ${transferRequest.id} is "${transferRequest.status}", not PROCESSING — skipping ${eventType}`);
                  break;
              }
 
              // UNIFIED — same lookup for both types now.
              const transaction = await prisma.virtualTransaction.findFirst({ where: { reference: transferRequest.idempotencyKey } });
              if (!transaction || !transaction.blockId) {
                  logger.error(`[NUVION OUTFLOW — MANUAL ACTION NEEDED] TransferRequest ${transferRequest.id} has no matching VirtualTransaction/Block`);
                  break;
              }
 
              let failed;
              if (transferRequest.type === 'CRYPTO') {
                  failed = await virtualAccountService.failGlobalPayoutBlock({ transactionId: transaction.id, blockId: transaction.blockId, reason: statusReason ?? `Nuvion reported ${eventType}` });
              } else {
                  failed = await virtualAccountService.failBankWithdrawal({ transactionId: transaction.id, blockId: transaction.blockId, reason: statusReason ?? `Nuvion reported ${eventType}` });
              }
 
              await prisma.transferRequest.update({
                  where: { id: transferRequest.id },
                  data: { status: 'FAILED', errorMessage: statusReason ?? eventType, failedAt: new Date() },
              });
 
              const currency = await prisma.currency.findUnique({
                  where: { id: transferRequest.currencyId },
                  select: { ISO: true },
              });
              const readableCode = currency ? toNuvionCurrencyCode(currency.ISO) : transferRequest.currencyId;
 
              const failedAccount = await prisma.virtualAccount.findUnique({ where: { id: transaction.fromAccountId! } });
 
              if (failedAccount) {
                  await notificationService.notify(
                      failedAccount.userId,
                      {
                          kind:   'TRANSFER_FAILED',
                          // See the note on the completed branch — VirtualTransaction,
                          // not TransferRequest.
                          txId:   transaction.id,
                          amount: `${DecimalUtil.roundForDisplay(transferRequest.amount, readableCode)} ${readableCode}`,
                          to:     'the recipient',
                          reason: statusReason ?? undefined,
                      },
                      {
                          emailHtml: `Your global transfer of <strong>${DecimalUtil.roundForDisplay(transferRequest.amount, readableCode)} ${readableCode}</strong> could not be completed.
                                  <br>Reason: ${statusReason ?? eventType}
                                  <br>The funds have been returned to your balance.`,
                      },
                  );
              }
 
              // The user's funds are released above. The treasury's cached
              // figure is a separate thing: blockCryptoPayout reserved
              // amount + Nuvion fee against it when the funds were frozen, and
              // the transfer never went out, so Nuvion's real balance never
              // moved. Re-sync it from the source of truth, the same way
              // inflows.completed does. Idempotent, so a repeated webhook is
              // harmless.
              if (transferRequest.type === 'CRYPTO') {
                  const txnMeta = transaction.metadata as any;
                  if (txnMeta?.treasuryAccountId) {
                      const treasury = await prisma.nuvionTreasuryAccount.findUnique({ where: { id: txnMeta.treasuryAccountId } });
                      if (treasury) {
                          const account = await getAccount(treasury.nuvionAccountId);
                          if (account.success && account.balance) {
                              await prisma.nuvionTreasuryAccount.update({
                                  where: { id: treasury.id },
                                  data: { lastKnownAvailable: account.balance.available, lastSyncedAt: new Date() },
                              });
                              logger.info(`Treasury ${treasury.id} re-synced after a failed payout: ${account.balance.available}`);
                          } else {
                              logger.error(`Treasury ${treasury.id} could not be re-synced after a failed payout`, { error: account.error });
                          }
                      }
                  }
              }
 
              logger.info(`TransferRequest ${transferRequest.id} failed via ${eventType} webhook — funds released`);
              break;
          }
 
          case 'inflows.completed': {
              const accountId = data?.account_id;
 
              if (!accountId) {
                  logger.warn('inflows.completed — no account_id in payload, check raw payload above');
                  break;
              }
 
              const treasury = await prisma.nuvionTreasuryAccount.findUnique({ where: { nuvionAccountId: accountId } });
              if (!treasury) {
                  logger.info(`inflows.completed for account ${accountId} — not a tracked treasury account, ignoring`);
                  break;
              }
 
              // Real re-sync from source of truth, not local arithmetic —
              // avoids any ambiguity about fee deduction or unit
              // conversion (amount here is in the smallest unit, e.g.
              // cents, and applicable_fee complicates a naive add).
              //
              // This part is unconditional: it copies Nuvion's own figure, which
              // is true whatever the inflow was. The backlog counter is NOT
              // touched here — see below for why.
              const account = await getAccount(treasury.nuvionAccountId);
              if (account.success && account.balance) {
                  await prisma.nuvionTreasuryAccount.update({
                      where: { id: treasury.id },
                      data: {
                          lastKnownAvailable: account.balance.available,
                          lastSyncedAt: new Date(),
                      },
                  });
                  logger.info(`Treasury ${treasury.id} re-synced after inflow: ${account.balance.available} ${treasury.currency}`);
              } else {
                  logger.error(`inflows.completed — treasury ${treasury.id} found but getAccount() failed to re-sync`, { error: account.error });
              }
 
              // Is this deposit one of our own replenishments arriving? If so,
              // this starts the conversion into the USD treasury.
              //
              // depositEventFromNuvion converts the minor-unit amount (1000 is
              // 10.00) and takes the chain hash from meta.provider_reference,
              // NOT unique_reference, which is a different value on the same
              // payload. It returns null for anything that is not a successful
              // inflow, so a pending or failed one starts nothing.
              //
              // ONLY FOR STABLECOIN TREASURIES. A replenishment deposit can
              // only ever land in a stablecoin account; the USD account receives
              // the conversion's own book transfer, which is the far end of this
              // same flow. Running that through the matcher reported UNMATCHED on
              // every successful conversion — noise that buries a real one.
              if (treasury.currency !== 'USD') {
                  const deposit = depositEventFromNuvion(rawBody);
                  if (deposit) {
                      const outcome = await handleDepositConfirmed(deposit);
                      logger.info(`inflows.completed — replenishment deposit check: ${outcome}`, { eventId: deposit.eventId });
 
                      // An UNMATCHED stablecoin deposit is a genuine external
                      // top-up, so it does discharge part of the below-threshold
                      // backlog. Decrement by what arrived rather than zeroing:
                      // a $10 top-up against a $14 backlog leaves $4 owed, not
                      // nothing. The counter lives on the USD row, which is
                      // where scheduleReplenishmentForPayout increments it —
                      // never on the stablecoin row that received this inflow.
                      if (outcome === 'UNMATCHED') {
                          const usdTreasury = await prisma.nuvionTreasuryAccount.findFirst({
                              where: { currency: 'USD', isActive: true },
                              select: { id: true, pendingManualTopupUsd: true },
                          });
                          if (usdTreasury) {
                              const owed = new Decimal((usdTreasury.pendingManualTopupUsd ?? 0).toString());
                              const arrived = new Decimal(deposit.amount);
                              const left = owed.minus(arrived);
                              const next = left.gt(0) ? left : new Decimal(0);
                              await prisma.nuvionTreasuryAccount.update({
                                  where: { id: usdTreasury.id },
                                  data: { pendingManualTopupUsd: next as any },
                              });
                              logger.info(`Manual top-up of ${arrived} seen: backlog ${owed} -> ${next}`);
                          }
                      }
                  }
              } else {
                  logger.info(`inflows.completed on the USD treasury (${treasury.id}) — balance re-synced, no deposit matching needed`);
              }
              break;
          }
 
          // ── Genuinely unknown event families — logged only ─────────
          // accounts.updated / accounts.deleted / account_details.deleted
          // inflows.failed (Feature A — still blocked)
          // funding_sessions.updated
          // payment_intent.completed / failed / cancelled
          // payment_dispute.created / completed
          // payment_refund.completed / failed
 
          default:
              logger.info(`Nuvion webhook event "${eventType}" received but not yet handled`, { rawBody });
      }
  }
 

  // event.service.ts — handleDiditEvent
  // Two-workflow model:
  //   Workflow A (identity): ID + liveness + face match + AML  → Tier 2
  //   Workflow B (address):  POA only                          → Tier 3
  //
  // Branches on workflow_id, which is CONFIRMED present in every webhook
  // payload (e.g. "ba34438d-1a87-4ab5-86c7-f7cee1b11ebf").

async handleDiditEvent(jobData: { body: any }) {
    const { body } = jobData;
    const { session_id, status, vendor_data, decision, workflow_id } = body;

    /** Tier granted by the Didit government-ID + selfie session. */
    const TIER_IDENTITY = TIER_FOR_GRANT.didit_identity;
    /** Tier granted by the Didit proof-of-address session. */
    const TIER_ADDRESS = TIER_FOR_GRANT.didit_address;
 
    logger.info('Processing Didit event (async)', { session_id, status, vendor_data, workflow_id });
    logger.info('Didit webhook raw payload', { body });
 
    if (!vendor_data) {
        logger.warn('Didit webhook has no vendor_data — cannot identify which Vyre user this belongs to', { session_id });
        return;
    }
 
    const user = await prisma.user.findUnique({ where: { id: vendor_data } });
    if (!user) {
        logger.warn(`No Vyre user found for Didit vendor_data ${vendor_data}`);
        return;
    }
 
    // ─── Which workflow fired? ────────────────────────────────────────
    const isIdentityWorkflow = workflow_id === config.DIDIT_IDENTITY_WORKFLOW_ID;
    const isAddressWorkflow  = workflow_id === config.DIDIT_ADDRESS_WORKFLOW_ID;
 
    if (!isIdentityWorkflow && !isAddressWorkflow) {
        logger.warn(
            `Didit webhook for unrecognised workflow_id "${workflow_id}" — no tier action taken. ` +
            `Expected identity=${config.DIDIT_IDENTITY_WORKFLOW_ID} or address=${config.DIDIT_ADDRESS_WORKFLOW_ID}`,
            { session_id, userId: user.id }
        );
        return;
    }
 
    // ─── Session state tracking ───────────────────────────────────────
    // Per-workflow columns so the two flows never overwrite each other.
    await prisma.user.update({
        where: { id: user.id },
        data: isIdentityWorkflow
            ? { diditSessionId: session_id, diditKycStatus: status }
            : { diditAddressSessionId: session_id, diditAddressKycStatus: status },
    });
 
    // CONFIRMED status vocabulary: Not Started | In Progress | Approved |
    // Declined | In Review | Abandoned | Expired | Kyc Expired.
    if (status !== 'Approved') {
        // Record non-approved terminal outcomes so declines/expiries are
        // visible in the audit trail rather than vanishing.
        if (['Declined', 'Expired', 'Abandoned', 'Kyc Expired'].includes(status)) {
            await prisma.kycVerification.create({
                data: {
                    userId: user.id,
                    type: isIdentityWorkflow ? 'PHOTO_ID_SELFIE' : 'PROOF_OF_ADDRESS',
                    country: user.country ?? 'GLOBAL',
                    status: 'FAILED',
                    dojahRef: session_id,
                    dojahData: decision ?? undefined,
                    reviewNote: `Didit session ended with status "${status}"`,
                    resolvedAt: new Date(),
                },
            });
        }
 
        logger.info(`Didit session ${session_id} status "${status}" — no tier promotion`);
        return;
    }
 
    // ══════════════════════════════════════════════════════════════════
    // IDENTITY WORKFLOW → Tier 1  (was Tier 2)
    // ══════════════════════════════════════════════════════════════════
    if (isIdentityWorkflow) {
 
        await prisma.kycVerification.create({
            data: {
                userId: user.id,
                type: 'PHOTO_ID_SELFIE',
                country: user.country ?? 'GLOBAL',
                status: 'APPROVED',
                dojahRef: session_id,
                dojahData: decision ?? undefined,
                resolvedAt: new Date(),
            },
        });
 
        // ─── AML audit trail ──────────────────────────────────────────
        // CONFIRMED: decision.aml_screenings is a plural ARRAY with
        // hits[] / score / status / total_hits / entity_type / screened_data.
        const amlScreening = decision?.aml_screenings?.[0];
 
        if (amlScreening) {
            const totalHits = amlScreening.total_hits ?? amlScreening.hits?.length ?? 0;
            const amlScore  = amlScreening.score ?? 0;
            const amlStatus = amlScreening.status ?? null;
 
            const amlFlagged =
                totalHits > 0 ||
                amlScore > 0 ||
                (!!amlStatus && amlStatus !== 'Approved');
 
            await prisma.kycVerification.create({
                data: {
                    userId: user.id,
                    type: 'AML',
                    country: user.country ?? 'GLOBAL',
                    status: amlStatus === 'Approved' ? 'APPROVED' : 'FAILED',
                    dojahRef: session_id,
                    dojahData: amlScreening,
                    flaggedForReview: amlFlagged,
                    reviewNote: amlFlagged
                        ? `Didit AML: status=${amlStatus ?? 'unknown'}, totalHits=${totalHits}, score=${amlScore}, entityType=${amlScreening.entity_type ?? 'unknown'}, screenedName="${amlScreening.screened_data?.full_name ?? 'unknown'}"`
                        : null,
                    resolvedAt: new Date(),
                },
            });
 
            if (amlFlagged) {
                logger.warn(`Didit AML flagged for review — user ${user.id}, session ${session_id}, hits=${totalHits}, score=${amlScore}`);
            }
        } else {
            logger.warn(
                `Identity workflow session ${session_id} had no aml_screenings entry — AML audit record NOT created.`,
                { decisionKeys: decision ? Object.keys(decision) : null }
            );
        }
 
        // CONFIRMED: id_verifications[0] carries first_name / last_name /
        // date_of_birth / gender / document_number / nationality.
        const idVerification = decision?.id_verifications?.[0];
 
        const alreadyAtTier = (user.kycTier ?? 0) >= TIER_IDENTITY;
 
        await prisma.user.update({
            where: { id: user.id },
            data: {
                // Never demote. Matters more than it did: a user who reached
                // tier 2 by address, or tier 3 by manual review, can re-run
                // identity verification at any time and must not drop to 1.
                ...(alreadyAtTier ? {} : { kycTier: TIER_IDENTITY, kycTier1At: new Date() }),
 
                legalFirstName: idVerification?.first_name ?? user.legalFirstName,
                legalLastName: idVerification?.last_name ?? user.legalLastName,
                legalNameVerifiedAt: new Date(),
 
                // Gender arrives as "M"/"F"; existing column holds lowercase
                legalDateOfBirth: idVerification?.date_of_birth
                    ? new Date(idVerification.date_of_birth)
                    : user.legalDateOfBirth,
                legalGender: idVerification?.gender
                    ? String(idVerification.gender).toLowerCase()
                    : user.legalGender,
 
                dojahLivenessRef: `didit_${session_id}`, // legacy field name, reused
            },
        });
 
        if (alreadyAtTier) {
            logger.info(`User ${user.id} already at kycTier ${user.kycTier} — identity session ${session_id} processed without re-promotion`);
            return;
        }
 
        logger.info(`User ${user.id} upgraded to kycTier ${TIER_IDENTITY} via Didit identity session ${session_id}`);
 
        await notificationService.notify(
            user.id,
            { kind: 'KYC_APPROVED', tier: TIER_IDENTITY },
            {
                // Was a hardcoded "$50,000/month" sentence. Now derived, so
                // the number a user is told is the number that is enforced.
                // Kept for the EMAIL only — the push says "your limits have
                // gone up" and routes to /kyc, where the figure is live.
                emailHtml: upgradeMessage(TIER_IDENTITY),
            },
        );
 
        return;
    }
 
    // ══════════════════════════════════════════════════════════════════
    // ADDRESS WORKFLOW → Tier 2  (was Tier 3)
    // ══════════════════════════════════════════════════════════════════
 
    // Address verification alone must never grant the address tier. The
    // endpoint blocks this, but the webhook is a public surface and
    // shouldn't rely on that.
    //
    // The bar is TIER_IDENTITY, not a literal — under the old numbering this
    // read `< 2` and meant "identity done". Renumbering without moving it
    // would have made this check demand the very tier it grants.
    if ((user.kycTier ?? 0) < TIER_IDENTITY) {
        logger.warn(
            `Address workflow approved for user ${user.id} at kycTier ${user.kycTier} — NOT promoting. Identity verification must come first.`,
            { session_id }
        );
        return;
    }
 
    // CONFIRMED from a real standalone-address payload: poa_verifications
    // is a plural array; id_verifications / aml_screenings / face_matches
    // / liveness_checks are all null in this workflow.
    const poa = decision?.poa_verifications?.[0];
    const parsedAddress = poa?.poa_parsed_address;
 
    if (!poa || poa.status !== 'Approved') {
        logger.warn(
            `Address session ${session_id} overall status Approved but poa_verifications[0].status is "${poa?.status ?? 'missing'}" — not promoting`,
            { userId: user.id }
        );
        return;
    }
 
    // ─── Fraud check 1: document tampering ────────────────────────────
    const meta = poa.document_metadata ?? {};
    const tamperSignals: string[] = [];
 
    if (meta.is_tampered === true) tamperSignals.push('is_tampered');
    if (meta.image_anomalies?.detected === true) tamperSignals.push('image_anomalies');
    if (meta.overlay_manipulation?.detected === true) tamperSignals.push('overlay_manipulation');
    if (meta.processed_by_known_editor) tamperSignals.push(`edited_by:${meta.processed_by_known_editor}`);
 
    // ─── Fraud check 2: name on document matches verified identity ────
    const nameOnDoc = String(poa.name_on_document ?? '').toUpperCase().trim();
    const legalFirstRaw = String(user.legalFirstName ?? '').toUpperCase().trim();
    const legalLastRaw = String(user.legalLastName ?? '').toUpperCase().trim();
 
    const legalFirstToken = legalFirstRaw.split(/\s+/)[0] ?? '';
 
    const NAME_MATCH_THRESHOLD = 80; // ⚠️ tune against real data
    const diditScore = poa.name_match_score_id_verification;
 
    let nameMatches: boolean;
    let nameCheckMethod: string;
 
    if (typeof diditScore === 'number') {
        nameMatches = diditScore >= NAME_MATCH_THRESHOLD;
        nameCheckMethod = `didit_score=${diditScore}`;
    } else if (legalFirstToken && legalLastRaw && nameOnDoc) {
        // ⚠️ Substring comparison: a short surname can match inside an
        // unrelated word, and initials or diacritics fail it. Fails closed,
        // which is the safe direction, at the cost of review volume.
        nameMatches =
            nameOnDoc.includes(legalFirstToken) &&
            nameOnDoc.includes(legalLastRaw);
        nameCheckMethod = `local_compare(doc="${nameOnDoc}", expected="${legalFirstToken} ${legalLastRaw}")`;
    } else {
        nameMatches = false;
        nameCheckMethod = `insufficient_data(doc="${nameOnDoc}", legalFirst="${legalFirstRaw}", legalLast="${legalLastRaw}")`;
    }
 
    // ─── Hold for review if anything looks wrong ──────────────────────
    if (tamperSignals.length > 0 || !nameMatches) {
        const reasons = [
            ...(tamperSignals.length ? [`tamper signals: ${tamperSignals.join(', ')}`] : []),
            ...(!nameMatches ? [`name mismatch via ${nameCheckMethod}`] : []),
        ];
 
        logger.warn(
            `Address POA held for review — user ${user.id}, session ${session_id}: ${reasons.join(' | ')}`
        );
 
        await prisma.kycVerification.create({
            data: {
                userId: user.id,
                type: 'PROOF_OF_ADDRESS',
                country: user.country ?? 'GLOBAL',
                status: 'PENDING',
                dojahRef: session_id,
                dojahData: poa,
                flaggedForReview: true,
                reviewNote:
                    `Tier ${TIER_ADDRESS} POA held: ${reasons.join(' | ')}. ` +
                    `Document: ${poa.document_type ?? 'unknown'} issued by ${poa.issuer ?? 'unknown'} on ${poa.issue_date ?? 'unknown'}. ` +
                    `Address: ${poa.poa_formatted_address ?? 'unparsed'}.`,
                // ⚠️ Requires kycVerification.resolvedAt to be nullable.
                resolvedAt: null,
            },
        });
 
        // Deliberately NOT promoting, and deliberately NOT notifying the
        // user — a fraud hold shouldn't tell the holder which check
        // caught them.
        return;
    }
 
    // ─── Promote ──────────────────────────────────────────────────────
    const alreadyAtTier = (user.kycTier ?? 0) >= TIER_ADDRESS;
 
    await prisma.user.update({
        where: { id: user.id },
        data: {
            // Never demote — and now this guard carries real weight, because
            // tier 3 sits above this one and is granted by hand. A manually
            // upgraded user re-running address verification must stay at 3.
            ...(alreadyAtTier ? {} : { kycTier: TIER_ADDRESS, kycTier2At: new Date() }),
 
            // NOTE: kycTier1At is deliberately NOT touched here. The old
            // handler rewrote the identity timestamp on every approval,
            // destroying the real date the user completed identity
            // verification.
            //
            // Same for legalFirstName / legalLastName / legalNameVerifiedAt
            // / dojahLivenessRef / diditSessionId — all identity-flow
            // fields. The address payload has id_verifications: null, so
            // writing them here would either no-op or wipe good data.
 
            // Capture the verified address — the actual point of this flow.
            ...(parsedAddress
                ? {
                      address: parsedAddress.formatted_address ?? poa.poa_formatted_address ?? undefined,
                      city: parsedAddress.city ?? undefined,
                      state: parsedAddress.region ?? undefined,
                      country: parsedAddress.country ?? undefined,
                      postalCode: parsedAddress.postal_code ?? undefined,
                  }
                : {}),
        },
    });
 
    await prisma.kycVerification.create({
        data: {
            userId: user.id,
            type: 'PROOF_OF_ADDRESS',
            country: parsedAddress?.country ?? user.country ?? 'GLOBAL',
            status: 'APPROVED',
            dojahRef: session_id,
            dojahData: poa,
            flaggedForReview: false,
            reviewNote: `POA approved via ${nameCheckMethod}. ${poa.document_type ?? 'document'} from ${poa.issuer ?? 'unknown issuer'}.`,
            resolvedAt: new Date(),
        },
    });
 
    if (alreadyAtTier) {
        logger.info(`User ${user.id} already at kycTier ${user.kycTier} — address session ${session_id} processed, address data refreshed`);
        return;
    }
 
    logger.info(`User ${user.id} upgraded to kycTier ${TIER_ADDRESS} via Didit address session ${session_id}`);
 
    await notificationService.notify(
        user.id,
        { kind: 'KYC_APPROVED', tier: TIER_ADDRESS },
        {
            // Derived. Also carries the onward step, which the old copy
            // could not: tier 3 is now something a user has to ASK for, so
            // the notification that lands them at tier 2 is the natural
            // place to say so. That sentence stays in the email — it is
            // too much for a lock screen, and /kyc shows the button anyway.
            emailHtml: upgradeMessage(TIER_ADDRESS),
        },
    );
}




   
}

export default new eventService()