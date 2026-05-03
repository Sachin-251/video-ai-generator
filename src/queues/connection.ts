import type { RedisOptions } from 'ioredis';
import { env } from '../config/env';

/**
 * Connection options for BullMQ Queue / Worker instances.
 */
export function getBullMqConnection(): RedisOptions {
  return {
    host: env.REDIS_HOST,
    port: env.REDIS_PORT,
    maxRetriesPerRequest: null,
  };
}
