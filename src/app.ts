import express from 'express';
import dotenv from 'dotenv';
import cors from 'cors';
import bodyParser from 'body-parser';
import compression from 'compression';
import cookieParser from 'cookie-parser';
import morgan from 'morgan';
import swaggerUi from 'swagger-ui-express';
import swaggerDocument from '../swagger-output.json';
const app = express();

import { initializeAdmin } from './config/firebaseConfig.js';
import { registerPayoutProviders } from './payouts/register';
import { router } from './routes';
import { apiLimiter } from './middleware/rateLimiter';

dotenv.config();

/**
 * ── Trust exactly ONE proxy ───────────────────────────────────────────
 *
 * Without this, `req.ip` is whatever spoke to Express last — behind Cloud
 * Run that is Google's front end, identically, on every request. Three
 * things quietly depended on an IP that was always the same value:
 *
 *   · every rate limiter's IP fallback, so unauthenticated callers shared
 *     ONE bucket. Mounting authLimiter in that state would have meant five
 *     failed logins from anyone locking out everyone.
 *   · the transaction PIN audit log (transactionPin.ts:40), which has been
 *     recording the load balancer for every attempt ever made.
 *   · any future IP allowlist, which would have matched all or nothing.
 *
 * `1`, NOT `true`. Trusting every hop means trusting whatever the client
 * puts in X-Forwarded-For, which hands an attacker control of the very key
 * the limiter rations by — a fresh "IP" per request and no limit at all.
 * One hop is the number Cloud Run actually puts in front of this.
 */
app.set('trust proxy', 1);

const corsOptions = {
    origin: [
      'http://localhost:3000',
      'http://localhost:3001',
      'https://app.vyre.africa',
      'https://vyre.africa',
      'https://p2p.vyre.africa',
      'https://payments.vyre.africa',
      'https://swap.vyre.africa',
      'https://api-dev.vyre.africa',
      'https://ideal-hedgehog-13788.upstash.io',
      'https://vyre-backend-production-472864161605.europe-west1.run.app'
    ],
    methods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS'],
    allowedHeaders: [
      'Origin',
      'X-Requested-With',
      'Content-Type',
      'Accept',
      'Authorization'
    ],
    credentials: true,
    optionsSuccessStatus: 200 // For legacy browsers
};

app.use(cors(corsOptions));

// FOR WEBHOOK handler
app.use('/api/v1/webhook/fern', express.raw({ type: 'application/json', limit: '10mb' }));
app.use('/api/v1/webhook/clerk', express.raw({ type: 'application/json', limit: '10mb' }));
app.use('/api/v1/webhook/qorepay', express.raw({ type: 'application/json', limit: '10mb' }));
app.use('/api/v1/webhook/tatum', express.raw({ type: 'application/json', limit: '10mb' }));
// app.use('/api/v1/webhook/contro', express.raw({ type: 'application/json', limit: '10mb' }));
app.use('/api/v1/webhook/didit', express.raw({ type: 'application/json', limit: '10mb' }));
app.use('/api/v1/webhook/ramp', express.raw({ type: 'application/json', limit: '10mb' }));
app.use('/api/v1/webhook/cards', express.raw({ type: '*/*', limit: '10mb' }));

app.use(express.json({ limit: '10mb' }));
app.use(bodyParser.urlencoded({ extended: true }));
app.get('/', (req, res) => res.send('Vyre Backend!'));

// initializeAdmin();

app.use(compression());
app.use(morgan('dev'));
app.use(cookieParser());

// app.use(function (req, res, next) {
//     res.header(
//         'Access-Control-Allow-Headers',
//         'Origin, X-Requested-With, Content-Type, Accept',
//     );
//     res.header('Access-Control-Allow-Origin', '*');
//     next();
// });



// ── Payout providers ──────────────────────────────────────────────────
//
// Module scope, not inside server.listen: app.ts is imported by server.ts
// in both the API and the worker role, so one call covers both. Idempotent,
// so a repeated import is harmless.
//
// Without it the registry is empty and EVERY corridor resolves UNKNOWN —
// providerFor() throws PROVIDER_PATH on the first quote with the message
// "Check that registerPayoutProviders() runs at startup."
registerPayoutProviders();

/**
 * A ceiling on everything, except the webhooks.
 *
 * apiLimiter was written, given a Redis store, and mounted nowhere — so no
 * endpoint without its own limiter had any ceiling at all.
 *
 * Webhooks are excluded deliberately. They are already authenticated by
 * HMAC over the raw body, which is a stronger control than counting
 * requests, and a provider retrying a burst after an outage is exactly the
 * traffic a limiter would throttle — turning their recovery into our
 * missed deposits. Tatum retries for 72 hours; Kora the same.
 */
app.use('/api/v1', (req, res, next) =>
    req.path.startsWith('/webhook') ? next() : apiLimiter(req, res, next));

app.use('/api/v1', router);
app.use('/api/docs', swaggerUi.serve, swaggerUi.setup(swaggerDocument));

export default app;
