import type { FastifyRequest } from 'fastify';

const HEADER = 'x-user-id';

/** Legacy header (only when ALLOW_LEGACY_USER_HEADER=true). */
export function getUserIdFromHeader(req: FastifyRequest): string | undefined {
  const raw = req.headers[HEADER];
  if (typeof raw !== 'string') {
    return undefined;
  }
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

/** User id after `authenticate` hook (JWT `sub` or validated legacy header). */
export function requireAuthenticatedUserId(req: FastifyRequest): string {
  const sub = req.user?.sub;
  if (typeof sub === 'string' && sub.trim().length > 0) {
    return sub.trim();
  }
  throw Object.assign(new Error('Unauthorized'), { statusCode: 401 });
}
