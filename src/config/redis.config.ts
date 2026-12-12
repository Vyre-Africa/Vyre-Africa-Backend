import { Worker } from 'bullmq';
import IORedis from 'ioredis';
import logger from '../config/logger';
import eventService from '../services/event.service';
import config from '../config/env.config';
// import { Redis } from '@upstash/redis';

const connection = new IORedis({
  host: config.redisHost,
  port: 6379,
  password: config.redisPassWord,
  lazyConnect: false,
  connectTimeout: 30000,
  keepAlive: 50000,
//   username: "default",
  tls: {
    servername: config.redisServerName, // IMPORTANT: SNI for TLS
  },
  // ── Reconnect policy ──────────────────────────────────────────────
  //
  // Unbounded, capped at 5s between attempts. NEVER return a non-number
  // here: returning null tells ioredis to abandon reconnection PERMANENTLY.
  //
  // This used to `return null` after 5 attempts — a budget of roughly 7.5s
  // (500 + 1000 + 1500 + 2000 + 2500). Measured against ioredis 5.11.1 with
  // these exact options: a 12s outage moved the connection to `end`, and it
  // stayed in `end` after Redis came back — PING still failed with
  // "Connection is closed". The process did NOT exit, so a supervisor sees a
  // healthy app. The failure mode is a server that still answers HTTP but
  // cannot reach Redis: queue.add() has nowhere to go, so a Kora webhook is
  // verified, answered 200, and the settlement job silently never exists.
  //
  // Trade-off, deliberately accepted: with enableOfflineQueue:true and
  // maxRetriesPerRequest:null below, commands issued during an outage WAIT
  // rather than erroring. Previously they waited ~7.5s then all rejected;
  // now they wait as long as the outage lasts. That is correct for BullMQ
  // (a job must not be dropped) and it means an HTTP request touching the
  // rate limiter hangs during an outage instead of returning a 500.
  retryStrategy: (times: number) => Math.min(times * 500, 5000),
//   tls: {}, // Required for Upstash
  reconnectOnError: (err) => {
        const targetErrors = [
            'ETIMEDOUT',
            'ECONNRESET', 
            'ECONNREFUSED',
            'Connection is closed',  // ← add this
            'Stream isn\'t writeable'
        ];
        return targetErrors.some(e => err.message.includes(e));
  },
  // maxRetriesPerRequest: 3,
  enableOfflineQueue: true,
  maxRetriesPerRequest: null,
  family: 4
});

connection.on('error', (err) => {
    console.error('Redis connection error:', err.message);
});

connection.on('close', () => {
    console.warn('Redis connection closed — reconnecting...');
});

connection.on('reconnecting', () => {
    console.log('Redis reconnecting...');
});

connection.on('ready', () => {
    console.log('Redis connection ready');
});



export default connection;