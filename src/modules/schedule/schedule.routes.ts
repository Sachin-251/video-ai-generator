import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from 'fastify';
import { prisma } from '../../services/prisma.service';
import { scheduleVideoPublish } from '../../services/scheduler.service';
import { requireAuthenticatedUserId } from '../../utils/request-user';

export const scheduleRoutes: FastifyPluginAsync = async (app) => {
  app.post(
    '/',
    {
      schema: {
        description:
          'Sets publishAt and enqueues a BullMQ delayed publish job (JWT must own the video).',
        tags: ['schedule'],
        body: {
          type: 'object',
          required: ['videoId', 'publishAt'],
          properties: {
            videoId: { type: 'string', minLength: 1, maxLength: 128 },
            publishAt: { type: 'string', minLength: 1, maxLength: 80 },
          },
        },
      },
    },
    async (req: FastifyRequest<{ Body: { videoId: string; publishAt: string } }>, reply: FastifyReply) => {
      const userId = requireAuthenticatedUserId(req);

      const vid = req.body.videoId.trim();
      if (!vid) {
        return reply.code(400).send({ error: 'videoId must not be empty' });
      }

      const publishAt = new Date(req.body.publishAt.trim());
      if (Number.isNaN(publishAt.getTime())) {
        return reply
          .code(400)
          .send({ error: 'publishAt must be a valid ISO 8601 datetime string (e.g. 2026-05-03T15:00:00.000Z)' });
      }

      const video = await prisma.video.findUnique({
        where: { id: vid },
        select: { id: true, userId: true },
      });

      if (!video) {
        return reply.code(404).send({ error: 'Video not found' });
      }

      if (video.userId !== userId) {
        return reply.code(403).send({ error: 'You do not have access to this video' });
      }

      try {
        await scheduleVideoPublish(video.id, publishAt);
        return reply.send({
          ok: true,
          videoId: video.id,
          publishAt: publishAt.toISOString(),
        });
      } catch (e) {
        const msg = e instanceof Error ? e.message : 'Scheduling failed';
        return reply.code(400).send({ error: msg });
      }
    },
  );
};
