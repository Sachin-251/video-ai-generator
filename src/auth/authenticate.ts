import type { FastifyReply, FastifyRequest } from 'fastify';
import { env } from '../config/env';
import { prisma } from '../services/prisma.service';
import { getUserIdFromHeader } from '../utils/request-user';

export async function authenticateRequest(req: FastifyRequest, reply: FastifyReply): Promise<void> {
  if (env.ALLOW_LEGACY_USER_HEADER) {
    const legacy = getUserIdFromHeader(req);
    if (legacy) {
      const user = await prisma.user.findUnique({
        where: { id: legacy },
        select: { id: true },
      });
      if (!user) {
        await reply.code(401).send({ error: 'Invalid X-User-Id' });
        return;
      }
      req.user = { sub: user.id };
      return;
    }
  }

  try {
    await req.jwtVerify();
  } catch {
    await reply.code(401).send({
      error: 'Unauthorized',
      hint: 'Send Authorization: Bearer <JWT>. Obtain token via POST /auth/login',
    });
  }
}
