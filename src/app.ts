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

dotenv.config();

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

app.use('/api/v1', router);
app.use('/api/docs', swaggerUi.serve, swaggerUi.setup(swaggerDocument));

export default app;
