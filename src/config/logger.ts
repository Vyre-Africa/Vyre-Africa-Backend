import winston from 'winston';
import { TransformableInfo } from 'logform';
import config from '../config/env.config';
import { formatMeta } from './log-meta';


/**
 * Print the message AND the metadata.
 *
 * It printed only the message. Every `logger.error('...', { error })` in the
 * codebase therefore threw its error away: on 2026-12-28 eleven admin wallets
 * failed to provision and the log said `Failed to create USDC wallet on BASE`
 * eleven times, with no cause, no status and no provider message. The
 * diagnosis was passed in and discarded one function call later.
 *
 * formatMeta does the dangerous part — see the long note there. In short, a
 * plain JSON.stringify would have printed `{}` for every Error, thrown on
 * every axios error, and written the Tatum API key into the log file.
 */
const logFormat = winston.format.printf((info: TransformableInfo) => {
    const { timestamp, level, message, stack, ...meta } = info as
        Record<string, unknown> & { timestamp?: string; level: string; message: unknown };

    return `${timestamp} [${level}] ${message}${formatMeta(meta)}${
      stack ? `\n${stack}` : ''
    }`;
  });
  
  // Create logger instance
  const logger = winston.createLogger({
    level: config.nodeEnv === 'production' ? 'info' : 'debug',
    format: winston.format.combine(
      winston.format.timestamp({ format: 'YYYY-MM-DD HH:mm:ss' }),
      winston.format.errors({ stack: true }),
      winston.format.splat(),
      logFormat
    ),
    transports: [
      new winston.transports.Console(),
      new winston.transports.File({ 
        filename: 'logs/error.log', 
        level: 'error' 
      }),
      new winston.transports.File({ 
        filename: 'logs/combined.log' 
      })
    ],
    exceptionHandlers: [
      new winston.transports.File({ 
        filename: 'logs/exceptions.log' 
      })
    ]
  });
  
  // Handle uncaught promise rejections
  process.on('unhandledRejection', (ex) => {
    logger.error('UNHANDLED REJECTION:', ex);
  });
  
  export default logger;