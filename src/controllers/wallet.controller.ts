import logger from '../config/logger';
import { PrismaClient } from '@prisma/client';
import { Paystack } from 'paystack-sdk';
import { Request, Response } from 'express';
import { KJUR } from 'jsrsasign';
import prisma from '../config/prisma.client';
import axios from "axios";
import orderService from '../services/order.service';
import paystackService from '../services/paystack.service';
import notificationService from '../services/notification.service';
import config from '../config/env.config';
import smsService from '../services/sms.service';
import mobilePushService from '../services/mobilePush.service';
import walletService from '../services/wallet.service';
import { beneficiaryType, currencyType } from '@prisma/client';
import { subMinutes } from 'date-fns';
import * as crypto from 'crypto';
import {createHmac} from 'node:crypto';
import { generateRefCode, generateSignature, isValidSignature } from '../utils';
import Decimal from 'decimal.js';
import transactionService from '../services/transaction.service';
import { previewGlobalPayoutFee } from '../services/feePreview.service';
import fernService from '../services/fern.service';
import { fetchBeneficiaries,deleteBeneficiary } from '../services/beneficiary.service';


class WalletController {


  async getRate(req: Request, res: Response) {
    const { currency, basePair, amount } = req.query;

    try {
      console.log('query',req.query)

      if (!currency || !basePair) {
        return res.status(400).json({ 
          success: false, 
          msg: "Currency and basePair are required query parameters." 
        });
      }
  

      const response = await walletService.getRate(currency as string, basePair as string)

      let convertedAmount: any | undefined;

      if (amount && !isNaN(Number(amount))) {
        convertedAmount = (Number(amount) * response.value).toFixed(2); 
      }

      

      return res
        .status(200)
        .json({
          msg:`rate fetched successfully`,
          success: true,
          rate: response,
          value: convertedAmount
        });


    } catch (error) {
      console.log(error);
      res.status(500).send(error);
    }
  }

  async generate_Bank_Account_handler(req: Request & Record<string, any>, res: Response) {
    const { user } = req;
    const walletId = req.params.walletId

    try {

      if(!walletId){
        return res.status(400)
          .json({
            msg: `walletId not found`,
            success: false
          });
      }

      const result = await walletService.generate_Bank_Account({
        userId:user.id, 
        walletId
      })

      if(result.success){

        return res
        .status(200)
        .json({
          msg: result.msg,
          success: true,
          bankDetails: result?.bankDetails
        });

      }else{
        res.status(400)
        .json({
          msg: result.msg,
          success: false
        });
      }
      

    } catch (error) {
      console.log(error)
      res.status(500)
        .json({
          msg: 'Internal Server Error',
          success: false,
        });
    }
  }


  /**
   * Where a wallet-creation request got to.
   *
   * Creation is a job now, so the response to the tap is a job id and not a
   * wallet. This is what the app polls or refreshes onto when the push
   * arrives, and it reports PARTIAL honestly — some wallets created, some
   * not, with the failures named, because "some failed" leaves a user unable
   * to tell whether the one they wanted is among them.
   */
  async provisioningStatus(req: Request & Record<string, any>, res: Response) {
    const { user } = req;
    try {
      const job = await prisma.walletProvisionJob.findFirst({
        where: { userId: user.id },
        orderBy: { createdAt: 'desc' },
      });

      if (!job) {
        // No job ever, which is not an error: a user who has never tapped
        // create is in a perfectly normal state.
        return res.status(200).json({ success: true, data: null });
      }

      /**
       * The per-NETWORK view, built here rather than stored.
       *
       * The job records counts and failures; the screen that reads it draws
       * a card with a chip per network. Deriving the networks at read time
       * keeps the job table as it is and keeps one source of truth: a chain
       * is done when a WALLET EXISTS for it, not when a counter said so.
       *
       * Every failure here is swallowed. This is a progress endpoint polled
       * every 2.5 seconds — if the extra detail cannot be worked out, the
       * counts still answer the question the screen was built on, and a
       * provisioning run should not look broken because its decoration
       * failed.
       */
      let networks: Array<{ chain: string; iso: string; state: 'done' | 'failed' | 'pending'; reason?: string }> = [];
      let address: string | null = null;
      let requestedIso: string | null = null;
      let currencies: Array<{ iso: string; imgUrl: string | null }> = [];

      try {
        const requested = await prisma.currency.findUnique({
          where: { id: job.requestedCurrencyId },
          select: { ISO: true, chain: true },
        });
        requestedIso = requested?.ISO ?? null;

        if (requested?.chain) {
          const { smartWalletsEnabled } = await import('../smartwallet');
          const { currenciesToCreateFor, isServed } = await import('../smartwallet/compat/currencies');

          const chains = smartWalletsEnabled() && isServed(requested.chain as never)
            ? [...new Set(currenciesToCreateFor(requested.chain as never)
                .map((g: any) => g.chain as string))]
            : [requested.chain];

          type PlannedRow = { id: string; ISO: string; chain: string | null; imgUrl: string | null };
          const planned = await prisma.currency.findMany({
            where: { chain: { in: chains } },
            select: { id: true, ISO: true, chain: true, imgUrl: true },
          }) as PlannedRow[];

          type HeldRow = { currencyId: string | null; depositAddress: string | null };
          const held = await prisma.wallet.findMany({
            where: { userId: user.id, currencyId: { in: planned.map((c: PlannedRow) => c.id) } },
            select: { currencyId: true, depositAddress: true },
          }) as HeldRow[];
          const heldIds = new Set(held.map((w: HeldRow) => w.currencyId));
          address = held.find((w: HeldRow) => w.depositAddress)?.depositAddress ?? null;

          const failedBy = new Map<string, string>();
          for (const f of (job.failures as any[] | null) ?? []) {
            if (f?.currencyId) failedBy.set(f.currencyId, f.reason ?? 'unknown');
          }

          /**
           * One entry per CHAIN, not per currency row.
           *
           * A plan of USDC and USDT across five chains is ten rows but five
           * networks, and the first build of this screen reported "10
           * networks" over a card listing BASE twice. The count has to mean
           * what the word says.
           *
           * A chain is done when every currency on it is done; failed if any
           * failed; pending otherwise. Partial is not a state the screen
           * offers, and calling a half-built chain done would be the
           * flattering lie — failed sends them to retry, which is right.
           */
          const byChain = new Map<string, PlannedRow[]>();
          for (const c of planned as PlannedRow[]) {
            const key = (c.chain as string) ?? '';
            const at = byChain.get(key);
            if (at) at.push(c); else byChain.set(key, [c]);
          }

          networks = [...byChain.entries()].map(([chain, rows]) => {
            const failedRow = rows.find((r) => failedBy.has(r.id));
            const state: 'done' | 'failed' | 'pending' = failedRow
              ? 'failed'
              : rows.every((r) => heldIds.has(r.id)) ? 'done' : 'pending';
            return {
              chain,
              iso: rows.map((r) => r.ISO).join(', '),
              state,
              ...(failedRow ? { reason: failedBy.get(failedRow.id) } : {}),
            };
          });

          /**
           * The distinct currencies this run covers — all on one address.
           *
           * Carries `imgUrl` so the screen can draw the real token logo, the
           * same mark the wallets deck uses, rather than a letter in a
           * circle. The deck reads it from `currency.imgUrl`; this is the
           * same column, so the two cannot drift.
           */
          const seen = new Map<string, string | null>();
          for (const c of planned as PlannedRow[]) {
            if (!seen.has(c.ISO)) seen.set(c.ISO, c.imgUrl ?? null);
          }
          currencies = [...seen.entries()].map(([iso, imgUrl]) => ({ iso, imgUrl }));
        }
      } catch (err: any) {
        logger.warn('provisioningStatus could not build the network view', {
          userId: user?.id, jobId: job.id, error: err?.message,
        });
      }

      return res.status(200).json({
        success: true,
        data: {
          jobId: job.id,
          status: job.status,
          planned: job.planned,
          done: job.created + job.skipped,
          /** What the card is titled, and the address it carries. */
          iso: requestedIso,
          address,
          /** One entry per network, which is how the screen is laid out. */
          networks,
          currencies,
          created: job.created,
          skipped: job.skipped,
          failed: job.failed,
          failures: job.failures,
          /** True only for a user's first wallet — the ~31 second part. */
          provisioned: job.provisioned,
          startedAt: job.startedAt,
          finishedAt: job.finishedAt,
        },
      });
    } catch (error: any) {
      logger.error('provisioningStatus failed', { userId: user?.id, error: error?.message });
      return res.status(500).json({ success: false, msg: 'Could not read provisioning status' });
    }
  }

  async createWallet(req: Request & Record<string, any>, res: Response) {
    const { user } = req;
    const currencyId = req.params.currencyId

    try {

      const currency = await prisma.currency.findUnique({
        where:{id:currencyId}
      })

      if(!currency){
        return res.status(400)
          .json({
            msg: `currency not found`,
            success: false,
          });
      }
  
      // const walletExists = await prisma.wallet.findFirst({
      //   where: { 
      //     userId: user.id,
      //     currencyId
      //   }
      // })
  
      // if(walletExists){
      //   return res.status(400)
      //     .json({
      //       msg: `${currency?.name} wallet already exists`,
      //       success: false,
      //     });
      // }

      const result = await walletService.createWallet({
        userId:user.id, 
        currencyId: currency.id as string
      })

      return res
        .status(200)
        .json({
          msg: 'Wallet created Successfully',
          success: true,
          wallet:result
        });

    } catch (error) {
      console.log(error)
      res.status(500)
        .json({
          msg: 'Internal Server Error',
          success: false,
        });
    }
  }

  async init_BankDeposit(req: Request & Record<string, any>, res: Response) {
    const { user } = req;
    const {currencyId, amount} = req.body

    if(!currencyId || !amount){
      return res.status(400)
        .json({
          msg: 'required details missing',
          success: false,
        });
    }

    const currency = await prisma.currency.findUnique({
      where:{id: currencyId}
    })

    if(!currency){
      return res.status(400)
        .json({
          msg: `currency not found`,
          success: false,
        });
    }

    try {

      const userData = await prisma.user.findUnique({
        where: { id: user.id }
      })

      const wallet = await prisma.wallet.findFirst({
        where:{
          userId:userData?.id,
          currencyId
        }
      })
  
      const payment = await walletService.depositFiat({
        currency: currency.ISO,
        amount,
        email: userData?.email!,
        userId: userData?.id!, 
        walletId: wallet?.id!
      })
  
      return res
        .status(200)
        .json({
          msg: 'Deposit initiated Successfully',
          success: true,
          payment
        });

    } catch (error) {
      console.log(error)
      res.status(500)
        .json({
          msg: 'Internal Server Error',
          success: false,
        });
    }
  }

  async authorize_fiat_Withdrawal(req: Request & Record<string, any>, res: Response) {
    const { user } = req;
    const {currencyId, amount} = req.body

    console.log(req.body)

    if(!currencyId || !amount){
      return res.status(400)
        .json({
          msg: 'required details missing',
          success: false,
        });
    }

    const currency = await prisma.currency.findUnique({
      where:{id:currencyId}
    })

    if(!currency){
      return res.status(400)
        .json({
          msg: `currency not found`,
          success: false,
        });
    }

    try {

      const userData = await prisma.user.findUnique({
        where: { id: user.id }
      })

      const walletExists = await prisma.wallet.findFirst({
        where: { 
          userId: user.id,
          currencyId
        }
      })
  
      if(!walletExists){
        return res.status(400)
          .json({
            msg: 'User wallet does not exist',
            success: false,
          });
      }

      if(amount > walletExists.availableBalance){
        return res.status(400)
          .json({
            msg: 'Available balance not sufficient',
            success: false,
          });
      }
  
      const payUrl = await walletService.authorize_Withdrawal(currency.ISO, amount, userData?.email!, userData?.phoneNumber!)

      if(payUrl){

        return res
        .status(200)
        .json({
          msg: 'Authorised Successfully',
          success: true,
          url: payUrl
        });

      }else{
        return res
        .status(400)
        .json({
          msg: 'Operation Failed',
          success: false,
        });
      }
  
      

    } catch (error) {
      console.log(error)
      res.status(500)
        .json({
          msg: 'Internal Server Error',
          success: false,
        });
    }
  }

  async init_VyreTransfer(req: Request & Record<string, any>, res: Response) {
    const { user } = req;
    const {
      amount,
      currencyId,
      recipient_id,
      idempotencyKey
    } = req.body;

    // Validate idempotency key
    if (!idempotencyKey) {
      return res.status(400).json({
        msg: 'idempotencyKey is required',
        success: false
      });
    }

    try {

      // ✅ Check if this request was already processed
      const existingTransfer = await prisma.transferRequest.findUnique({
        where: { idempotencyKey }
      });

      if (existingTransfer) {
        // Return the original result (not an error!)
        return res.status(200).json({
          msg: 'Transfer already processed',
          success: true,
          transferId: existingTransfer.id,
          status: existingTransfer.status,
          duplicate: true
        });
      }



      const currency = await prisma.currency.findUnique({
        where:{id:currencyId}
      })

      if(!currency){
        return res.status(400)
          .json({
            msg: `currency not found`,
            success: false,
          });
      }

      const walletExists = await prisma.wallet.findFirst({
        where: { 
          userId: user.id,
          currencyId
        }
      })
  
      if(!walletExists){
        return res.status(400)
          .json({
            msg: 'User wallet does not exist',
            success: false,
          });
      }

      // ✅ Convert amount to Decimal immediately
      const amountDecimal = new Decimal(amount);
      // ✅ Check balance with Decimal comparison
      const availableBalance = new Decimal(walletExists.availableBalance);

      if(availableBalance.lessThan(amountDecimal)){
        return res.status(400)
          .json({
            msg: 'Available balance not sufficient',
            success: false,
          });
      }

        // const result = await walletService.offchain_Transfer
        // ({
        //   userId: user.id,
        //   receipientId: recipient_id,
        //   currencyId: currencyId,
        //   amount
        // })

        const transfer = await prisma.transferRequest.create({
          data: {
            idempotencyKey,
            userId: user.id,
            currencyId,
            amount: amount.toString(),
            type:'USER',
            status: 'PENDING',
            vyre:{
              amount,
              currencyId,
              recipient_id,
              idempotencyKey,
              currencyISO: currency.ISO
            }
          }
        });

 
        await walletService.queue({
          transferId: transfer.id,
          type: 'OFFCHAIN'
        })

        // await notificationService.queue({
        //   userId: user.id,
        //   title: 'Vyre transfer Initiated',
        //   type: 'GENERAL',
        //   content: `Your vyre transfer of <strong>${amount} ${currency.ISO}</strong> is being processed. You will receive a notification once the transfer is complete.`
        // });

        return res
        .status(202)
        .json({
          msg: 'Vyre transfer initiated',
          success: true,
          transferId: transfer.id,
          status: 'PENDING'
        });

    } catch (error: any) {
      if (error.code === 'P2002' && error.meta?.target?.includes('idempotencyKey')) {
        const existingTransfer = await prisma.transferRequest.findUnique({
          where: { idempotencyKey }
        });
        
        return res.status(200).json({
          msg: 'Vyre transfer already processed',
          success: true,
          transferId: existingTransfer?.id,
          status: existingTransfer?.status,
          duplicate: true
        });
      }

      console.log(error)
      res.status(500)
        .json({
          msg: 'Internal Server Error',
          success: false,
        });
    }
  }

  async init_BlockchainTransfer(req: Request & Record<string, any>, res: Response) {
    const { user } = req;
    const {
      amount,
      currencyId,
      address, 
      destinationTag,
      idempotencyKey
    } = req.body;

    // Validate idempotency key
    if (!idempotencyKey) {
      return res.status(400).json({
        msg: 'idempotencyKey is required',
        success: false
      });
    }


    try {

       // ✅ Check if this request was already processed
      const existingTransfer = await prisma.transferRequest.findUnique({
        where: { idempotencyKey }
      });

      if (existingTransfer) {
        // Return the original result (not an error!)
        return res.status(200).json({
          msg: 'Transfer already processed',
          success: true,
          transferId: existingTransfer.id,
          status: existingTransfer.status,
          duplicate: true
        });
      }

      const currency = await prisma.currency.findUnique({
        where:{id: currencyId}
      })

      if(!currency){
        return res.status(400)
          .json({
            msg: `currency not valid`,
            success: false,
          });
      }


      const walletExists = await prisma.wallet.findFirst({
        where: { 
          userId: user.id,
          currencyId
        }
      })
  
      if(!walletExists){
        return res.status(400)
          .json({
            msg: 'User wallet does not exist',
            success: false,
          });
      }

      // ✅ Convert amount to Decimal immediately
      const amountDecimal = new Decimal(amount);
      // ✅ Check balance with Decimal comparison
      const availableBalance = new Decimal(walletExists.availableBalance);

      if(availableBalance.lessThan(amountDecimal)){
        return res.status(400)
          .json({
            msg: 'Available balance not sufficient',
            success: false,
          });
      }

        if(currency.ISO === 'XRP' && !destinationTag){
          return res.status(400)
          .json({
            msg: 'destination_Tag required for ripple widthdrawal',
            success: false,
          });
        }

        const transfer = await prisma.transferRequest.create({
          data: {
            idempotencyKey,
            userId: user.id,
            currencyId,
            amount: amount.toString(),
            type:'CRYPTO',
            status: 'PENDING',
            crypto:{
              amount,
              currencyId,
              address, 
              destinationTag,
              idempotencyKey,
              currencyISO: currency.ISO,
              chain: currency.chain as string
            }
          }
        });

 
        await walletService.queue({
          transferId: transfer.id,
          type: 'BLOCKCHAIN'
        })

        await notificationService.queue({
          userId: user.id,
          title: 'Blockchain transfer initiated',
          type: 'GENERAL',
          content: `Your blockchain transfer of <strong>${amount} ${currency.ISO}</strong> is being processed. You will receive a notification once the transfer is complete.`
        });


        return res
        .status(202)
        .json({
          msg: 'Blockchain transfer initiated',
          success: true,
          transferId: transfer.id,
          status: 'PENDING'
        });


    } catch (error:any) {

      if (error.code === 'P2002' && error.meta?.target?.includes('idempotencyKey')) {
        const existingTransfer = await prisma.transferRequest.findUnique({
          where: { idempotencyKey }
        });
        
        return res.status(200).json({
          msg: 'Blockchain transfer already processed',
          success: true,
          transferId: existingTransfer?.id,
          status: existingTransfer?.status,
          duplicate: true
        });
      }

      console.log(error)
      res.status(500)
        .json({
          msg: 'Internal Server Error',
          success: false,
        });
    }
  }

  async init_BankTransfer(req: Request & Record<string, any>, res: Response) {
    const { user } = req;
    const {
      account_number,
      bank_code,
      bank_name,
      account_name,
      amount, 
      currencyId,
      idempotencyKey
    } = req.body;

    // Validate idempotency key
    if (!idempotencyKey) {
      return res.status(400).json({
        msg: 'idempotencyKey is required',
        success: false
      });
    }

    try {

      // ✅ Check if this request was already processed
      const existingTransfer = await prisma.transferRequest.findUnique({
        where: { idempotencyKey }
      });

      if (existingTransfer) {
        // Return the original result (not an error!)
        return res.status(200).json({
          msg: 'Transfer already processed',
          success: true,
          transferId: existingTransfer.id,
          status: existingTransfer.status,
          duplicate: true
        });
      }

      const currency = await prisma.currency.findUnique({
        where:{id:currencyId}
      })

      if(!currency){
        return res.status(400)
          .json({
            msg: `currency not found`,
            success: false,
          });
      }

      const walletExists = await prisma.wallet.findFirst({
        where: { 
          userId: user.id,
          currencyId
        }
      })
  
      if(!walletExists){
        return res.status(400)
          .json({
            msg: 'User wallet does not exist',
            success: false,
          });
      }

      // ✅ Convert amount to Decimal immediately
      const amountDecimal = new Decimal(amount);
      // ✅ Check balance with Decimal comparison
      const availableBalance = new Decimal(walletExists.availableBalance);

      if(availableBalance.lessThan(amountDecimal)){
        return res.status(400)
          .json({
            msg: 'Available balance not sufficient',
            success: false,
          });
      }


      // Create transfer request
      const transfer = await prisma.transferRequest.create({
          data: {
            idempotencyKey,
            userId: user.id,
            currencyId,
            amount: amount.toString(),
            type:'BANK',
            status: 'PENDING',
            bank:{
              amount,
              currencyId,
              email: user.email,
              phone: user.phoneNumber!,
              account_number,
              bank_code,
              bank_name,
              account_name,
              idempotencyKey,
              currencyISO: currency.ISO
            }
          }
      });

        await walletService.queue({
          transferId: transfer.id,
          type: 'BANK'
        })

        await notificationService.queue({
          userId: user.id,
          title: 'Bank transfer initiated',
          type: 'GENERAL',
          content: `Your bank transfer of <strong>${amount} ${currency.ISO}</strong> is being processed. You will receive a notification once the transfer is complete.`
        });

        return res
        .status(202)
        .json({
          msg: 'Bank transfer initiated',
          success: true,
          transferId: transfer.id,
          status: 'PENDING'
        });


    } catch (error:any) {

      if (error.code === 'P2002' && error.meta?.target?.includes('idempotencyKey')) {
        const existingTransfer = await prisma.transferRequest.findUnique({
          where: { idempotencyKey }
        });
        
        return res.status(200).json({
          msg: 'Bank transfer already processed',
          success: true,
          transferId: existingTransfer?.id,
          status: existingTransfer?.status,
          duplicate: true
        });
      }

      console.log(error)
      res.status(500)
        .json({
          msg: 'Internal Server Error',
          success: false,
        });
    }
  }



  async fetchBeneficiaries_Handler(req: Request & Record<string, any>, res: Response) {
    const { user } = req;

    try {
      const ISO = (req.query.ISO as string) || 'NGN';
      const chain = req.query.chain as string | undefined;
      const type = req.query.type as beneficiaryType

      const result = await fetchBeneficiaries({
        userId: user.id,
        ISO: ISO,
        type,
        ...(chain && { chain })
      });

      console.log('beneficiaries', result)

      return res.status(200).json({
        msg: 'beneficiaries fetched Successfully',
        success: true,
        beneficiaries: result.beneficiaries,
        count: result.count
      });
    } catch (error) {
      console.log(error);
      return res.status(500).send({ msg: 'Internal Server Error', success: false, error });
    }
  }


  async fetchPortfolio(req: Request & Record<string, any>, res: Response) {
    const { user } = req;

    try {

      const userPortfolio = await walletService.aggregateAllWallets(user.id,'NGN');
      console.log('user portfolio', userPortfolio)

    
      return res
        .status(200)
        .json({
          msg: 'wallets fetched Successfully',
          success: true,
          data: userPortfolio
        });
    } catch (error) {
      console.log(error);
      return res.status(500).send({ msg: 'Internal Server Error', success: false, error });
    }
  }

  async fetchWallets(req: Request & Record<string, any>, res: Response) {
    const { user } = req;
    const { type } = req.query;

    let wallets;

    try {

      if(type){
        wallets = await prisma.wallet.findMany({
          where: {
            userId: user.id,
            currency: {  // Use the relation field name (currency) not the model name (Currency)
              type: type as currencyType  // This assumes 'type' is a variable containing the currency type you're filtering by
            }
          },
          include: {
            currency: true  // Optionally include the full currency data in the response
          }
        });
      }else{

        wallets = await prisma.wallet.findMany({
          where: {
            userId: user.id
          },
          include: {
            currency: true  // Optionally include the full currency data in the response
          }
        });
      }
      

      console.log('Fetched wallets: ', wallets);

      return res
        .status(200)
        .json({
          msg: 'wallets fetched Successfully',
          success: true,
          wallets
        });
    } catch (error) {
      console.log(error);
      return res.status(500).send({ msg: 'Internal Server Error', success: false, error });
    }
  }

  async fetchWallet(req: Request & Record<string, any>, res: Response) {
    const { user } = req;
    const walletId = req.params.id;

    try {

      // const wallet = await 
      const wallet = await walletService.getAccount(walletId);

      // const beneficiaries = await fetchBeneficiaries({
      //   userId: user.id,
      //   ISO: wallet.currency?.ISO,
      //   type: wallet.currency?.type,
      //   ...(wallet.currency?.chain && { chain: wallet.currency?.chain })
      // });

      console.log('main wallet data', wallet)
      //  const wallet = await prisma.wallet.findUnique({
      //     where: {
      //       id: walletId
      //     }
      //   });

      // const wallet = await prisma.wallet.update({
      //   where: {
      //     id: walletId
      //   },
      //   data:{
      //     frozen: result.frozen,
      //     accountBalance:result.balance.accountBalance,
      //     availableBalance:result.balance.availableBalance
      //   }
      // });
      

      console.log('Fetched wallets: ', wallet);

      let Balance_rate: any | undefined;
      let Available_Balance_rate: any | undefined;

      if(wallet?.currency?.type === 'CRYPTO' ){
        const response = await walletService.getRate(wallet?.currency?.ISO, 'NGN')
      
        Balance_rate = `${wallet.accountingCurrency} ${(Number(wallet?.accountBalance) * response.value).toFixed(2)}`;
        Available_Balance_rate = `${wallet.accountingCurrency} ${(Number(wallet?.availableBalance) * response.value).toFixed(2)}`;
      }

      


      return res
        .status(200)
        .json({
          msg: 'wallet fetched Successfully',
          success: true,
          wallet,
          rate:{
            balance: Balance_rate,
            available: Available_Balance_rate
          }
          
        });
    } catch (error) {
      console.log(error);
      return res.status(500).send({ msg: 'Internal Server Error', success: false, error });
    }
  }

  async fetchWalletByName(req: Request & Record<string, any>, res: Response) {
    const { user } = req;
    const name = req.params.name;

    try {

      let wallet:any;

      const currency = await prisma.currency.findFirst({
        where:{
          ISO: name
        }
      })

      if(!currency){
        return res.status(400)
          .json({
            msg: 'currency not found',
            success: false,
        });
      }

      wallet = await prisma.wallet.findFirst({
        where: {
          userId: user.id,
          currencyId: currency.id
        }
      });

      if(!wallet){
        return res.status(400)
          .json({
            msg: 'wallet not found',
            success: false,
        });
      }

      wallet = await walletService.getAccount(wallet.id)
      console.log('main wallet data', wallet)
      

      console.log('Fetched wallets: ', wallet);

      let Balance_rate: any | undefined;
      let Available_Balance_rate: any | undefined;

      if(wallet?.type === 'CRYPTO' ){
        const response = await walletService.getRate(wallet?.currency, 'NGN')
      
        Balance_rate = `${wallet.accountingCurrency} ${(Number(wallet?.accountBalance) * response.value).toFixed(2)}`;
        Available_Balance_rate = `${wallet.accountingCurrency} ${(Number(wallet?.availableBalance) * response.value).toFixed(2)}`;
      }

      return res
        .status(200)
        .json({
          msg: 'wallet fetched Successfully',
          success: true,
          wallet,
          rate:{
            balance: Balance_rate,
            available: Available_Balance_rate
          }
          
        });
    } catch (error) {
      console.log(error);
      return res.status(500).send({ msg: 'Internal Server Error', success: false, error });
    }
  }

  // ── Transaction history ─────────────────────────────────────────────
  //
  // CHANGED — reads VirtualTransaction instead of the legacy Transaction
  // table. Nothing in virtualAccount.service.ts writes to the legacy table,
  // so a status there could never change after the row was created: a payout
  // stayed "pending" forever even after Nuvion's webhook settled it.
  // VirtualTransaction is created AND updated in place by every flow, which
  // is what makes the status users see the live one.
  //
  // Ownership is now verified. The previous version took walletId straight
  // off the query string and never checked it against the caller, so any
  // authenticated user could read anyone else's history by passing their id.
  //
  // The `console.log` of the full result is gone too — it printed every
  // user's financial history, account numbers and wallet addresses included,
  // into the logs on every page load.
  async fetchTransactions(req: Request & Record<string, any>, res: Response) {
    const { user } = req;
    const { walletId, page, limit, status, type } = req.query;

    try {
      const query = {
        page: Number(page) || 1,
        limit: Number(limit) || 20,
        status: (status as string) || undefined,
        type: (type as string) || undefined,
      };

      if (walletId) {
        const result = await transactionService.getWalletLedger(
          user.id,
          walletId as string,
          query,
        );

        // Null covers both "no such wallet" and "not yours", deliberately —
        // a different message for each would confirm the id exists.
        if (!result) {
          return res.status(404).json({ success: false, msg: 'Wallet not found' });
        }

        return res
          .status(200)
          .json({
            msg: 'transactions fetched Successfully',
            success: true,
            transactions: result.transactions,
            pagination: result.pagination,
          });
      }

      const result = await transactionService.getUserLedger(user.id, query);

      return res
        .status(200)
        .json({
          msg: 'transactions fetched Successfully',
          success: true,
          transactions: result.transactions,
          pagination: result.pagination,
        });
    } catch (error) {
      console.log(error);
      return res.status(500).send({ msg: 'Internal Server Error', success: false, error });
    }
  }

  // ── What a transfer will cost, before anything is committed ─────────
  //
  // Pure arithmetic: no Nuvion call, no DB read. Safe to hit on every
  // keystroke behind the client's debounce.
  //
  // Mounted on /wallet rather than /payouts on purpose — /payouts is the
  // prefix where supported-currencies already 404s, so putting the fee
  // preview there would have inherited a known-broken mount. Move it once
  // that router is fixed; the client reads one URL in useFeePreview.ts.
  async feePreview(req: Request & Record<string, any>, res: Response) {
    const { amount, currency, scheme, paymentMethod } = req.query;

    if (!currency || !amount) {
      return res.status(400).json({ success: false, msg: 'currency and amount are required' });
    }

    try {
      const preview = previewGlobalPayoutFee({
        amount: String(amount),
        currency: String(currency).toUpperCase(),
        scheme: (scheme as string) || null,
        paymentMethod: (paymentMethod as string) || 'bank-transfer',
      });

      return res.status(200).json({ success: true, preview });
    } catch (error) {
      console.log(error);
      return res.status(500).json({ success: false, msg: 'Internal Server Error' });
    }
  }

  // One transaction in full, for a deep link or a shared receipt.
  // Route: router.get('/transactions/:id', auth, walletController.fetchTransaction)
  async fetchTransaction(req: Request & Record<string, any>, res: Response) {
    const { user } = req;
    const { id } = req.params;

    try {
      const transaction = await transactionService.getLedgerEntry(user.id, id);

      if (!transaction) {
        return res.status(404).json({ success: false, msg: 'Transaction not found' });
      }

      return res
        .status(200)
        .json({
          msg: 'transaction fetched Successfully',
          success: true,
          transaction,
        });
    } catch (error) {
      console.log(error);
      return res.status(500).send({ msg: 'Internal Server Error', success: false, error });
    }
  }
 
}

export default new WalletController();