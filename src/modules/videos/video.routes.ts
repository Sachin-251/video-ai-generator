import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from 'fastify';
import { createReadStream } from 'node:fs';
import { Readable } from 'node:stream';
import { env } from '../../config/env';
import {
  buildAbsoluteDownloadUrl,
  loadVideoExportPayload,
  resolveExportDownloadSource,
  resolvePublicBaseUrl,
} from '../../services/video-export.service';
import {
  decodeVideoExportDownloadToken,
  encodeVideoExportDownloadToken,
  isVideoExportSigningConfigured,
} from '../../services/video-export-token.service';
import { prisma } from '../../services/prisma.service';
import { requireAuthenticatedUserId } from '../../utils/request-user';

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

export const videoRoutes: FastifyPluginAsync = async (app) => {
  app.get(
    '/:id/export',
    {
      preValidation: [app.authenticate],
      schema: {
        description:
          'Instagram strategy: caption + hashtags + signed mobile-friendly MP4 download URL (manual Reels upload).',
        tags: ['videos'],
        params: {
          type: 'object',
          required: ['id'],
          properties: { id: { type: 'string' } },
        },
        querystring: {
          type: 'object',
          properties: {
            format: { type: 'string', enum: ['json', 'html'] },
          },
        },
      },
    },
    async (req: FastifyRequest, reply: FastifyReply) => {
      const { id } = req.params as { id: string };
      const query = req.query as { format?: string };
      const userId = requireAuthenticatedUserId(req);

      if (!isVideoExportSigningConfigured()) {
        return reply.code(503).send({
          error:
            'VIDEO_EXPORT_SIGNING_SECRET is not configured (16+ characters required for signed download links).',
        });
      }

      let payload;
      try {
        payload = await loadVideoExportPayload(id);
      } catch (e) {
        const msg = e instanceof Error ? e.message : 'Export failed';
        if (msg === 'Video not found') {
          return reply.code(404).send({ error: msg });
        }
        if (msg.includes('not ready')) {
          return reply.code(409).send({ error: msg });
        }
        throw e;
      }

      const owns = await prisma.video.findFirst({
        where: { id: payload.videoId, userId },
        select: { id: true },
      });
      if (!owns) {
        return reply.code(404).send({ error: 'Video not found' });
      }

      const publicBase = resolvePublicBaseUrl(
        env.APP_PUBLIC_URL,
        typeof req.headers['x-forwarded-proto'] === 'string'
          ? req.headers['x-forwarded-proto']
          : undefined,
        typeof req.headers.host === 'string' ? req.headers.host : undefined,
      );
      const { token, expiresAt } = encodeVideoExportDownloadToken(payload.videoId);
      const downloadUrl = buildAbsoluteDownloadUrl(publicBase, payload.videoId, token);

      const jsonBody = {
        strategy: payload.strategy,
        videoId: payload.videoId,
        status: payload.status,
        instagram: payload.instagram,
        download: {
          url: downloadUrl,
          expiresAt,
          hint:
            'On mobile: open the URL, confirm download, then Instagram → create Reel → upload from gallery.',
        },
        savedFinalVideo:
          payload.downloadSource.kind === 'filesystem' && payload.downloadSource.savedCopy,
      };

      const wantsHtml =
        query.format === 'html' ||
        (query.format !== 'json' && String(req.headers.accept ?? '').includes('text/html'));

      if (query.format === 'json') {
        return jsonBody;
      }

      if (wantsHtml) {
        const captionText = payload.instagram.captionWithHashtags;
        const html = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8"/>
  <meta name="viewport" content="width=device-width, initial-scale=1"/>
  <title>Export Reel — ${escapeHtml(payload.videoId.slice(0, 8))}</title>
  <style>
    :root { font-family: system-ui, sans-serif; background: #0f0f12; color: #eee; }
    body { margin: 0; padding: 1rem; max-width: 28rem; margin-inline: auto; }
    h1 { font-size: 1.1rem; margin-bottom: 0.75rem; }
    .btn {
      display: block; width: 100%; padding: 1rem 1.25rem; margin: 1rem 0;
      background: linear-gradient(135deg, #f09433, #e6683c, #dc2743, #cc2366, #bc1888);
      color: #fff; font-weight: 700; text-align: center; text-decoration: none;
      border-radius: 12px; box-sizing: border-box;
    }
    textarea {
      width: 100%; min-height: 12rem; box-sizing: border-box; border-radius: 8px;
      padding: 0.75rem; background: #1a1a22; color: #eee; border: 1px solid #333;
      font-size: 15px;
    }
    p.hint { font-size: 14px; color: #aaa; line-height: 1.45; }
    code { font-size: 12px; word-break: break-all; color: #9cf; }
  </style>
</head>
<body>
  <h1>Instagram Reel export</h1>
  <p class="hint">Save the video to your phone, copy the caption, then post manually in the Instagram app (no official Reels upload API).</p>
  <a class="btn" download="reel-export.mp4" href="${escapeHtml(downloadUrl)}">Download MP4</a>
  <p class="hint">Link expires: <code>${escapeHtml(expiresAt)}</code></p>
  <label for="cap"><strong>Caption</strong> (tap to select all)</label>
  <textarea id="cap" readonly>${escapeHtml(captionText)}</textarea>
</body>
</html>`;
        return reply.type('text/html').send(html);
      }

      return jsonBody;
    },
  );

  app.get(
    '/:id/download',
    {
      schema: {
        description: 'Streams MP4 with attachment disposition (requires signed token from export).',
        tags: ['videos'],
        params: {
          type: 'object',
          required: ['id'],
          properties: { id: { type: 'string' } },
        },
        querystring: {
          type: 'object',
          required: ['token'],
          properties: { token: { type: 'string' } },
        },
      },
    },
    async (req: FastifyRequest, reply: FastifyReply) => {
      const { id } = req.params as { id: string };
      const query = req.query as { token?: string };
      const token = query.token;
      if (!token) {
        return reply.code(400).send({ error: 'Missing token query parameter' });
      }

      let claims;
      try {
        claims = decodeVideoExportDownloadToken(token);
      } catch (e) {
        const msg = e instanceof Error ? e.message : 'Invalid token';
        const code = msg.includes('expired') ? 410 : 401;
        return reply.code(code).send({ error: msg });
      }

      if (claims.videoId !== id) {
        return reply.code(403).send({ error: 'Token does not match this video' });
      }

      const video = await prisma.video.findUnique({
        where: { id: claims.videoId },
        select: { videoUrl: true },
      });

      if (!video?.videoUrl?.trim()) {
        return reply.code(404).send({ error: 'Video file not available' });
      }

      let source;
      try {
        source = await resolveExportDownloadSource(claims.videoId, video.videoUrl);
      } catch (e) {
        const msg = e instanceof Error ? e.message : 'Resolve failed';
        return reply.code(502).send({ error: msg });
      }

      const filename = `reel-${claims.videoId.slice(0, 12)}.mp4`;
      reply.header('Content-Type', 'video/mp4');
      reply.header('Content-Disposition', `attachment; filename="${filename}"`);
      reply.header('Cache-Control', 'private, no-store');

      if (source.kind === 'filesystem') {
        return reply.send(createReadStream(source.absolutePath));
      }

      const res = await fetch(source.url);
      if (!res.ok || !res.body) {
        return reply.code(502).send({ error: `Upstream video HTTP ${res.status}` });
      }

      const nodeReadable = Readable.fromWeb(res.body as import('node:stream/web').ReadableStream);
      return reply.send(nodeReadable);
    },
  );

  app.get(
    '/',
    {
      preValidation: [app.authenticate],
      schema: {
        description: 'Lists videos for the authenticated user.',
        tags: ['videos'],
        querystring: {
          type: 'object',
          properties: {
            limit: { type: 'string' },
            offset: { type: 'string' },
          },
        },
      },
    },
    async (req: FastifyRequest, reply: FastifyReply) => {
      const userId = requireAuthenticatedUserId(req);
      const query = req.query as { limit?: string; offset?: string };

      const limitRaw = parseInt(query.limit ?? '', 10);
      const offsetRaw = parseInt(query.offset ?? '', 10);
      const limit = Number.isFinite(limitRaw)
        ? Math.min(100, Math.max(1, limitRaw))
        : 50;
      const offset = Number.isFinite(offsetRaw) && offsetRaw >= 0 ? offsetRaw : 0;

      const [total, videos] = await Promise.all([
        prisma.video.count({ where: { userId } }),
        prisma.video.findMany({
          where: { userId },
          orderBy: { createdAt: 'desc' },
          skip: offset,
          take: limit,
          select: {
            id: true,
            topic: true,
            language: true,
            status: true,
            videoUrl: true,
            publishAt: true,
            createdAt: true,
          },
        }),
      ]);

      return reply.send({ total, limit, offset, videos });
    },
  );

  app.get(
    '/:id',
    {
      preValidation: [app.authenticate],
      schema: {
        description: 'Returns one video with pipeline jobs (must belong to the JWT subject).',
        tags: ['videos'],
        params: {
          type: 'object',
          required: ['id'],
          properties: { id: { type: 'string', minLength: 1 } },
        },
      },
    },
    async (req: FastifyRequest, reply: FastifyReply) => {
      const { id } = req.params as { id: string };
      const userId = requireAuthenticatedUserId(req);

      const video = await prisma.video.findFirst({
        where: { id, userId },
        select: {
          id: true,
          userId: true,
          topic: true,
          language: true,
          script: true,
          status: true,
          videoUrl: true,
          publishAt: true,
          createdAt: true,
          jobs: {
            orderBy: { createdAt: 'asc' },
            select: {
              id: true,
              type: true,
              status: true,
              retryCount: true,
              createdAt: true,
            },
          },
        },
      });

      if (!video) {
        return reply.code(404).send({ error: 'Video not found' });
      }

      return video;
    },
  );
};
