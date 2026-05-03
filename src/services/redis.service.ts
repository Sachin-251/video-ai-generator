import Redis from 'ioredis';
import { env } from '../config/env';

let shared: Redis | null = null;

/**
 * Redis client for app-level use (cache, sessions, etc.).
 * BullMQ uses separate connections via {@link ../queues/connection}.
 */
export function getRedis(): Redis {
  if (!shared) {
    shared = new Redis({
      host: env.REDIS_HOST,
      port: env.REDIS_PORT,
      maxRetriesPerRequest: null,
    });
  }
  return shared;
}

export async function disconnectRedis(): Promise<void> {
  if (shared) {
    await shared.quit();
    shared = null;
  }
}
