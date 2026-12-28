import { PrismaClient } from '@prisma/client';
import { Paystack } from 'paystack-sdk';
import { Request, Response } from 'express';
import { KJUR } from 'jsrsasign';
import prisma from '../config/prisma.client';
import config from '../config/env.config';
import walletService from '../services/wallet.service';
import * as crypto from 'crypto';
import { createHmac, timingSafeEqual } from 'node:crypto';
import { generateRefCode, generateSignature, isValidSignature } from '../utils';
import fernService from '../services/fern.service';
import { verifyWebhook } from '@clerk/express/webhooks'
import clerkService from '../services/clerk.service';
import logger from '../config/logger';
import chaingatewayService from '../services/chaingateway.service';
import moralisService from '../services/moralis.service';
import { Web3 } from 'web3';
import liquidityRampService from '../services/liquidityRamp.service';
import eventService from '../services/event.service';
import { generalQueue } from '../workers/general.worker';



class EventController {

  async clerk_WebHook(req: Request | any, res: Response) {
      try {
          const evt = await verifyWebhook(req, { signingSecret: config.clerk.SIGNING_SECRET as string });

          const { id } = evt.data;
          const eventType = evt.type;

          console.log(`Received webhook with ID ${id} and event type of ${eventType}`);

          // ✅ RESPOND IMMEDIATELY to Clerk
          res.status(200).json({
              msg: 'Webhook received',
              success: true,
              eventId: id,
              eventType: eventType
          });

          // ✅ Process webhook asynchronously (don't await)
          clerkService.processEvent(evt).catch(error => {
              logger.error('Webhook processing failed', {
                  eventId: id,
                  eventType,
                  error: error.message,
                  stack: error.stack
              });
          });

      } catch (error) {
          console.error('Error verifying webhook:', error);
          return res.status(400).json({ 
              error: 'Webhook verification failed', 
              message: (error as Error).message 
          });
      }
  }

  async fern_WebHook(req: Request | any, res: Response) {

    const signature = req.header("x-api-signature");
    const timestamp = req.header("x-api-timestamp");
    const rawBody = req.body.toString();//

    const body = JSON.parse(rawBody); // Explicit parsing

    console.log('Webhook received:', {
      type: body.type,
      transactionId: body.resource?.transactionId,
      signature,
      timestamp
    });

    if (!signature || !timestamp || !isValidSignature(rawBody, timestamp, signature, config.fern.Secret)) {
      console.error("Invalid webhook signature – request possibly forged!");
      return res.sendStatus(400); // reject if signature doesn't match
    }

    try {
      // const { body } = req;
      

      // Customer Events

      // if(body.type === 'customer.created'){
      //   // const customer = body.resource

      //   // const updated = await fernService.customer_Created({
      //   //   customerId: customer.customerId, 
      //   //   status: customer.customerStatus, 
      //   //   kycLink: customer.kycLink, 
      //   //   email: customer.email

      //   // })

      //   // if(updated){
      //     return res.status(200).json({
      //       msg: 'Event Successful',
      //       success: true,
      //     });
      //   // }

      // }

      // if(body.type === 'customer.updated'){
      //   const customer = body.resource

      //   const updated = await fernService.customer_updated(
      //     customer.customerStatus,
      //     customer.email
      //   )

      //   if(updated){
      //     return res.status(200).json({
      //       msg: 'Event Successful',
      //       success: true,
      //     });
      //   }

       
      // }


      // if(body.type === 'payment_account.created'){

      // }

      // if(body.type === 'payment_account.deleted'){

      // }

      // if(body.type === 'transaction.created'){

      // }

      // if(body.type === 'transaction.updated'){
      //   const transaction = body.resource

      //   const updated = await fernService.transaction_updated(
      //     transaction.transactionStatus,
      //     transaction.transactionId
      //   )

      //   if(updated){
      //     return res.status(200).json({
      //       msg: 'Event Successful',
      //       success: true
      //     });
      //   }

      // }

      // if(body.type === 'transaction.updated'){

      // }


      // FOR FIAT WITHDRAWAL 

      // if(body.type === 'payout'){

      //   if(body.event_type === 'payout.created'){

      //     const user = await prisma.user.findFirst({
      //       where:{email:body.client.email}
      //     })
  
      //     const wallet = await prisma.wallet.findFirst({
      //       where:{
      //         currency: body.payment.currency,
      //         userId: user?.id
      //       }
      //     })
      //     // record transaction
      //     const transaction = await prisma.transaction.create({
      //       data:{
      //         userId: user?.id,
      //         currency: wallet?.currency!,
      //         amount: body?.payment.amount/100,
      //         reference: body.id,
      //         status: 'PENDING',
      //         walletId: wallet?.id,
      //         type:'FIAT_WITHDRAWAL',
      //         description:`${wallet?.currency} withdrawal transfer`
      //       }
      //     })


      //   }else if(body.event_type === 'payout.success'){

      //     const transaction = await prisma.transaction.findFirst({
      //       where:{reference: body.id}
      //     })
      //     // debit user wallet
      //     await walletService.debit_Wallet(transaction?.amount as any, transaction?.walletId!)

      //     await prisma.transaction.update({
      //       where:{id:transaction?.id},
      //       data:{status: 'SUCCESSFUL',}
      //     })

      //   }else{

      //     const transaction = await prisma.transaction.findFirst({
      //       where:{reference: body.id}
      //     })
          
      //     await prisma.transaction.update({
      //       where:{id:transaction?.id},
      //       data:{status: 'FAILED',}
      //     })

      //   }

      // }

      switch (body.type) {
        // case 'customer.created':
        //     // const customer = body.resource

        //     // const updated = await fernService.customer_Created({
        //     //   customerId: customer.customerId, 
        //     //   status: customer.customerStatus, 
        //     //   kycLink: customer.kycLink, 
        //     //   email: customer.email

        //     // })

        //     // if(updated){
        //       return res.status(200).json({
        //         msg: 'Event Successful',
        //         success: true,
        //       });

        //  break;

        case 'customer.updated':
          const customer = body.resource

          console.log('case customer updated,', customer)

          const updated = await fernService.customer_updated(
            customer.customerStatus,
            customer.email
          )
  
          if(updated){
            return res.status(200).json({
              msg: 'Event Successful',
              success: true,
            });
          }
  
          break;
          
        case 'transaction.updated':
          const transaction = body.resource

          console.log('case transaction update start', transaction)

          const transactionUpdated = await fernService.transaction_updated(
            transaction.transactionStatus,
            transaction.transactionId
          )

          if(!transactionUpdated){
            return res.status(400).json({
              msg: 'operation failed',
              success: true
            });
          }
          break;
        default:
          console.log(`Unhandled event type ${body.type}.`);
      }

      return res.status(200).json({
        msg: 'Event verified',
        success: true,
      });
  
    } catch (error) {
      console.error('Error verifying webhook:', error);
      return res.status(500).json({ 
        error: 'Internal Server Error', 
        message: (error as Error).message 
      });
    }
  }

  async qorepay_WebHook(req: Request | any, res: Response) {

    function verifyWebhook(rawBody:any, signature:any, secret:any) {
      const expected = crypto
        .createHmac('sha256', secret)
        .update(rawBody)
        .digest('hex');

      return crypto.timingSafeEqual(
        Buffer.from(signature),
        Buffer.from(expected)
      );
    }

    try {
      const { body } = req;

      console.log('qorepay request body',body)

      const signature = req.headers['x-qorepay-signature'];

      const rawBody = JSON.stringify(req.body)
      console.log('rawBody', rawBody)

      // if (!verifyWebhook(req.body, signature, process.env.WEBHOOK_SECRET)) {
      //   return res.status(401).json({ error: 'Invalid signature' });
      // }

      console.log("isValid", !verifyWebhook(req.body, signature, config.QOREPAY_WEBHOOK_SECRET))
      console.log('qorepay event type', body.event)

      const { event, data } = JSON.parse(req.body);

      // if (!isValid) {
      //   return res.status(401).json({ error: 'Invalid signature' });
      // }
      

      // FOR FIAT DEPOSITS 

      // if(body.type === 'purchase'){

      //   if(body.event_type === 'purchase.paid'){

      //     const result = await eventService.handleFiatEvent({reference: body.id })
      //   } 
        
      //   if(body.event_type === 'purchase.payment_failure'){

      //     const transaction = await prisma.transaction.findFirst({
      //       where:{reference: body.id}
      //     })
    
      //     console.log('transaction here', transaction)

      //     if(transaction){
      //       await prisma.transaction.update({
      //         where:{id:transaction?.id!},
      //         data:{status:'FAILED'}
      //       })
      //     }

          

      //   }

      // }


      // FOR FIAT WITHDRAWAL 

      // if(body.type === 'payout'){

      //   if(body.event_type === 'payout.created'){

      //     const user = await prisma.user.findFirst({
      //       where:{email:body.client.email}
      //     })

      //     const wallet = await prisma.wallet.findFirst({
      //       where: {
      //         userId: user?.id,
      //         currency: {  // Use the relation field name (currency) not the model name (Currency)
      //           ISO: body.payment.currency  // This assumes 'type' is a variable containing the currency type you're filtering by
      //         }
      //       },
      //       include: {
      //         currency:{
      //           select:{
      //             id:true,
      //             ISO:true
      //           }
      //         }  // Optionally include the full currency data in the response
      //       }
      //     });
      //     // record transaction
      //     const transaction = await prisma.transaction.create({
      //       data:{
      //         userId: user?.id,
      //         currency: wallet?.currency?.ISO!,
      //         amount: body?.payment.amount/100,
      //         reference: body.id,
      //         status: 'PENDING',
      //         walletId: wallet?.id,
      //         type:'FIAT_WITHDRAWAL',
      //         description:`${wallet?.currency?.ISO} withdrawal transfer`
      //       }
      //     })


      //   }else if(body.event_type === 'payout.success'){

      //     const transaction = await prisma.transaction.findFirst({
      //       where:{reference: body.id}
      //     })
      //     // debit user wallet
      //     await walletService.debit_Wallet(transaction?.amount as any, transaction?.walletId!)

      //     await prisma.transaction.update({
      //       where:{id:transaction?.id},
      //       data:{status: 'SUCCESSFUL',}
      //     })

      //   }else{

      //     const transaction = await prisma.transaction.findFirst({
      //       where:{reference: body.id}
      //     })
          
      //     await prisma.transaction.update({
      //       where:{id:transaction?.id},
      //       data:{status: 'FAILED',}
      //     })

      //   }

      // }

      await eventService.queue({
        type: 'QOREPAY', 
        QorePay_Event: event, 
        data
      })
  
      return res.status(200).json({
        msg: 'Event verified',
        success: true,
      });
  
    } catch (error) {
      console.error('Error verifying webhook:', error);
      return res.status(500).json({ 
        error: 'Internal Server Error', 
        message: (error as Error).message 
      });
    }
  }

  async tatum_WebHook(req: Request | any, res: Response) {

    try {
        const rawBody: Buffer = req.body;
        const xPayloadHash = req.headers['x-payload-hash'] as string;

        if (!Buffer.isBuffer(rawBody) || rawBody.length === 0) {
            logger.warn('Tatum webhook body is not a raw Buffer — check express.raw() is mounted on this route before any global express.json()');
            return res.status(401).json({ error: 'Invalid signature' });
        }

        if (!xPayloadHash) {
            logger.warn('Tatum webhook missing x-payload-hash header', {
                headersReceived: Object.keys(req.headers),
            });
            return res.status(401).json({ error: 'Invalid signature' });
        }

        /**
         * Without the secret, createHmac throws a TypeError — so this fails
         * CLOSED already, which is the important part. But it fails as a
         * 500 with an opaque stack, at the moment a real deposit arrives,
         * and the cause is a missing environment variable nobody will guess
         * from the trace.
         *
         * Checked explicitly so the log says what is wrong. Still a 401:
         * an unverifiable request is an unverified request, whatever the
         * reason verification could not happen.
         */
        if (!config.HMACSECRET) {
            logger.error('Tatum webhook cannot be verified: HMACSECRET is not set', {
                note: 'Every webhook is being rejected until it is. Deposits will not credit.',
            });
            return res.status(401).json({ error: 'Invalid signature' });
        }

        const base64Hash = createHmac('sha512', config.HMACSECRET as string)
            .update(rawBody)
            .digest('base64');

        /**
         * Timing-safe compare.
         *
         * `!==` on strings short-circuits at the first differing byte, so
         * the time it takes leaks how much of a guess was right. Remote
         * timing attacks over the internet are difficult and this endpoint
         * is not a juicy target, but the fix is three lines and the failure
         * mode is forged deposits.
         *
         * Buffers of different length cannot be compared by timingSafeEqual
         * — it throws — so length is checked first. That check is itself
         * not constant-time, which is fine: the length of an HMAC is not a
         * secret.
         */
        const expected = Buffer.from(base64Hash, 'utf8');
        const supplied = Buffer.from(xPayloadHash, 'utf8');
        const signatureOk =
            expected.length === supplied.length && timingSafeEqual(expected, supplied);

        if (!signatureOk) {
            logger.warn('Tatum webhook signature verification failed');
            return res.status(401).json({ error: 'Invalid signature' });
        }

        // ← this was missing. `req.body` is the raw Buffer, not a parsed
        // object — only safe (and only necessary) to parse it into JSON
        // once signature verification has passed above.
        const body = JSON.parse(rawBody.toString('utf8'));

        // The body is logged by the handler with the fields that matter.
        // Printing it whole here duplicated that and put counterparty
        // addresses in the console for every event.

        // Tatum's 'enriched' template (now used for TRON, and possibly
        // other newly-recreated subscriptions) uses a DIFFERENT field
        // shape than the legacy template every other chain has been
        // sending so far: to/from/value/kind instead of
        // address/counterAddress/amount/type. Normalize both here so
        // legacy subscriptions (not yet recreated) and enriched ones
        // (TRON, going forward) both work correctly.

        const address = body.address ?? body.to;
        const amount = body.amount ?? body.value;
        const type = body?.type ?? body?.kind;

        // Solana sends counterAddresses (plural, array). Enriched TRON
        // sends `from`. Legacy sends counterAddress (singular). Cover
        // all three.
        const counterAddress: string | undefined =
            body.counterAddress ??
            body.from ??
            (Array.isArray(body.counterAddresses) ? body.counterAddresses[0] : undefined);

        if (Array.isArray(body.counterAddresses) && body.counterAddresses.length > 1) {
            logger.warn('Tatum webhook has multiple counterAddresses — only using the first', {
                txId: body.txId,
                counterAddresses: body.counterAddresses,
            });
        }


        await eventService.queue({
            type: 'TATUM',
            Tatum_Address:         address,
            Tatum_CounterAddress:  counterAddress,
            Tatum_Chain:           body.chain,
            Tatum_Type:            type,
            Tatum_Amount:          amount,
            Tatum_SubscriptionId:  body.subscriptionId,
            Tatum_EventType:       body.subscriptionType,
            Tatum_TxId:            body.txId,
            Tatum_ContractAddress: body.contractAddress,
            Tatum_Asset:           body.asset ?? body.tokenMetadata?.symbol,
            Tatum_currency:        body.currency
        })

        return res.status(200).json({
            msg: 'Event verified',
            success: true,
        });

    } catch (error) {
        console.error('Error verifying webhook:', error);
        return res.status(500).json({
            error: 'Internal Server Error',
            message: (error as Error).message
        });
    }
  }

  // async moralis_WebHook(req: Request, res: Response) {
  //     try {

  //         console.log('Moralis webhook received', req.body);

  //         const signature = req.headers['x-signature'] as string;

  //         if (!signature) {
  //             logger.warn('Moralis — missing x-signature');
  //             return res.status(401).json({ error: 'Missing signature' });
  //         }

  //         // ── Remove 0x prefix if present ───────────────────────
  //         const cleanSignature = signature?.startsWith('0x')
  //             ? signature.slice(2)
  //             : signature;

  //         const body     = JSON.stringify(req.body);
  //         const expected = createHmac('sha256', process.env.MORALIS_API_KEY!)
  //             .update(body)
  //             .digest('hex');


  //         if (cleanSignature !== expected) {
  //             logger.warn('Moralis — invalid signature', {
  //                 received: cleanSignature,
  //                 expected
  //             });
  //             return res.status(401).json({ error: 'Invalid signature' });
  //         }

  //         // ── Respond immediately ───────────────────────────────
  //         res.status(200).json({ status: 'received' });

  //         setImmediate(async () => {
  //             try {
  //                 const { erc20Transfers, chainId, confirmed } = req.body;

  //                 logger.info('Moralis webhook received', {
  //                     confirmed,
  //                     chainId,
  //                     transferCount: erc20Transfers?.length
  //                 });

  //                 if (!erc20Transfers?.length) return;

  //                 for (const transfer of erc20Transfers) {
  //                     const {
  //                         from,
  //                         to,
  //                         value,
  //                         tokenDecimals,
  //                         tokenSymbol,
  //                         contract:        contractAddress,
  //                         transactionHash: txHash
  //                     } = transfer;

  //                     const wallet = await prisma.wallet.findFirst({
  //                         where: {
  //                             depositAddress: { equals: to, mode: 'insensitive' }
  //                         },
  //                         select: { id: true, subscriptionId: true }
  //                     });

  //                     if (!wallet) {
  //                         logger.info('Moralis — not our wallet, skipping', { to, txHash });
  //                         continue;
  //                     }

  //                     const decimals = parseInt(tokenDecimals || '6');
  //                     const amount   = (parseInt(value, 16) / Math.pow(10, decimals)).toString();

  //                     if (parseFloat(amount) <= 0) continue;

  //                     logger.info('Moralis incoming transfer', {
  //                         from, to, amount,
  //                         symbol:   tokenSymbol,
  //                         contract: contractAddress,
  //                         txHash,
  //                         chainId,
  //                         confirmed
  //                     });

  //                     await eventService.queue({
  //                         type:                  'TATUM',
  //                         Tatum_Address:         to,
  //                         Tatum_CounterAddress:  from,
  //                         Tatum_Chain:           moralisService.tatumChain(chainId),
  //                         Tatum_Type:            undefined,
  //                         Tatum_Amount:          amount,
  //                         Tatum_SubscriptionId:  wallet.subscriptionId ?? '',
  //                         Tatum_EventType:       'INCOMING_FUNGIBLE_TX',
  //                         Tatum_TxId:            txHash,
  //                         Tatum_ContractAddress: contractAddress,
  //                         Tatum_Asset:           undefined,
  //                         Tatum_currency:        tokenSymbol
  //                     });
  //                 }

  //             } catch (processError: any) {
  //                 logger.error('Moralis processing error:', processError.message);
  //             }
  //         });

  //     } catch (error: any) {
  //         logger.error('Moralis webhook error:', error.message);
  //         if (!res.headersSent) {
  //             res.status(500).json({ error: 'Internal Server Error' });
  //         }
  //     }
  // }

  async moralis_WebHook(req: Request, res: Response) {
      try {

         console.log('Moralis webhook received', req.body);

          const signature = req.headers['x-signature'] as string;

          if (!signature) {
              logger.warn('Moralis — missing x-signature');
              return res.status(401).json({ error: 'Missing signature' });
          }

          // ── Verify using Keccak-256 not HMAC ──────────────────
          // Secret is MORALIS_WEBHOOK_SECRET not API key
          const web3 = new Web3();
          const expected = web3.utils.sha3(
              JSON.stringify(req.body) + process.env.MORALIS_WEBHOOK_SECRET!
          );

          if (expected !== signature) {
              logger.warn('Moralis — invalid signature', {
                  received: signature,
                  expected
              });
              return res.status(401).json({ error: 'Invalid signature' });
          }

          // ── Respond immediately ───────────────────────────────
          res.status(200).json({ status: 'received' });

          setImmediate(async () => {
              try {
                  const { erc20Transfers, chainId, confirmed } = req.body;

                  logger.info('Moralis webhook received', {
                      confirmed,
                      chainId,
                      transferCount: erc20Transfers?.length
                  });

                  if (!erc20Transfers?.length) return;

                  for (const transfer of erc20Transfers) {
                      const {
                          from,
                          to,
                          valueWithDecimals,
                          tokenSymbol,
                          contract:        contractAddress,
                          transactionHash: txHash
                      } = transfer;

                      // Only process incoming to our wallets
                      const wallet = await prisma.wallet.findFirst({
                          where: {
                              depositAddress: { equals: to, mode: 'insensitive' }
                          },
                          select: { id: true, subscriptionId: true }
                      });

                      if (!wallet) {
                          logger.info('Moralis — not our wallet, skipping', { to, txHash });
                          continue;
                      }

                      const amount = valueWithDecimals?.toString();

                      if (!amount || parseFloat(amount) <= 0) continue;

                      logger.info('Moralis incoming transfer', {
                          from, to, amount,
                          symbol:    tokenSymbol,
                          contract:  contractAddress,
                          txHash,
                          chainId,
                          confirmed
                      });

                      await eventService.queue({
                          type:                  'TATUM',
                          Tatum_Address:         to,
                          Tatum_CounterAddress:  from,
                          Tatum_Chain:           moralisService.tatumChain(chainId),
                          Tatum_Type:            undefined,
                          Tatum_Amount:          amount,
                          Tatum_SubscriptionId:  wallet.subscriptionId ?? '',
                          Tatum_EventType:       'INCOMING_FUNGIBLE_TX',
                          Tatum_TxId:            txHash,
                          Tatum_ContractAddress: contractAddress,
                          Tatum_Asset:           undefined,
                          Tatum_currency:        tokenSymbol
                      });
                  }

              } catch (processError: any) {
                  logger.error('Moralis processing error:', processError.message);
              }
          });

      } catch (error: any) {
          logger.error('Moralis webhook error:', error.message);
          if (!res.headersSent) {
              res.status(500).json({ error: 'Internal Server Error' });
          }
      }
  }

//   async ramp_WebHook(req: Request & Record<string, any>, res: Response) {
//       try {
//           const rawBody: Buffer = req.body;
//           const signature = req.headers['x-ramp-signature'] as string | undefined;
  
//           // FIXED — was JSON.stringify(req.body), which re-serializes a
//           // parsed object rather than using the bytes Quidax actually
//           // signed. Key order, whitespace and number formatting all have
//           // to match exactly, and they usually don't. Same raw-buffer
//           // approach the Didit webhook already uses correctly.
//           if (!Buffer.isBuffer(rawBody) || rawBody.length === 0) {
//               logger.warn('Ramp webhook body is not a raw Buffer — check express.raw() is mounted before any global express.json()');
//               return res.status(401).json({ error: 'Invalid signature' });
//           }
  
//           if (!signature) {
//               logger.warn('Ramp webhook — missing x-ramp-signature header');
//               return res.status(401).json({ error: 'Invalid signature' });
//           }
  
//           const bodyString = rawBody.toString('utf8');
//           const isValid = liquidityRampService.verifyWebhookSignature(bodyString, signature);
  
//           if (!isValid) {
//               logger.warn('Ramp webhook — invalid signature');
//               return res.status(401).json({ error: 'Invalid signature' });
//           }
  
//           const body = JSON.parse(bodyString);
//           const { event, data } = body;
  
//           logger.info('Ramp webhook received', {
//               event,
//               merchantReference: data?.merchant_reference,
//               rawKeys: Object.keys(body),
//           });
  
//           // ─── Idempotency key ──────────────────────────────────────────
//           // ⚠️ UNVERIFIED: Quidax's payload shape hasn't been confirmed
//           // against a real delivery here. This tries the most likely
//           // identifiers in order. Check the logged rawKeys above on a real
//           // webhook and pin this to whatever genuinely unique field exists.
//           //
//           // NOTE: merchant_reference alone is NOT sufficient — the same
//           // reference fires for .processing AND .successful, so keying on
//           // it alone would drop the second event entirely. This is exactly
//           // the Nuvion outflows.completed bug from earlier in this project.
//           // The event type MUST be part of the key.
//           let derivedEventId: string;
  
//           if (body?.id) {
//               derivedEventId = `ramp_${body.id}`;
//           } else if (body?.event_id) {
//               derivedEventId = `ramp_${body.event_id}`;
//           } else if (event && data?.merchant_reference) {
//               derivedEventId = `ramp_${event}_${data.merchant_reference}`;
//           } else {
//               logger.error('Ramp webhook — no stable identifier to key idempotency on', { body });
//               return res.status(400).json({ error: 'Missing event identifier' });
//           }
  
//           // ─── Dedup via the unique constraint itself ───────────────────
//           // Same race-safe pattern as the Didit webhook: let the DB be the
//           // guard rather than a findUnique that two retries could both pass.
//           try {
//               await prisma.rampWebhookEvent.create({
//                   data: {
//                       eventId: derivedEventId,
//                       eventType: event ?? 'unknown',
//                       rawPayload: body,
//                   },
//               });
//           } catch (e: any) {
//               if (e?.code === 'P2002') {
//                   logger.info(`Ramp webhook ${derivedEventId} already processed — skipping`);
//                   return res.status(200).json({ received: true, duplicate: true });
//               }
//               throw e;
//           }
  
//           // ─── Hand off to the queue ────────────────────────────────────
//           // FIXED — was setImmediate(), which runs in-process. A crash or
//           // deploy mid-processing lost the event entirely, with no retry
//           // and no record it had arrived. Every other webhook in this
//           // codebase queues; this one now does too.
//           await generalQueue.add('Ramp_Event', { body });
  
//           return res.status(200).json({ received: true });
  
//       } catch (error: any) {
//           logger.error('Ramp webhook error:', error.message);
//           if (!res.headersSent) {
//               return res.status(500).json({ error: 'Internal Server Error' });
//           }
//       }
//   }

async ramp_WebHook(req: Request | any, res: Response) {
    try {
        const rawBody: Buffer = req.body;
        const signature = req.headers['x-ramp-signature'] as string | undefined;
 
        console.log('🔍 TRACE [1] controller received request', {
            hasBuffer: Buffer.isBuffer(rawBody),
            bodyLength: rawBody?.length,
            hasSignature: !!signature,
        });
 
        if (!Buffer.isBuffer(rawBody) || rawBody.length === 0) {
            console.log('🔍 TRACE [1a] STOPPED — body is not a raw Buffer');
            return res.status(401).json({ error: 'Invalid signature' });
        }
 
        if (!signature) {
            console.log('🔍 TRACE [1b] STOPPED — missing x-ramp-signature header');
            return res.status(401).json({ error: 'Invalid signature' });
        }
 
        const bodyString = rawBody.toString('utf8');
        const isValid = liquidityRampService.verifyWebhookSignature(bodyString, signature);
 
        console.log('🔍 TRACE [2] signature check', { isValid });
 
        if (!isValid) {
            console.log('🔍 TRACE [2a] STOPPED — signature verification failed');
            return res.status(401).json({ error: 'Invalid signature' });
        }
 
        const body = JSON.parse(bodyString);
        const { event, data } = body;
 
        console.log('🔍 TRACE [3] parsed body', {
            event,
            merchantReference: data?.merchant_reference,
        });
 
        let derivedEventId: string;
        if (body?.id) {
            derivedEventId = `ramp_${body.id}`;
        } else if (body?.event_id) {
            derivedEventId = `ramp_${body.event_id}`;
        } else if (event && data?.merchant_reference) {
            derivedEventId = `ramp_${event}_${data.merchant_reference}`;
        } else {
            console.log('🔍 TRACE [3a] STOPPED — no stable identifier to key idempotency on');
            return res.status(400).json({ error: 'Missing event identifier' });
        }
 
        console.log('🔍 TRACE [4] derived idempotency key', { derivedEventId });
 
        try {
            await prisma.rampWebhookEvent.create({
                data: { eventId: derivedEventId, eventType: event ?? 'unknown', rawPayload: body },
            });
            console.log('🔍 TRACE [5] idempotency record created — new event, proceeding');
        } catch (e: any) {
            if (e?.code === 'P2002') {
                console.log('🔍 TRACE [5a] STOPPED (expected) — duplicate event, already processed');
                return res.status(200).json({ received: true, duplicate: true });
            }
            console.log('🔍 TRACE [5b] STOPPED — unexpected DB error creating idempotency record', {
                error: e?.message,
            });
            throw e;
        }
 
        // ── THE LIKELY BREAK POINT — this is the Redis-dependent call ──
        try {
            console.log('🔍 TRACE [6] attempting generalQueue.add(Ramp_Event)...');
            const job = await generalQueue.add('Ramp_Event', { body });
            console.log('🔍 TRACE [6a] generalQueue.add SUCCEEDED', {
                jobId: job?.id,
                jobName: job?.name,
            });
        } catch (queueError: any) {
            // THIS is almost certainly what happened to the test
            // transaction — if Redis was unreachable, THIS throw is
            // where it happened, and depending on what wraps this call,
            // it may have been silently swallowed before reaching here.
            console.log('🔍 TRACE [6b] ❌ STOPPED — generalQueue.add THREW', {
                error: queueError?.message,
                code: queueError?.code,
                stack: queueError?.stack,
            });
            // Re-throwing so it's NOT silently swallowed — if the
            // current code doesn't do this, THAT'S PART OF THE BUG.
            // A failed enqueue should not result in a 200 response,
            // because Quidax will then consider the webhook delivered
            // and never retry it.
            throw queueError;
        }
 
        console.log('🔍 TRACE [7] returning 200 — webhook accepted and queued');
        return res.status(200).json({ received: true });
 
    } catch (error: any) {
        console.log('🔍 TRACE [X] ❌ UNCAUGHT in controller', { error: error?.message });
        if (!res.headersSent) {
            return res.status(500).json({ error: 'Internal Server Error' });
        }
    }
}
 



 
}

export default new EventController();


// DEFAULT 2026-03-11T20:26:59.521813Z qorepay request body {
// DEFAULT 2026-03-11T20:26:59.521848Z event: 'dva.created',
// DEFAULT 2026-03-11T20:26:59.521855Z data: {
// DEFAULT 2026-03-11T20:26:59.521861Z id: '787c78f8-d3f5-4789-961e-1eac487f71a6',
// DEFAULT 2026-03-11T20:26:59.521867Z account_number: '9810268655',
// DEFAULT 2026-03-11T20:26:59.521874Z account_name: 'QOREPAY/ANAFUWE CALEB',
// DEFAULT 2026-03-11T20:26:59.521879Z bank_name: 'Wema Bank',
// DEFAULT 2026-03-11T20:26:59.521884Z status: 'ACTIVE',
// DEFAULT 2026-03-11T20:26:59.521890Z customer_id: '849bb283-90ea-4941-893e-947a263e78f0',
// DEFAULT 2026-03-11T20:26:59.521895Z merchant_id: 'e8e8153f-de33-4441-b409-ffec0ad87cab'
// DEFAULT 2026-03-11T20:26:59.521900Z }
// DEFAULT 2026-03-11T20:26:59.521905Z }





// DEFAULT 2026-03-10T16:07:34.120808Z qorepay request body {
// DEFAULT 2026-03-10T16:07:34.120830Z event: 'transaction.created',
// DEFAULT 2026-03-10T16:07:34.120834Z data: {
// DEFAULT 2026-03-10T16:07:34.120838Z payment_intent_id: '39c9af83-8b54-4261-a59e-c1559be4ff2d',
// DEFAULT 2026-03-10T16:07:34.120842Z reference: 'bf90272b-17dc-4ccb-843e-f4a36ffd772f',
// DEFAULT 2026-03-10T16:07:34.120846Z paid_amount: 20000,
// DEFAULT 2026-03-10T16:07:34.120849Z fees: 11073,
// DEFAULT 2026-03-10T16:07:34.120852Z currency: 'NGN',
// DEFAULT 2026-03-10T16:07:34.120856Z provider: 'PAYSTACK',
// DEFAULT 2026-03-10T16:07:34.120859Z channel: 'TRANSFER',
// DEFAULT 2026-03-10T16:07:34.120864Z customer_id: 'b78eb6a8-7142-4e5e-98ce-39ec56bdb820',
// DEFAULT 2026-03-10T16:07:34.120868Z dva: {
// DEFAULT 2026-03-10T16:07:34.120872Z id: '64f77d0d-2cfa-47ce-a842-1551cf9dccfb',
// DEFAULT 2026-03-10T16:07:34.120877Z account_number: '9810185693',
// DEFAULT 2026-03-10T16:07:34.120881Z account_name: 'QOREPAY/ANAFUWE HARVEY',
// DEFAULT 2026-03-10T16:07:34.120886Z bank_name: 'Wema Bank',
// DEFAULT 2026-03-10T16:07:34.120890Z customer_id: 'b78eb6a8-7142-4e5e-98ce-39ec56bdb820'
// DEFAULT 2026-03-10T16:07:34.120895Z }
// DEFAULT 2026-03-10T16:07:34.120899Z }
// DEFAULT 2026-03-10T16:07:34.120903Z }
