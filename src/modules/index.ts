import type { FastifyInstance } from 'fastify';
import { authRoutes } from './auth/auth.routes';
import { generateRoutes } from './generate/generate.routes';
import { healthRoutes } from './health/health.routes';
import { scheduleRoutes } from './schedule/schedule.routes';
import { youtubeIntegrationRoutes } from './youtube/youtube.routes';
import { videoRoutes } from './videos/video.routes';

export async function registerRoutes(app: FastifyInstance): Promise<void> {
  await app.register(authRoutes, { prefix: '/auth' });
  await app.register(healthRoutes);

  await app.register(youtubeIntegrationRoutes, { prefix: '/integrations/youtube' });

  await app.register(
    async (scope) => {
      scope.addHook('preValidation', scope.authenticate);
      await scope.register(generateRoutes);
    },
    { prefix: '/generate' },
  );

  await app.register(
    async (scope) => {
      scope.addHook('preValidation', scope.authenticate);
      await scope.register(scheduleRoutes);
    },
    { prefix: '/schedule' },
  );

  await app.register(videoRoutes, { prefix: '/videos' });
}
