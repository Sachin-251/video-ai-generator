import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from 'fastify';
import { VideoLanguage } from '@prisma/client';
import { prisma } from '../../services/prisma.service';
import { assertGenerationQuotaAllows } from '../../services/limits.service';
import { createMultipleVideoPipelineJobs } from '../../services/video-pipeline.service';
import { requireAuthenticatedUserId } from '../../utils/request-user';

const GENERATE_BATCH = 5;

const VIDEO_LANGUAGE_VALUES = new Set<string>(Object.values(VideoLanguage));

function coerceVideoLanguage(raw: unknown): VideoLanguage {
  if (raw === undefined || raw === null || raw === '') {
    return VideoLanguage.hinglish;
  }
  if (typeof raw !== 'string') {
    throw new Error('language must be a string');
  }
  const v = raw.trim();
  if (!VIDEO_LANGUAGE_VALUES.has(v)) {
    throw new Error('language must be one of: hi, hinglish, en');
  }
  return v as VideoLanguage;
}

export const generateRoutes: FastifyPluginAsync = async (app) => {
  app.post(
    '/',
    {
      schema: {
        description: `Creates ${GENERATE_BATCH} video pipeline jobs for the given niche (JWT Bearer). Optional language sets script, TTS voice, and caption script.`,
        tags: ['generate'],
        body: {
          type: 'object',
          required: ['niche'],
          properties: {
            niche: { type: 'string', minLength: 1, maxLength: 500 },
            language: {
              type: 'string',
              enum: ['hi', 'hinglish', 'en'],
              description: 'Script & narration language: Hindi (Devanagari), Hinglish, or English.',
            },
          },
        },
      },
    },
    async (req: FastifyRequest, reply: FastifyReply) => {
      const userId = requireAuthenticatedUserId(req);

      const body = req.body as { niche: string; language?: string };

      let language: VideoLanguage;
      try {
        language = coerceVideoLanguage(body.language);
      } catch (e) {
        const msg = e instanceof Error ? e.message : 'Invalid language';
        return reply.code(400).send({ error: msg });
      }

      const niche = body.niche.trim();
      if (!niche) {
        return reply.code(400).send({ error: 'niche must not be empty after trimming' });
      }

      const user = await prisma.user.findUnique({ where: { id: userId }, select: { id: true } });
      if (!user) {
        return reply.code(404).send({ error: 'User not found' });
      }

      try {
        await assertGenerationQuotaAllows(userId, GENERATE_BATCH);
      } catch (e) {
        const msg = e instanceof Error ? e.message : 'Daily quota exceeded';
        return reply.code(429).send({ error: msg });
      }

      try {
        const videos = await createMultipleVideoPipelineJobs(niche, userId, GENERATE_BATCH, language);
        return reply.code(201).send({
          created: videos.length,
          niche,
          language,
          videos: videos.map((v) => ({
            id: v.id,
            topic: v.topic,
            language: v.language,
            status: v.status,
          })),
        });
      } catch (e) {
        const msg = e instanceof Error ? e.message : 'Generation failed';
        return reply.code(500).send({ error: msg });
      }
    },
  );
};
