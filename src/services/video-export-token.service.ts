import { createHmac, timingSafeEqual } from 'node:crypto';
import { env } from '../config/env';

function signingSecret(): string {
  const s = env.VIDEO_EXPORT_SIGNING_SECRET.trim();
  if (s.length < 16) {
    throw new Error(
      'VIDEO_EXPORT_SIGNING_SECRET must be set (16+ characters) to issue export download links.',
    );
  }
  return s;
}

function ttlMs(): number {
  const sec = Number(env.VIDEO_EXPORT_TOKEN_TTL_SEC);
  if (!Number.isFinite(sec) || sec < 60) {
    return 86_400_000;
  }
  return Math.min(sec * 1000, 7 * 86_400_000);
}

export function isVideoExportSigningConfigured(): boolean {
  return env.VIDEO_EXPORT_SIGNING_SECRET.trim().length >= 16;
}

export interface ExportDownloadClaims {
  videoId: string;
  exp: number;
}

export function encodeVideoExportDownloadToken(videoId: string): { token: string; expiresAt: string } {
  const secret = signingSecret();
  const exp = Date.now() + ttlMs();
  const payload = Buffer.from(JSON.stringify({ v: videoId, exp }), 'utf8').toString('base64url');
  const sig = createHmac('sha256', secret).update(payload).digest('base64url');
  return {
    token: `${payload}.${sig}`,
    expiresAt: new Date(exp).toISOString(),
  };
}

export function decodeVideoExportDownloadToken(token: string): ExportDownloadClaims {
  const secret = signingSecret();
  const dot = token.lastIndexOf('.');
  if (dot <= 0) {
    throw new Error('Invalid download token');
  }
  const payload = token.slice(0, dot);
  const sig = token.slice(dot + 1);
  const expected = createHmac('sha256', secret).update(payload).digest('base64url');
  const a = Buffer.from(sig, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  if (a.length !== b.length || !timingSafeEqual(a, b)) {
    throw new Error('Invalid download token');
  }
  const parsed = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as {
    v: string;
    exp: number;
  };
  if (typeof parsed.v !== 'string' || typeof parsed.exp !== 'number') {
    throw new Error('Invalid download token payload');
  }
  if (parsed.exp < Date.now()) {
    throw new Error('Download link expired');
  }
  return { videoId: parsed.v, exp: parsed.exp };
}
