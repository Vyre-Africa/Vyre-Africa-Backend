import dotenv from 'dotenv';
dotenv.config();

const config = {
    host: process.env.HOST || '',
    port: process.env.PORT || 5000,
    nodeEnv: process.env.NODE_ENV || '',
    FRONTEND_URL: process.env.FRONTEND_URL || '',
    
    redisHost: process.env.REDIS_HOST || 'redis',
    redisPort: process.env.REDIS_PORT || '6379',
    redisPassWord: process.env.REDIS_PASSWORD || '',
    redisServerName: process.env.REDIS_SERVER_NAME || '',

    queueConcurrency: process.env.ORDER_QUEUE_CONCURRENCY || '5',
    queueRetryAttempts: process.env.ORDER_QUEUE_RETRY_ATTEMPTS || '5',

    ABLY_API_KEY: process.env.ABLY_API_KEY || '',

    GCP_PROJECT_ID: process.env.GCP_PROJECT_ID || '',
    KYC_DOCUMENTS_BUCKET: process.env.KYC_DOCUMENTS_BUCKET || '',

    NUVION_BASE_URL: process.env.NUVION_BASE_URL || '',
    NUVION_API_KEY: process.env.NUVION_API_KEY || '',
    NUVION_WEBHOOK_SECRET: process.env.NUVION_WEBHOOK_SECRET || '',
    NUVION_ENTITY_ID: process.env.NUVION_ENTITY_ID || '',

    CONTRO_ENV: process.env.CONTRO_ENV || 'sandbox',
    CONTRO_API_KEY: process.env.CONTRO_API_KEY || '',
    CONTRO_WEBHOOK_SECRET: process.env.CONTRO_WEBHOOK_SECRET || '',

    DIDIT_API_KEY: process.env.DIDIT_API_KEY || '',
    DIDIT_WEBHOOK_SECRET: process.env.DIDIT_WEBHOOK_SECRET || '',
    // DIDIT_WORKFLOW_ID: process.env.DIDIT_WORKFLOW_ID || '',

    OFFRAMP_SETTLEMENT_BANK_CODE: process.env.OFFRAMP_SETTLEMENT_BANK_CODE || '035',
    OFFRAMP_SETTLEMENT_ACCOUNT_NUMBER: process.env.OFFRAMP_SETTLEMENT_ACCOUNT_NUMBER || '9810274582',
    OFFRAMP_MIN_USD: process.env.OFFRAMP_MIN_USD ?? '5',
    OFFRAMP_SETTLEMENT_HOLDER_FIRST_NAME: process.env.OFFRAMP_SETTLEMENT_HOLDER_FIRST_NAME || 'QOREPAY/ANAFUWE',
    OFFRAMP_SETTLEMENT_HOLDER_LAST_NAME:  process.env.OFFRAMP_SETTLEMENT_HOLDER_LAST_NAME || 'CALEB',
    OFFRAMP_SETTLEMENT_HOLDER_EMAIL: process.env.OFFRAMP_SETTLEMENT_HOLDER_EMAIL || 'vyreafrica@gmail.com',

    DIDIT_IDENTITY_WORKFLOW_ID: process.env.DIDIT_IDENTITY_WORKFLOW_ID ?? 'ba34438d-1a87-4ab5-86c7-f7cee1b11ebf',
    DIDIT_ADDRESS_WORKFLOW_ID: process.env.DIDIT_ADDRESS_WORKFLOW_ID ?? 'db5f01ff-37b9-49dc-8fba-7bdf55087ad6',

    dialect: process.env.DB_DIALECT || 'postgres',
    dbCreds: {
        username: process.env.DB_USER,
        password: process.env.DB_PASSWORD,
        dialect: process.env.DB_DIALECT,
        host: process.env.DB_HOST,
        db: process.env.DB,
    },
    defaultPhotoUrl: 'https://firebasestorage.googleapis.com/v0/b/qaya-a252a.appspot.com/o/images%2FAvatar%20%5B1.0%5D%20(1).png?alt=media&token=0260df3d-de90-4559-8be4-feeffabd17e9',
    defaultOrganisationUrl: 'https://firebasestorage.googleapis.com/v0/b/qaya-a252a.appspot.com/o/Empty%20(1).png?alt=media&token=8ad9b6d2-6f11-4def-8921-2c13245f686b',

    jwt: {
        secret: process.env.JWT_SECRET || '',
        expiry: process.env.JWT_EXPIRY || '',
    },

    clerk: {
        jwtPublicKey: process.env.clerk_JWT_PUBLICKEY || '',
        PEM_PUBLICKEY: process.env.PEM_PUBLICKEY || '',
        SIGNING_SECRET: process.env.CLERK_WEBHOOK_SIGNING_SECRET || ''
    },

    refreshJwt: {
        secret: process.env.JWT_REFRESH_SECRET || '',
        expiry: process.env.JWT_REFRESH_EXPIRY || '',
    },
    smtp: {
        host: process.env.SMTP_HOST || '',
        port: process.env.SMTP_PORT || 587,
        secure: process.env.SMTP_SECURE,
        auth: {
            user: process.env.SMTP_USER || '',
            pass: process.env.SMTP_PASSWORD || '',
            from: process.env.SMTP_FROM || '',
        },
    },
    accessCookieAge: 1000 * 60 * 15, //expire in 15 mins
    refreshCookieAge: 1000 * 60 * 60 * 24, //expire in 24 hours
    device: {
        web: 'web',
        mobile: 'mobile',
    },
    urls: {
        userDashboard: process.env.Dashboard_URL || 'http://localhost:3000',
        // adminDashboard: process.env.ADMIN_DASHBOARD_URL,

        naira_Img: process.env.naira_Img || 'https://firebasestorage.googleapis.com/v0/b/vyre-a6527.appspot.com/o/naira.png?alt=media&token=ba63da45-5f49-4f1a-83cb-9a9edb76c845',
        dollar_Img: process.env.dollar_Img || 'https://firebasestorage.googleapis.com/v0/b/vyre-a6527.appspot.com/o/dollar.png?alt=media&token=37a66d45-cd5f-489b-ae06-26c2fa1fc42b',
        bitcoin_Img: process.env.bitcoin_Img || 'https://firebasestorage.googleapis.com/v0/b/vyre-a6527.appspot.com/o/bitcoin.svg?alt=media&token=5b0a8d19-4b76-4ca9-abde-2a299b1a6998',
        ethereum_Img: process.env.ethereum_Img || 'https://firebasestorage.googleapis.com/v0/b/vyre-a6527.appspot.com/o/ethereum2.png?alt=media&token=c083d145-d7b9-4bfd-a100-2c7d5266cdcd',
        tron_Img: process.env.tron_Img || 'https://firebasestorage.googleapis.com/v0/b/vyre-a6527.appspot.com/o/tron.png?alt=media&token=e8df6d78-b716-4a35-94ee-def32c78ab25',
        litecoin_Img: process.env.litecoin_Img || 'https://firebasestorage.googleapis.com/v0/b/vyre-a6527.appspot.com/o/litecoin.svg?alt=media&token=c7312a44-2640-400f-b268-f379badf7955',
        ripple_Img: process.env.ripple_Img || 'https://firebasestorage.googleapis.com/v0/b/vyre-a6527.appspot.com/o/ripple.png?alt=media&token=8ccd5926-0ff1-4284-8466-0eeef9bff3cd',
        usdt_eth_Img: process.env.usdt_eth_Img || 'https://firebasestorage.googleapis.com/v0/b/vyre-a6527.appspot.com/o/tether%20(1).png?alt=media&token=c4661dcf-2cf4-4a30-ab80-48f8259bd06c',
        usdt_tron_Img: process.env.usdt_tron_Img || 'https://firebasestorage.googleapis.com/v0/b/vyre-a6527.appspot.com/o/tether%20(1).png?alt=media&token=c4661dcf-2cf4-4a30-ab80-48f8259bd06c',

        usdc_Img: process.env.usdc_Img || 'https://firebasestorage.googleapis.com/v0/b/vyre-a6527.appspot.com/o/usdc.png?alt=media&token=081f1646-7728-4adc-9aab-73ca1a55928f',
        bnb_Img: process.env.bnb_Img || 'https://firebasestorage.googleapis.com/v0/b/vyre-a6527.appspot.com/o/binance.png?alt=media&token=08d89c33-d0df-41ae-956b-d95b7bb61c2c',
    },
    fern: {
        Key: process.env.FERN_KEY || '',
        Secret: process.env.FERN_WEBHOOK_SECRET || ''
    },
    paystack: {
        secretKey: process.env.PAYSTACK_SECRET || ''
    },
    flutterwave: {
        FLW_PUBLIC_KEY: process.env.FLW_PUBLIC_KEY,
        FLW_SECRET_KEY: process.env.FLW_SECRET_KEY
    },

    apns: {
        keyId: process.env.APNS_KEY_ID || '',
        teamId: process.env.APNS_TEAM_ID || '',
        keyContent: process.env.APNS_KEY_CONTENT || '',
        bundleId: 'africa.vyre.app',
        production: process.env.APNS_PRODUCTION === 'true',
    },

    payshiga:{
        PAYSHIGA_BASE_URL: process.env.PAYSHIGA_BASE_URL || 'https://api.payshiga.com',
        PAYSHIGA_SECRET_KEY: process.env.PAYSHIGA_SECRET_KEY || '',
        PAYSHIGA_WEBHOOK_SECRET: process.env.PAYSHIGA_WEBHOOK_SECRET || '',
    },

    kora:{
        KORA_BASE_URL: process.env.KORA_BASE_URL || 'https://api.korapay.com/merchant',
        KORA_SECRET_KEY: process.env.KORA_SECRET_KEY || '',
        KORA_PUBLIC_KEY: process.env.KORA_PUBLIC_KEY || '',
        KORA_WEBHOOK_SECRET: process.env.KORA_WEBHOOK_SECRET || '',


        KORA_MAX_ACTIVE_CARDS: process.env.KORA_MAX_ACTIVE_CARDS || '100',
        KORA_SUSPEND_ACTION: process.env.KORA_SUSPEND_ACTION || 'deactivate',
        KORA_STATUS_PATH: process.env.KORA_STATUS_PATH || '/api/i',

        MAX_CARDS_PER_USER: process.env.MAX_CARDS_PER_USER,
        DIDIT_IMAGE_HOSTS:  process.env.DIDIT_IMAGE_HOSTS || 'service-didit-verification-production-a1c5f9b8.s3.amazonaws.com',

        KORA_MAX_IMAGE_DOWNLOAD_BYTES: process.env.KORA_MAX_IMAGE_DOWNLOAD_BYTES || '12000000',
        KORA_MAX_IMAGE_BASE64_BYTES: process.env.KORA_MAX_IMAGE_BASE64_BYTES || '1500000',
    },

    payout:{
        PAYOUT_DISABLED: process.env.PAYOUT_DISABLED || '',
        PAYOUT_ROUTE_OVERRIDES: process.env.PAYOUT_ROUTE_OVERRIDES || '',
        /**
         * The smallest transfer accepted, in USD. Default $20.00.
         *
         * Overridable so a dev environment can test with real money without
         * $20 a go. It is CLAMPED in pricing.config to Kora's conversion
         * floor, which is $1.00 — measured 13 Dec, 1.00 returns a rate and
         * 0.99 is refused. (This comment said "at or below USD 2" for a day,
         * from a figure the live API does not reproduce.)
         */
        MIN_SEND_AMOUNT_USD: process.env.MIN_SEND_AMOUNT_USD || '20.00',

        /**
         * The email address put on a provider's payout payload.
         *
         * Kora requires customer.email on disburse and Nuvion requires a
         * recipient email, and this is VYRE'S address, deliberately — never
         * the recipient's. A guessed john.smith@gmail.com can be a real
         * stranger's inbox receiving another person's payment notifications.
         * One variable so there is a single answer to "where does provider
         * mail go".
         *
         * `{id}` is substituted per caller: the Nuvion path inserts the
         * beneficiary id for uniqueness, the Kora payout path inserts the
         * literal "payout".
         *
         * The default is a ROLE ADDRESS ON A DOMAIN WE CONTROL. That is the
         * only kind of value safe to default to here: it is never wrong, it
         * survives staff changes, and it is not anyone's personal inbox. A
         * personal address was considered and rejected — provider mail about
         * customer payouts should not sit behind one person's account.
         *
         * The trade accepted by having a default at all: a new environment
         * that forgets this variable now sends quietly to payouts@ instead of
         * refusing. Before this, unset meant payouts failed with "Payouts are
         * not fully configured" — which is exactly what happened on the first
         * live attempt, in the worker, after the hold was placed. Mailing a
         * controlled address beats failing a payout after taking the money.
         *
         * ⚠ The domain must actually accept mail at this address, or the
         * provider's notifications bounce. Plus-addressing (payouts+x@) has
         * to be supported by whatever serves MX for vyre.africa.
         */
        VYRE_PLACEHOLDER_EMAIL:
            process.env.VYRE_PLACEHOLDER_EMAIL || 'payouts+{id}@vyre.africa',
    },

    providers: {
        CARD_PROVIDER: process.env.CARD_PROVIDER || 'kora',
    },


    Admin_Id: process.env.Admin_Id || '',
    defaultCurrency: process.env.DEFAULT_CURRENCY || 'NGN',
    termiiBaseUrl: process.env.TERMII_BASE_URL || 'https://v3.api.termii.com',
    termiiLiveKey: process.env.TERMII_LIVE_KEY || '',

    defaultPassword: process.env.DEFAULT_PASSWORD || 'defaultPassword123',

    QOREPAY_BEARER_TOKEN: process.env.QOREPAY_BEARER_TOKEN,
    QOREPAY_BRAND_ID: process.env.QOREPAY_BRAND_ID,
    QOREPAY_PUBLIC_KEY: process.env.QOREPAY_PUBLIC_KEY,
    QOREPAY_S2S_TOKEN: process.env.QOREPAY_S2S_TOKEN,
    QOREPAY_WEBHOOK_SECRET: process.env.QOREPAY_WEBHOOK_SECRET,

    TATUM_TEST_KEY: process.env.TATUM_TEST_KEY,
    TATUM_LIVE_KEY: process.env.TATUM_LIVE_KEY,
    HMACSECRET: process.env.HMACSECRET,

    BTC_XPUB: process.env.BTC_XPUB,
    BTC_MNEMONIC: process.env.BTC_MNEMONIC,

    ETH_XPUB: process.env.ETH_XPUB,
    ETH_MNEMONIC: process.env.ETH_MNEMONIC,

    // USDT_ETH_XPUB: process.env.USDT_ETH_XPUB,
    // USDT_ETH_MNEMONIC: process.env.USDT_ETH_MNEMONIC,

    LTC_XPUB: process.env.LTC_XPUB,
    LTC_MNEMONIC: process.env.LTC_MNEMONIC,

    TRON_XPUB: process.env.TRON_XPUB,
    TRON_MNEMONIC: process.env.TRON_MNEMONIC,

    // USDT_TRON_XPUB: process.env.USDT_TRON_XPUB,
    // USDT_TRON_MNEMONIC: process.env.USDT_TRON_MNEMONIC,

    // USDC_ETH_XPUB: process.env.USDC_ETH_XPUB,
    // USDC_ETH_MNEMONIC: process.env.USDC_ETH_MNEMONIC,

    BNB_ADDRESS: process.env.BNB_ADDRESS,
    BNB_KEY: process.env.BNB_KEY,

    XRP_ADDRESS: process.env.XRP_ADDRESS,
    XRP_SECRET: process.env.XRP_SECRET,

    SOL_ADDRESS: process.env.SOL_ADDRESS,

    USDC: {
        ETH_XPUB: process.env.USDC_ETH_XPUB,
        ETH_MNEMONIC: process.env.USDC_ETH_MNEMONIC,

        POLYGON_XPUB: process.env.USDC_MATIC_XPUB,
        POLYGON_MNEMONIC: process.env.USDC_MATIC_MNEMONIC,

        BASE_XPUB: process.env.USDC_BASE_XPUB,
        BASE_MNEMONIC: process.env.USDC_BASE_MNEMONIC,

        ARBITRUM_XPUB: process.env.USDC_ARB_XPUB,
        ARBITRUM_MNEMONIC: process.env.USDC_ARB_MNEMONIC,

        OPTIMISM_XPUB: process.env.USDC_OP_XPUB,
        OPTIMISM_MNEMONIC: process.env.USDC_OP_MNEMONIC,

        BSC_XPUB: process.env.USDC_BSC_XPUB,
        BSC_MNEMONIC: process.env.USDC_BSC_MNEMONIC,


    },
    USDT:{
        ETH_XPUB: process.env.USDT_ETH_XPUB,
        ETH_MNEMONIC: process.env.USDT_ETH_MNEMONIC,

        TRON_XPUB: process.env.USDT_TRON_XPUB,
        TRON_MNEMONIC: process.env.USDT_TRON_MNEMONIC,

        POLYGON_XPUB: process.env.USDT_MATIC_XPUB,
        POLYGON_MNEMONIC: process.env.USDT_MATIC_MNEMONIC,

        BASE_XPUB: process.env.USDT_BASE_XPUB,
        BASE_MNEMONIC: process.env.USDT_BASE_MNEMONIC,

        ARBITRUM_XPUB: process.env.USDT_ARB_XPUB,
        ARBITRUM_MNEMONIC: process.env.USDT_ARB_MNEMONIC,

        OPTIMISM_XPUB: process.env.USDT_OP_XPUB,
        OPTIMISM_MNEMONIC: process.env.USDT_OP_MNEMONIC,

        BSC_XPUB: process.env.USDT_BSC_XPUB,
        BSC_MNEMONIC: process.env.USDT_BSC_MNEMONIC,

    }

    
};

export default config;
