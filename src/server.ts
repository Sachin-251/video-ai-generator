import './config/env';
import { buildApp } from './app';
import { env } from './config/env';
import { disconnectPrisma } from './services/prisma.service';
import { disconnectRedis } from './services/redis.service';
import { flushSentry, initSentry } from './observability/sentry';

initSentry({
  dsn: env.SENTRY_DSN,
  environment: env.NODE_ENV,
  tracesSampleRate: env.SENTRY_TRACES_SAMPLE_RATE,
});

async function main(): Promise<void> {
  const app = await buildApp();

  await app.listen({ port: env.PORT, host: env.HOST });
  app.log.info(`Listening on http://${env.HOST}:${env.PORT}`);

  const shutdown = async (signal: string): Promise<void> => {
    app.log.info({ signal }, 'Shutting down');
    await app.close();
    await disconnectRedis();
    await disconnectPrisma();
    await flushSentry();
    process.exit(0);
  };

  process.once('SIGINT', () => void shutdown('SIGINT'));
  process.once('SIGTERM', () => void shutdown('SIGTERM'));
}

main().catch(async (err) => {
  console.error(err);
  await flushSentry();
  process.exit(1);
});
