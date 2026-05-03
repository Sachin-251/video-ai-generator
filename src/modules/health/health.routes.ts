import type { FastifyPluginAsync } from 'fastify';
import { HEALTH_ROUTE_PATH } from '../../config/constants';

export const healthRoutes: FastifyPluginAsync = async (app) => {
  app.get(
    HEALTH_ROUTE_PATH,
    {
      schema: {
        description: 'Liveness/readiness probe',
        tags: ['health'],
        response: {
          200: {
            type: 'object',
            properties: {
              status: { type: 'string' },
              timestamp: { type: 'string', format: 'date-time' },
            },
          },
        },
      },
    },
    async () => ({
      status: 'ok',
      timestamp: new Date().toISOString(),
    }),
  );
};
