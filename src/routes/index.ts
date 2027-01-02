import 'dotenv/config';
import { Request, Response, Router } from 'express';
import { adminRouter } from './admin';
import config from '../config/env.config';
import roleValidator from '../validators/role.validator';
import tripValidator from '../validators/wallet.validator';
import middleware from '../middleware';
import { Actions, RESOURCES } from '../globals';
import { authMiddleware } from '../services/auth';
import { registerMiddleware } from '../services/register';
import userController from '../controllers/user.controller';
import tripController from '../controllers/wallet.controller';
import orderController from '../controllers/order.controller';
import userValidator from '../validators/user.validator';
import walletValidator from '../validators/wallet.validator';
import storeValidator from '../validators/store.validator';
import productValidator from '../validators/product.validator';
import orderValidator from '../validators/order.validator';
import mobileProductController from '../controllers/mobile/mobile.product.controller';
import mobileUserController from '../controllers/mobile/mobile.user.controller';
import mobileAdvertController from '../controllers/mobile/mobile.advert.controller';
import walletController from '../controllers/wallet.controller';
import balanceController from '../controllers/balance.controller';
import swapController from '../controllers/swap.controller';
import swapValidator from '../validators/swap.validator';
import eventController from '../controllers/event.controller';
// import {  requireAuth } from '@clerk/express';
import PinValidators from '../validators/pin.validator';
import pinController from '../controllers/pin.controller';
import { requireTransactionPin } from '../middleware/transactionPin';
/**
 * The KYC monthly cap. checkKycLimit lived only in order.controller and
 * anon.service, trackKycUsage only in event.service, so none of the direct
 * money-out routes were capped OR counted.
 */
import { requireKycLimit } from '../middleware/kycLimit';
import prisma from '../config/prisma.client';
import { requireAuthWithCORS } from '../middleware/cors-helper';
import otcValidator from '../validators/otc.validator';
import otcController from '../controllers/otc.controller';
import vendorController from '../controllers/vendor.controller';
import kycController from '../controllers/kyc.controller';
import controController from '../controllers/contro.controller';
import nuvionController from '../controllers/nuvion.controller';
import diditController from '../controllers/didit.controller';
import beneficiaryController from '../controllers/beneficiary.controller';
import walletFundingController from '../controllers/walletFunding.controller';
import InternalOfframpController from '../controllers/InternalOfframp.controller';
import { requireKycTier } from '../middleware/requireKycTier';
import recipientParseController from '../controllers/recipientParse.controller';
import { parseRateLimiter, useRedisForRateLimit } from '../middleware/parseRateLimiter';
import payoutCurrenciesController from '../controllers/payoutCurrencies.controller';
import payoutController from '../payouts/http/payout.controller';
import { validateBody } from '../middleware/validateBody';
import { ConfirmRequest, QuoteRequest, ResolveMobileMoneyRequest } from '../payouts/contract/payout.contract';
import {
    transferLimiter, readLimiter, revealLimiter, resolveLimiter,
    // otpLimiter and authLimiter were defined and mounted NOWHERE.
    // otpLimiter is the costly one: its own comment says three an hour is
    // there 'because every message costs money', and nothing was counting.
    otpLimiter, authLimiter,
} from '../middleware/rateLimiter';
import { registerDevice, unregisterDevice } from '../controllers/devices.controller';
import {
    putPushToStartToken,
    registerActivity,
    putActivityToken,
    putActivityState,
} from '../controllers/liveActivity.controller';
import { registerCardRoutes } from '../cards/api/cards.routes';
import { handleCardWebhook } from '../cards/webhook/handler';


const router = Router();

//use the admin routes
router.use(adminRouter)

router.get('/', (req: Request, res: Response) => {
  res.send(`Welcome to the vyre Africa Backend API! ${config.nodeEnv}`);
});

// roles

//User
router.post(
  '/register',
  registerMiddleware,
  userController.register
);

router.post(
  '/webhook/clerk',
  eventController.clerk_WebHook
);

router.post(
  '/webhook/qorepay',
  eventController.qorepay_WebHook
);

router.post(
  '/webhook/fern',
  eventController.fern_WebHook
);

router.post(
  '/webhook/tatum',
  eventController.tatum_WebHook
);

// router.post(
//   '/webhook/moralis', 
//   eventController.moralis_WebHook
// );

router.post(
  '/webhook/ramp', 
  eventController.ramp_WebHook
);

router.post(
  '/webhook/cards/:provider', 
  handleCardWebhook
);

router.post(
  '/webhook/contro', 
  controController.controWebhook
);

router.post(
  '/webhook/nuvion', 
  nuvionController.nuvionWebhook)

// ── Kora payout webhooks ──────────────────────────────────────────────
//
// No requireAuthWithCORS(), no authMiddleware, no limiter. All three
// deliberate:
//
//   UNAUTHENTICATED  Kora's documentation requires the URL to be
//                    unauthenticated and publicly reachable. The HMAC
//                    signature IS the authentication, and it is verified
//                    before the body is read.
//   NO LIMITER       a 429 is a non-200, and Kora retries non-200s
//                    periodically for 72 hours. A limiter here multiplies
//                    load rather than shedding it.
//
// ⚠️ NOT in the express.raw() list in app.ts. Kora signs an HMAC over
// JSON.stringify(body.data), so the body must be PARSED before it can be
// verified — this route needs the global express.json(), which it gets by
// not being listed there.
router.post(
  '/webhook/kora',
  payoutController.koraWebhook)
;

//
// Yellow Card callbacks.
//
// UNAUTHENTICATED — and unavoidably so: Yellow Card document no signing
// scheme for webhooks. The handler reads only an identifier from the body
// and re-fetches the payout over the signed API, so a forged POST costs
// one wasted lookup and can never mark anything paid.
//
// Not in express.raw() for the same reason as Kora's: there is no
// signature to compute over the raw bytes.
router.post(
  '/webhook/yellowcard',
  payoutController.yellowcardWebhook)
;

router.post(
  '/webhook/didit', 
  diditController.diditWebhook
);


router.post('/devices',   requireAuthWithCORS(), authMiddleware, registerDevice);
router.delete('/devices', requireAuthWithCORS(), authMiddleware, unregisterDevice);


router.post(
  '/user/upload_kyc',
   requireAuthWithCORS(),
  authMiddleware,
  userValidator.uploadKyc(),
  middleware.handleValidationError,
  userController.register_Kyc
);

router.post(
  '/user/login',
  userValidator.login(),
  middleware.handleValidationError,
  userController.loginUser,
);

router.post(
  '/authenticate-Otp',
  otpLimiter,
  userValidator.authenticateOtp(),
  middleware.handleValidationError,
  userController.authenticateViaOtp,
);

router.post(
  '/verify-email',
  authLimiter,
  userValidator.verifyEmail(),
  middleware.handleValidationError,
  userController.verifyEmail,
);
router.post(
  '/resent-otp',
  otpLimiter,
  userValidator.resendOtpCode(),
  middleware.handleValidationError,
  userController.resendOtpCode,
);

router.post(
  '/setup-password',
  authLimiter,
  // userValidator.setPassword(),
  // middleware.handleValidationError,
  userController.setPassword,
);

router.post(
  '/forgot-password',
  otpLimiter,
  userValidator.resendOtpCode(),
  middleware.handleValidationError,
  userController.forgotPassword,
);

router.post(
  '/verify-Otp',
  authLimiter,
  userValidator.verifyOtp(),
  middleware.handleValidationError,
  userController.verifyOtp,
);

router.post(
  '/update-password',
  authLimiter,
  userValidator.updatePassword(),
  middleware.handleValidationError,
  userController.updatePasswordRecovery,
);

router.post(
  '/user-Address',
  userValidator.submitAddress(),
  middleware.handleValidationError,
  userController.submitAddress
);

// swap
router.post(
  '/paymentAccount/fiat',
   requireAuthWithCORS(),
  authMiddleware,
  swapValidator.addFiatAccount(),
  middleware.handleValidationError,
  swapController.addFiatAccount
);

router.post(
  '/paymentAccount/crypto',
   requireAuthWithCORS(),
  authMiddleware,
  swapValidator.addCryptoAccount(),
  middleware.handleValidationError,
  swapController.addCryptoAccount
);

router.delete(
  '/paymentAccount/:accountId',
   requireAuthWithCORS(),
  authMiddleware,
  swapController.deletePaymentAccount
);

router.get(
  '/linkedAccounts',
   requireAuthWithCORS(),
  authMiddleware,
  swapController.getLinkedAccounts
);

router.post(
  '/swap/quote',
   requireAuthWithCORS(),
  authMiddleware,
  swapValidator.generateQuote(),
  middleware.handleValidationError,
  swapController.generateQuote
);

router.post(
  '/swap/initiate',
   requireAuthWithCORS(),
  authMiddleware,
  swapValidator.initiateSwap(),
  middleware.handleValidationError,
  swapController.initiateSwap
);

router.get(
  '/swaps',
   requireAuthWithCORS(),
  authMiddleware,
  swapController.fetchSwaps
);

router.get(
  '/swaps/:id',
   requireAuthWithCORS(),
  authMiddleware,
  swapController.fetchSwap
)

// Pin Routes
router.post('/pin/transaction/create',
     requireAuthWithCORS(),
    authMiddleware,
    PinValidators.createTransactionPin(),
    middleware.handleValidationError,
    pinController.createTransactionPin
);

router.post('/pin/transaction/verify',
     requireAuthWithCORS(),
    authMiddleware,
    PinValidators.verifyTransactionPin(),
    middleware.handleValidationError,
    pinController.verifyTransactionPin
);

router.post('/pin/transaction/change',
     requireAuthWithCORS(),
    authMiddleware,
    PinValidators.changeTransactionPin(),
    middleware.handleValidationError,
    pinController.changeTransactionPin
);

router.get('/pin/transaction/check',
     requireAuthWithCORS(),
    authMiddleware,
    pinController.checkTransactionPin
);


// router.post('/sendOTP', userController.sendVerification);

// Wallet
/**
 * Where the last wallet-creation request got to.
 *
 * Creation is queued, so the POST above returns a job id rather than a
 * wallet. readLimiter, not transferLimiter: this is polled while a job runs
 * and moves nothing.
 */
router.get(
  '/wallet/provisioning',
  requireAuthWithCORS(),
  authMiddleware,
  readLimiter,
  walletController.provisioningStatus
);

router.post(
  '/wallet/create/:currencyId',
  requireAuthWithCORS(),
  authMiddleware,
  // Tier 1, matching the card routes below and every other gated action.
  // It was 2, while the mobile gate said 1 — so a tier-1 user passed the
  // screen's own check, tapped Create, and got a 403 telling them to verify
  // AFTER acting. Two was the outlier and the client was right.
  requireKycTier(1),
  walletController.createWallet
)

router.post(
  '/wallet/generateBank/:walletId',
   requireAuthWithCORS(),
  authMiddleware,
  walletController.generate_Bank_Account_handler
)

router.post(
  '/wallet/deposit',
   requireAuthWithCORS(),
  authMiddleware,
  walletValidator.initDeposit(),
  middleware.handleValidationError,
  walletController.init_BankDeposit
)

router.post(
  '/wallet/authorize_fiat_withdrawal',
   requireAuthWithCORS(),
  authMiddleware,
  walletValidator.initDeposit(),
  middleware.handleValidationError,
  walletController.authorize_fiat_Withdrawal
)

router.post(
  '/wallet/vyre_tranfer',
   requireAuthWithCORS(),
  authMiddleware,
  walletValidator.initVyreTransfer(),
  middleware.handleValidationError,
  requireTransactionPin,
  requireKycLimit({ context: 'vyre_transfer' }),
  walletController.init_VyreTransfer
)

router.post(
  '/wallet/blockchain_tranfer',
   requireAuthWithCORS(),
  authMiddleware,
  walletValidator.initBlockchainTransfer(),
  middleware.handleValidationError,
  requireTransactionPin,
  requireKycLimit({ context: 'blockchain_transfer' }),
  walletController.init_BlockchainTransfer
)

router.post(
  '/wallet/bank_tranfer',
   requireAuthWithCORS(),
  authMiddleware,
  walletValidator.initBankTransfer(),
  middleware.handleValidationError,
  requireTransactionPin,
  requireKycLimit({ context: 'bank_transfer' }),
  walletController.init_BankTransfer
)

router.get(
  '/wallet/all',
   requireAuthWithCORS(),
  authMiddleware,
  walletController.fetchWallets
)

router.get(
  '/wallet/:id',
   requireAuthWithCORS(),
  authMiddleware,
  walletController.fetchWallet
)

router.get(
  '/wallet_by_name/:name',
   requireAuthWithCORS(),
  authMiddleware,
  walletController.fetchWalletByName
)

router.get(
  '/wallet/fees/preview', 
  requireAuthWithCORS(),  
  authMiddleware, 
  walletController.feePreview
);

router.get(
  '/beneficiary/wallet',
   requireAuthWithCORS(),
   authMiddleware,
  walletController.fetchBeneficiaries_Handler
)
 

router.get(
  '/rate',
   requireAuthWithCORS(),
  authMiddleware,
  walletController.getRate
)

router.get(
  '/transactions',
   requireAuthWithCORS(),
  authMiddleware,
  walletController.fetchTransactions
)

router.get(
  '/transactions/:id',
   requireAuthWithCORS(),
  authMiddleware,
  walletController.fetchTransaction
)




//orders
router.get(
  '/orders',
  //  requireAuthWithCORS(),
  // authMiddleware,
  orderController.fetchOrders
);

router.get(
  '/orders/user',
   requireAuthWithCORS(),
  authMiddleware,
  orderController.fetch_user_orders
);

router.get(
  '/order/:id',
  // authMiddleware,
  orderController.fetchOrder
)

router.post(
  '/orders/create',
   requireAuthWithCORS(),
  authMiddleware,
  orderValidator.createOrder(),
  middleware.handleValidationError,
  orderController.createOrder
);

router.post(
  '/orders/anonymous/initiate',
  // authMiddleware,
  orderValidator.initializeAnon(),
  middleware.handleValidationError,
  orderController.initiateAnonymous
);

router.post(
  '/orders/process',
   requireAuthWithCORS(),
  authMiddleware,
  orderValidator.processOrder(),
  middleware.handleValidationError,
  orderController.processOrder
);

router.post(
  '/order/cancel/:id',
   requireAuthWithCORS(),
  authMiddleware,
  orderController.cancelOrder
)

router.get(
  '/orders/pairs',
   requireAuthWithCORS(),
  authMiddleware,
  orderController.fetchPairs
);

router.get(
  '/orders/pairs/rate',
   requireAuthWithCORS(),
  authMiddleware,
  orderController.getRatebyPair
)

router.get(
  '/orders/getPairWallets',
   requireAuthWithCORS(),
  authMiddleware,
  orderController.fetchPairWallets
);

// //update user profile


router.get(
  '/user/portfolio',
   requireAuthWithCORS(),
  authMiddleware,
  walletController.fetchPortfolio,
);

/**
 * Balances, from the one service that computes them.
 *
 * /user/portfolio stays mounted and unchanged until the app has moved over —
 * the home screen and the wallets header both read it today, and taking it
 * away before they move would blank the balance on every phone that has not
 * updated.
 */
router.get(
  '/user/balance',
  requireAuthWithCORS(),
  authMiddleware,
  balanceController.getBalance,
);

router.get(
  '/user/balance/total',
  requireAuthWithCORS(),
  authMiddleware,
  balanceController.getTotal,
);

router.get(
  '/user/get-profile',
   requireAuthWithCORS(),
  authMiddleware,
  userController.getProfile,
);

router.post(
  '/user/query',
   requireAuthWithCORS(),
  authMiddleware,
  userController.queryUser
)


router.post(
  '/user/update-profile',
   requireAuthWithCORS(),
  authMiddleware,
  userValidator.updateProfile(),
  middleware.handleValidationError,
  userController.updateProfile,
);

router.post(
  '/user/change-password',
   requireAuthWithCORS(),
  authMiddleware,
  userValidator.changePassword(),
  middleware.handleValidationError,
  userController.changePassword,
);

router.post(
  '/user/bvn/submit',
  requireAuthWithCORS(),
  authMiddleware,
  userValidator.submitBvn(),
  middleware.handleValidationError,
  userController.submitBvn,
);

router.post(
  '/user/generate-pin',
  userValidator.generatePin(),
  middleware.handleValidationError,
  userController.generatePin
);

router.post(
  '/user/verify-pin',
  userValidator.verifyPin(),
  middleware.handleValidationError,
  userController.verifyPin
);



//get banks
router.get(
  '/banks',
  userController.getAllBanks,
);

router.get(
  '/banks/currency',
  userController.getCurrencyBanks,
);

/**
 * Resolve an account number to its holder's name.
 *
 * ⚠ AUTH IS NOT OPTIONAL HERE. These two lines were commented out, which left
 * an unauthenticated endpoint on a public host that turns any ten-digit number
 * into a real person's name. We found out how indiscriminate it is by
 * accident: a made-up number used as a test resolved to a real Nigerian
 * account holder.
 *
 * Safe to enable — the mobile client already declares this route `auth: true`
 * and sends a Bearer token (lib/vyre/routes.ts), and the handler declares
 * `const user = req.user` without ever using it, so nothing downstream
 * depended on running unauthenticated.
 *
 * resolveLimiter rather than readLimiter: 20/minute, not 100. See the note on
 * the limiter for why this is not an ordinary read.
 */
router.post(
  '/user/verify-account-detail',
  requireAuthWithCORS(),
  authMiddleware,
  resolveLimiter,
  userValidator.verifyAccountDetail(),
  middleware.handleValidationError,
  userController.verifyAccountDetail
);

//add user bank
router.post(
  '/user/bank/create',
   requireAuthWithCORS(),
  authMiddleware,
  userValidator.addBank(),
  middleware.handleValidationError,
  userController.addBank,
);

//get user bank
router.get(
  '/user/bank',
   requireAuthWithCORS(),
  authMiddleware,
  userController.getUserBank,
);

router.get(
  '/user/wallet/balance',
   requireAuthWithCORS(),
  authMiddleware,
  userController.getUserWalletBalance,
);

//delete user bank
router.delete(
  '/user/bank/:userBankId',
   requireAuthWithCORS(),
  authMiddleware,
  userController.deleteUserBank,
);

//user save notification setting
router.post(
  '/user/notification-setting',
   requireAuthWithCORS(),
  authMiddleware,
  userValidator.setNotificationMethod(),
  middleware.handleValidationError,
  userController.setNotificationMethod,
);

//user get notification setting
router.get(
  '/user/notification-setting',
   requireAuthWithCORS(),
  authMiddleware,
  userController.getNotificationMethod,
);

//user get auth secret for third party authenticator
router.get(
  '/user/get-Auth-secret',
   requireAuthWithCORS(),
  authMiddleware,
  userController.getAuthSecret,
);

router.get(
  '/user/get-two-factor-authentication-status',
   requireAuthWithCORS(),
  authMiddleware,
  userController.getTwoFactorAuthenticationMethod,
);

//save 2FA method
router.post(
  '/user/two-factor-authentication',
   requireAuthWithCORS(),
  authMiddleware,
  userValidator.setTwoFactorAuthenticationMethod(),
  middleware.handleValidationError,
  userController.setTwoFactorAuthenticationMethod,
);

//save 2FA method
router.post(
  '/user/disable-two-factor-authentication',
   requireAuthWithCORS(),
  authMiddleware,
  userValidator.disableTwoFactorAuthenticationMethod(),
  middleware.handleValidationError,
  userController.disableTwoFactorAuthenticationMethod,
)

//delete account
// router.delete(
//   '/user/account/delete',
//    requireAuthWithCORS(),
//   authMiddleware,
//   userValidator.deleteAccount(),
//   middleware.handleValidationError,
//   mobileUserController.deleteAccount,
// );

//get user notifications
router.get(
  '/user/notification',
   requireAuthWithCORS(),
  authMiddleware,
  userController.getNotification,
);

//filter user notifications
router.get(
  '/user/notification/filter',
   requireAuthWithCORS(),
  authMiddleware,
  userController.filterNotification,
);

//get user transactions
router.get(
  '/user/transactions',
   requireAuthWithCORS(),
  authMiddleware,
  userController.getTransactions,
);

// router.get(
//   '/user/transactions/filter',
//   authMiddleware,
//   userController.filterTransactions,
// );

// router.get(
//   '/user/transactions/filter-by-status',
//   authMiddleware,
//   userController.getTransactionsByStatus,
// );

// router.get(
//   '/user/transactions/filter-by-type',
//   authMiddleware,
//   userController.getTransactionsByType,
// );

//fund user wallet
// router.post(
//   '/user/wallet/fund',
//    requireAuthWithCORS(),
//   authMiddleware,
//   userValidator.fundUserWallet(),
//   middleware.handleValidationError,
//   userController.fundWallet,
// );



// OTC 
router.post(
  '/otc/request',
  //  requireAuthWithCORS(),
  // authMiddleware,
  otcValidator.submitOtc(),
  middleware.handleValidationError,
  otcController.submitOtcRequest
)

router.post(
  '/vendor/apply',                     
  requireAuthWithCORS(),
  authMiddleware, 
  userValidator.vendorApply(),
  middleware.handleValidationError,
  vendorController.apply
);

router.get(
  '/vendor/status',                     
  requireAuthWithCORS(),
  authMiddleware,
  vendorController.getStatus
);


// KYC
////////////////////////////////////////////////////


// router.get(
//   '/kyc/id-types',
//   kycController.getIdTypes
// );

router.get('/kyc/usage',           requireAuthWithCORS(), authMiddleware, kycController.getUsage);
router.get('/kyc/lookup',           kycController.lookupByEmail);

router.post('/kyc/verify/identity', requireAuthWithCORS(), authMiddleware, kycController.startIdentityVerification);
router.post('/kyc/verify/address',  requireAuthWithCORS(), authMiddleware, kycController.startAddressVerification);
router.get('/kyc/status',           requireAuthWithCORS(), authMiddleware, kycController.getVerificationStatus);
router.post('/kyc/request-enhanced', requireAuthWithCORS(), authMiddleware, kycController.requestEnhancedReview);


router.post(
  '/cards/contro/start',  
  requireAuthWithCORS(),
  authMiddleware,
  controController.startCardOnboarding
);

router.get(
  '/cards/contro/status',  
  requireAuthWithCORS(),
  authMiddleware, 
  controController.getCardStatus
);

router.post(
  '/cards/contro/issue',
  requireAuthWithCORS(),
  authMiddleware,
  requireTransactionPin,
  controController.issueCard
);

router.post(
  '/cards/contro/:cardId/fund',
  requireAuthWithCORS(),
  authMiddleware,
  requireTransactionPin,
  controController.fundCard
);

// router.post(
//   '/cards/contro/reveal',
//   requireAuthWithCORS(), 
//   authMiddleware, 
//   controController.revealCard
// );

router.post(
  '/cards/contro/:cardId/reveal', 
  requireAuthWithCORS(), 
  authMiddleware, 
  controController.revealCard
);

registerCardRoutes(router, {
    requireAuthWithCORS: requireAuthWithCORS(),   // factory — called
    authMiddleware,
    requireTransactionPin,
    requireKycTier: requireKycTier(1),           // also a factory — called
    revealLimiter,                               // silences the boot warning
});

router.post(
  '/payouts/nuvion',  
  requireAuthWithCORS(),    
  authMiddleware, 
  requireTransactionPin,
  nuvionController.initiatePayout
);

router.post(
  '/payouts/nuvion/crypto',
  requireAuthWithCORS(),
  authMiddleware,
  requireTransactionPin,
  nuvionController.initiateCryptoPayout
);
 
// MUST stay above GET /payouts/nuvion/:id.
//
// It was below it, which is why it 404'd: Express matches top-down, so
// /payouts/nuvion/supported-currencies hit /:id with id =
// "supported-currencies", getPayoutStatus found no such payout, and returned
// 404. The route was registered the whole time and unreachable.
//
// nuvionController.getSupportedCurrencies is NOT the handler here. That one
// lists currencies with an active treasury — the SOURCE side, the USDC/USD
// float a payout is drawn from. This endpoint feeds the DESTINATION picker,
// and the answer comes from the rail table.
router.get(
  '/payouts/nuvion/supported-currencies',
  requireAuthWithCORS(),
  authMiddleware,
  payoutCurrenciesController.getSupportedCurrencies
);

router.get(
  '/payouts/nuvion/:id',   
  requireAuthWithCORS(),
  authMiddleware, 
  nuvionController.getPayoutStatus
);

router.get(
  '/payouts/nuvion',
  requireAuthWithCORS(),       
  authMiddleware, 
  nuvionController.listPayouts
);

router.post(
  '/payouts/nuvion/quote', 
  requireAuthWithCORS(),
  authMiddleware, 
  nuvionController.getPayoutQuote
);


// ══ Kora payouts. These replace /payouts/nuvion/*. ════════════════════
//
// ORDER MATTERS, for the reason the comment above
// /payouts/nuvion/supported-currencies already records: Express matches
// top-down, so a GET /payouts/:id declared first swallows
// /payouts/supported-currencies, getStatus finds no such payout, and a
// registered route 404s while looking registered. Specific paths first.
//
// Keep the /payouts/nuvion/* routes alive until a Kora payout has settled
// end to end, then delete them with the rest of Nuvion.

router.post(
  '/payouts/quote',
  requireAuthWithCORS(),
  authMiddleware,
  transferLimiter,
  validateBody(QuoteRequest),
  payoutController.getQuote
);

// The ONLY route here that moves money, and the only one with the PIN.
router.post(
  '/payouts/confirm',
  requireAuthWithCORS(),
  authMiddleware,
  requireTransactionPin,
  transferLimiter,
  /**
   * The cap, priced from the QUOTE rather than the body.
   *
   * ConfirmRequest carries a quoteId and no amount, so there is nothing in
   * the body to cap. PayoutQuote.totalDebitUsd is the figure that leaves
   * the user — already in dollars, already including the Vyre and network
   * fees — which is the right number to count against a monthly limit.
   *
   * The quote is NOT filtered by userId here on purpose: confirm() already
   * has to establish that the quote belongs to the caller, and duplicating
   * that check in a limiter would be a second place for it to drift. This
   * only prices it.
   */
  requireKycLimit({
    context: 'payout_confirm',
    resolveUsd: async (req) => {
      const quoteId = req.body?.quoteId;
      if (typeof quoteId !== 'string' || !quoteId) return null;
      const quote = await prisma.payoutQuote.findUnique({
        where: { id: quoteId },
        select: { totalDebitUsd: true },
      });
      return quote ? Number(quote.totalDebitUsd) : null;
    },
  }),
  validateBody(ConfirmRequest),
  payoutController.confirm
);

// A name enquiry, not a payout: reads only, writes nothing, moves nothing.
// Rate-limited with resolveLimiter — the same 20/min the bank name enquiry
// uses, because the client calls this whenever the number or the operator
// changes and a typo should not be able to walk the operator's directory.
router.post(
  '/payouts/resolve-mobile-money',
  requireAuthWithCORS(),
  authMiddleware,
  resolveLimiter,
  validateBody(ResolveMobileMoneyRequest),
  payoutController.resolveMobileMoney
);

router.get(
  '/payouts/supported-currencies',
  requireAuthWithCORS(),
  authMiddleware,
  readLimiter,
  payoutController.getSupportedCurrencies
);

router.get(
  '/payouts',
  requireAuthWithCORS(),
  authMiddleware,
  readLimiter,
  payoutController.list
);

router.get(
  '/payouts/:id',
  requireAuthWithCORS(),
  authMiddleware,
  readLimiter,
  payoutController.getStatus
);



router.get(
  '/beneficiaries/bank-codes/:country', 
  requireAuthWithCORS(),
  authMiddleware, 
  beneficiaryController.getBankCodesForCountry
);

router.post(
  '/beneficiaries',
  requireAuthWithCORS(),                                          
  authMiddleware, 
  beneficiaryController.createBeneficiary
);

router.post(
  '/beneficiaries/:id/payment-details',  
  requireAuthWithCORS(),                    
  authMiddleware, 
  beneficiaryController.addPaymentDetail
);

router.delete(
  '/beneficiaries/:id', 
  requireAuthWithCORS(),                    
  authMiddleware, 
  beneficiaryController.deleteBeneficiary
);

router.patch(
  '/beneficiaries/:id/payment-details/:paymentDetailId', 
  requireAuthWithCORS(),
  authMiddleware, 
  beneficiaryController.updatePaymentDetail
);

router.get(
  '/beneficiaries/:id/payment-details',
  requireAuthWithCORS(),                       
  authMiddleware, 
  beneficiaryController.listPaymentDetails
);

router.delete(
  '/beneficiaries/:id/payment-details/:paymentDetailId',
  requireAuthWithCORS(),  
  authMiddleware, 
  beneficiaryController.deletePaymentDetail
);

router.get(
  '/beneficiaries', 
  requireAuthWithCORS(),                                          
  authMiddleware, 
  beneficiaryController.listBeneficiaries
);

router.get(
  '/beneficiaries/:id',    
  requireAuthWithCORS(),  
  authMiddleware, 
  beneficiaryController.getBeneficiary
);



router.post(
  '/transfers/parse-recipient',
  requireAuthWithCORS(),  
  authMiddleware,                 // same middleware as /payouts/nuvion
  // parseRateLimiter,             // SEE BELOW — this one is not optional
  recipientParseController.parse
);

router.get(
  '/transfers/quick-send/match',
  requireAuthWithCORS(),  
  authMiddleware, 
  recipientParseController.match
      
);

router.get(
  '/transfers/quick-send/requirements', 
  requireAuthWithCORS(),  
  authMiddleware,  
  recipientParseController.requirements
);

router.get(
  '/transfers/quick-send/requirements/all', 
  requireAuthWithCORS(),  
  authMiddleware,  
  recipientParseController.allRequirements
);




router.get(
  '/wallet-funding/rate', 
  requireAuthWithCORS(),
  authMiddleware, 
  walletFundingController.getRatePreview
);

router.post(
  '/wallet-funding/initiate', 
  requireAuthWithCORS(),
  authMiddleware, 
  walletFundingController.initiate
);

router.get(
  '/wallet-funding/:reference',
  requireAuthWithCORS(),
  authMiddleware, 
  walletFundingController.getStatus
);

router.get(
  '/wallet-funding', 
  requireAuthWithCORS(),
  authMiddleware, 
  walletFundingController.listRecent
);


// INTERNAL OFFRAMP ROUTES
router.get('/offramp/internal/quote', requireAuthWithCORS(), authMiddleware, InternalOfframpController.quote);
router.post('/offramp/internal/initiate',  requireAuthWithCORS(), authMiddleware, InternalOfframpController.initiate);
router.get('/offramp/internal/:requestId', requireAuthWithCORS(), authMiddleware, InternalOfframpController.getStatus);
router.get('/offramp/internal', requireAuthWithCORS(), authMiddleware, InternalOfframpController.listRecent);

/** The device's push-to-start token. iOS 17.2+; absent below that, which is normal. */
router.post('/devices/live-activity-token', requireAuthWithCORS(), authMiddleware, putPushToStartToken);

/** An activity the app started itself, so the server can drive it from here. */
router.post('/live-activities/register', requireAuthWithCORS(), authMiddleware, registerActivity);

/** Voltra's activityTokenReceived, resolved to a subject server-side. */
router.post('/live-activities/token', requireAuthWithCORS(), authMiddleware, putActivityToken);

/** Voltra's stateChange — the device saying a card is gone. */
router.post('/live-activities/state', requireAuthWithCORS(), authMiddleware, putActivityState);
 

// router.get(
//   '/user/two-factor-authentication',
//   authMiddleware,
//   userController.getTwoFactorAuthenticationMethod,
// );

//Orders
// router.post(
//   '/orders/create',
//   authMiddleware,
//   orderValidator.createOrder(),
//   middleware.handleValidationError,
//   orderController.createOrder,
// );

// router.post('/orders/update', authMiddleware, orderController.updateOrder);

// router.get('/orders/fetchOrder', authMiddleware, orderController.fetchOrder);
// router.get('/orders/fetchOrders', authMiddleware, orderController.fetchOrders);

// router.get('/store/orders', authMiddleware, storeController.getOrders);
// router.get('/store/orders/search', authMiddleware, storeController.searchOrders);
// router.get('/store/orders/filter-by-status', authMiddleware, storeController.filterOrdersByStatus);


//Products
// router.post(
//   '/products/create',
//   authMiddleware,
//   middleware.checkAbilities(Actions.Create, RESOURCES.product),
//   middleware.handleValidationError,
//   productValidator.createProduct(),
//   productController.createProduct,
// );

// router.post(
//   '/products/update/:id',
//   authMiddleware,
//   middleware.checkAbilities(Actions.Create, RESOURCES.product),
//   middleware.handleValidationError,
//   productValidator.updateProduct(),
//   productController.updateProduct,
// );

// router.post(
//   '/products/draft',
//   authMiddleware,
//   middleware.checkAbilities(Actions.Create, RESOURCES.product),
//   middleware.handleValidationError,
//   productController.createDraft,
// );

// router.get(
//   '/products/fetchProduct',
//   authMiddleware,
//   productController.fetchProduct,
// );

// router.delete(
//   '/product/delete/:id',
//   authMiddleware,
//   productController.deleteProduct,
// );

// router.get(
//   '/products/fetchDeals',
//   authMiddleware,
//   productController.fetchDeals,
// ); 

// router.get(
//   '/products/store',
//   authMiddleware,
//   productController.fetchProducts,
// );

// router.get(
//   '/drafts/store',
//   authMiddleware,
//   productController.fetchDrafts,
// );


// router.post(
//   '/products/Summary',
//   authMiddleware,
//   productController.calculatePrice,
// );

//category & product endpoints for the mobile app

// search products
// router.get(
//   '/products/search',
//   authMiddleware,
//   mobileProductController.fetchProductsbyKeyword,
// );



//add product to cart

//Organisation
// router.post(
//   '/organisation/user/create',
//   organisationValidator.createNewOrgUser(),
//   middleware.handleValidationError,
//   organisationController.createOrgUser,
// );

// router.post(
//   '/organisation/user/setup-password',
//   organisationValidator.createUserPassword(),
//   middleware.handleValidationError,
//   organisationController.createPassword,
// );

// router.post(
//   '/organisation/user/resend-email',
//   organisationValidator.resendEmail(),
//   middleware.handleValidationError,
//   organisationController.orgResendEmail,
// );

// router.post(
//   '/organisation/profile/update',
//   authMiddleware,
//   organisationValidator.updateOrg(),
//   middleware.handleValidationError,
//   organisationController.updateOrgProfile,
// );

// router.get('/organisation/dashboard', authMiddleware, organisationController.fetchDashboardData);

// router.get('/organisation/administrators', authMiddleware, organisationController.fetchAdministrators);

// router.post(
//   '/organisation/withdraw',
//   authMiddleware,
//   organisationValidator.withdrawRevenue(),
//   middleware.handleValidationError,
//   organisationController.withdrawRevenue,
// );

export { router };