import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from 'fastify';
import { prisma } from '../../services/prisma.service';
import {
  buildYoutubeAuthorizationUrl,
  exchangeYoutubeOAuthCode,
  isYoutubeOAuthConfigured,
} from '../../services/youtube-oauth.service';
import { requireAuthenticatedUserId } from '../../utils/request-user';

export const youtubeIntegrationRoutes: FastifyPluginAsync = async (app) => {
  app.get(
    '/auth-url',
    {
      preValidation: [app.authenticate],
      schema: {
        description:
          'Returns Google OAuth URL for the authenticated user (JWT). Stores tokens encrypted after callback.',
        tags: ['youtube'],
        response: {
          200: {
            type: 'object',
            properties: {
              authorizationUrl: { type: 'string' },
            },
          },
          404: {
            type: 'object',
            properties: { error: { type: 'string' } },
          },
          503: {
            type: 'object',
            properties: { error: { type: 'string' } },
          },
        },
      },
    },
    async (req: FastifyRequest, reply: FastifyReply) => {
      if (!isYoutubeOAuthConfigured()) {
        return reply.code(503).send({
          error:
            'YouTube OAuth is not configured on the server (missing client id/secret, redirect URI, or encryption key).',
        });
      }
      const userId = requireAuthenticatedUserId(req);
      const user = await prisma.user.findUnique({ where: { id: userId } });
      if (!user) {
        return reply.code(404).send({ error: 'User not found' });
      }
      const authorizationUrl = buildYoutubeAuthorizationUrl(userId);
      return { authorizationUrl };
    },
  );

  app.get(
    '/oauth2/callback',
    {
      schema: {
        description: 'OAuth redirect handler — exchanges code and saves encrypted refresh token.',
        tags: ['youtube'],
        querystring: {
          type: 'object',
          properties: {
            code: { type: 'string' },
            state: { type: 'string' },
            error: { type: 'string' },
            error_description: { type: 'string' },
          },
        },
      },
    },
    async (req: FastifyRequest, reply: FastifyReply) => {
      const q = req.query as {
        code?: string;
        state?: string;
        error?: string;
        error_description?: string;
      };

      if (q.error) {
        const msg = q.error_description ?? q.error;
        return reply.code(400).type('text/html').send(badRequestHtml(`Authorization failed: ${msg}`));
      }

      if (!q.code || !q.state) {
        return reply.code(400).type('text/html').send(badRequestHtml('Missing code or state'));
      }

      try {
        const result = await exchangeYoutubeOAuthCode(q.code, q.state);
        const title = escapeHtml(result.channelTitle ?? 'Your channel');
        return reply
          .code(200)
          .type('text/html')
          .send(
            `<!DOCTYPE html><html><body><p>YouTube connected: <strong>${title}</strong>. You can close this window.</p></body></html>`,
          );
      } catch (e) {
        const msg = e instanceof Error ? e.message : 'OAuth exchange failed';
        return reply.code(400).type('text/html').send(badRequestHtml(msg));
      }
    },
  );
};

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function badRequestHtml(message: string): string {
  return `<!DOCTYPE html><html><body><p>${escapeHtml(message)}</p></body></html>`;
}
