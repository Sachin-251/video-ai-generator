import bcrypt from 'bcryptjs';
import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { env } from '../../config/env';
import { prisma } from '../../services/prisma.service';

const registerBody = z.object({
  email: z.string().email().max(320),
  password: z.string().min(8).max(128),
  plan: z.string().max(64).optional(),
});

const loginBody = z.object({
  email: z.string().email().max(320),
  password: z.string().min(1).max(128),
});

export const authRoutes: FastifyPluginAsync = async (app) => {
  app.post(
    '/register',
    {
      schema: {
        description: 'Create account (disabled unless AUTH_REGISTER_OPEN=true)',
        tags: ['auth'],
        body: {
          type: 'object',
          required: ['email', 'password'],
          properties: {
            email: { type: 'string', format: 'email' },
            password: { type: 'string', minLength: 8, maxLength: 128 },
            plan: { type: 'string' },
          },
        },
      },
    },
    async (req: FastifyRequest<{ Body: unknown }>, reply: FastifyReply) => {
      if (!env.AUTH_REGISTER_OPEN) {
        return reply
          .code(403)
          .send({ error: 'Registration is disabled (set AUTH_REGISTER_OPEN=true)' });
      }

      const parsed = registerBody.safeParse(req.body);
      if (!parsed.success) {
        return reply.code(400).send({ error: 'Invalid body', details: parsed.error.flatten() });
      }

      const { email, password, plan } = parsed.data;
      const hash = await bcrypt.hash(password, env.BCRYPT_ROUNDS);

      try {
        const user = await prisma.user.create({
          data: {
            email: email.toLowerCase().trim(),
            passwordHash: hash,
            plan: plan?.trim() || 'free',
          },
          select: { id: true, email: true, plan: true },
        });
        return reply.code(201).send({ user });
      } catch {
        return reply.code(409).send({ error: 'Email already registered' });
      }
    },
  );

  app.post(
    '/login',
    {
      config: {
        rateLimit: {
          max: env.AUTH_LOGIN_RATE_LIMIT_MAX,
          timeWindow: env.AUTH_LOGIN_RATE_LIMIT_WINDOW_MS,
        },
      },
      schema: {
        description: 'JWT access token for API calls',
        tags: ['auth'],
        body: {
          type: 'object',
          required: ['email', 'password'],
          properties: {
            email: { type: 'string', format: 'email' },
            password: { type: 'string' },
          },
        },
      },
    },
    async (req: FastifyRequest<{ Body: unknown }>, reply: FastifyReply) => {
      const parsed = loginBody.safeParse(req.body);
      if (!parsed.success) {
        return reply.code(400).send({ error: 'Invalid body', details: parsed.error.flatten() });
      }

      const email = parsed.data.email.toLowerCase().trim();
      const user = await prisma.user.findUnique({
        where: { email },
        select: { id: true, passwordHash: true },
      });

      if (!user?.passwordHash) {
        return reply.code(401).send({ error: 'Invalid email or password' });
      }

      const ok = await bcrypt.compare(parsed.data.password, user.passwordHash);
      if (!ok) {
        return reply.code(401).send({ error: 'Invalid email or password' });
      }

      const token = await reply.jwtSign({ sub: user.id, email }, { expiresIn: env.JWT_EXPIRES_IN });

      return {
        accessToken: token,
        tokenType: 'Bearer',
        expiresIn: env.JWT_EXPIRES_IN,
      };
    },
  );
};
