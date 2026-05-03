import { randomUUID } from 'node:crypto';
import Fastify, { type FastifyError, type FastifyInstance } from 'fastify';
import jwt from '@fastify/jwt';
import rateLimit from '@fastify/rate-limit';
import { authenticateRequest } from './auth/authenticate';
import { env } from './config/env';
import { createWinstonLogger } from './logging/logger';
import { fastifyLoggerFromWinston } from './logging/fastify-winston';
import { registerRoutes } from './modules';
import { captureException } from './observability/sentry';

const winstonLog = createWinstonLogger(env.LOG_LEVEL);

export async function buildApp(): Promise<FastifyInstance> {
  const app = Fastify({
    logger: fastifyLoggerFromWinston(winstonLog),
    trustProxy: true,
    requestIdHeader: 'x-request-id',
    genReqId: () => randomUUID(),
  });

  await app.register(rateLimit, {
    global: true,
    max: env.RATE_LIMIT_MAX,
    timeWindow: env.RATE_LIMIT_WINDOW_MS,
    skipOnError: true,
    keyGenerator: (req) => {
      const xf = req.headers['x-forwarded-for'];
      if (typeof xf === 'string' && xf.length > 0) {
        return xf.split(',')[0]!.trim();
      }
      return req.socket.remoteAddress ?? 'local';
    },
    allowList: (req) =>
      req.url === '/health' ||
      req.url.startsWith('/health?') ||
      req.url.startsWith('/integrations/youtube/oauth2/callback'),
  });

  await app.register(jwt, {
    secret: env.JWT_SECRET,
    sign: { expiresIn: env.JWT_EXPIRES_IN },
  });

  app.decorate('authenticate', authenticateRequest);

  app.setErrorHandler((error: FastifyError, request, reply) => {
    winstonLog.error({
      err: error,
      reqId: request.id,
      url: request.url,
      msg: error.message,
    });

    if (error.validation) {
      return reply.code(400).send({
        error: 'Validation failed',
        details: error.validation,
      });
    }

    const status =
      typeof error.statusCode === 'number' && error.statusCode >= 400 ? error.statusCode : 500;

    if (status >= 500) {
      captureException(error);
      return reply.code(status).send({ error: 'Internal Server Error' });
    }

    return reply.code(status).send({
      error: error.message || 'Request failed',
    });
  });

  await registerRoutes(app);

  return app;
}
