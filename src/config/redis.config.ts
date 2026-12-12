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
  // Returning null tells ioredis to stop reconnecting PERMANENTLY, so this
  // gives up after ~7.5s (500+1000+1500+2000+2500) and the connection stays
  // in `end` even once Redis is reachable again. Measured on ioredis 5.11.1
  // with these options: after a 12s outage, PING still failed with
  // "Connection is closed", and the process did NOT exit — so a supervisor
  // sees a healthy app that cannot reach Redis.
  //
  // Kept deliberately. Unbounded retry was tried and reverted: on a host with
  // no route to Redis (Cloud Run, egress not allowlisted) it loops forever and
  // logs every failure, which floods Cloud Logging and buries real errors.
  // Giving up is quiet, and quiet is what was wanted here.
  //
  // What this leaves open: queue.add() has nowhere to go once the connection
  // is dead, so a webhook can be verified, answered 200, and its settlement
  // job never created. If that needs closing later, the fix is not this
  // function — it is exiting on 'end' so the supervisor restarts the process.
  retryStrategy: (times: number) => {
        if (times > 5) return null;
        return Math.min(times * 500, 3000);
  },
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