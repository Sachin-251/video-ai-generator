import { createHmac, timingSafeEqual } from 'node:crypto';
import { google } from 'googleapis';
import type { OAuth2Client } from 'google-auth-library';
import type { Prisma } from '@prisma/client';
import { env } from '../config/env';
import { prisma } from './prisma.service';
import { decryptYoutubeSecret, encryptYoutubeSecret } from './youtube-token-cipher.service';

const YOUTUBE_UPLOAD_SCOPE = 'https://www.googleapis.com/auth/youtube.upload';

export function isYoutubeOAuthConfigured(): boolean {
  return Boolean(
    env.YOUTUBE_CLIENT_ID.trim() &&
      env.YOUTUBE_CLIENT_SECRET.trim() &&
      env.YOUTUBE_OAUTH_REDIRECT_URI.trim() &&
      env.YOUTUBE_TOKEN_ENCRYPTION_KEY.trim(),
  );
}

function assertYoutubeOAuthConfigured(): void {
  if (!isYoutubeOAuthConfigured()) {
    throw new Error(
      'YouTube OAuth is not configured. Set YOUTUBE_CLIENT_ID, YOUTUBE_CLIENT_SECRET, YOUTUBE_OAUTH_REDIRECT_URI, YOUTUBE_TOKEN_ENCRYPTION_KEY.',
    );
  }
}

function getStateSecret(): string {
  const s = env.YOUTUBE_OAUTH_STATE_SECRET.trim();
  if (s.length >= 16) return s;
  const c = env.YOUTUBE_CLIENT_SECRET.trim();
  if (c.length >= 16) return c;
  throw new Error(
    'Set YOUTUBE_OAUTH_STATE_SECRET (16+ characters) for OAuth state signing, or rely on YOUTUBE_CLIENT_SECRET.',
  );
}

export function createYoutubeOAuth2Client(): OAuth2Client {
  assertYoutubeOAuthConfigured();
  return new google.auth.OAuth2(
    env.YOUTUBE_CLIENT_ID.trim(),
    env.YOUTUBE_CLIENT_SECRET.trim(),
    env.YOUTUBE_OAUTH_REDIRECT_URI.trim(),
  );
}

export function signYoutubeOAuthState(userId: string): string {
  const secret = getStateSecret();
  const exp = Date.now() + 15 * 60 * 1000;
  const payload = Buffer.from(JSON.stringify({ userId, exp }), 'utf8').toString('base64url');
  const sig = createHmac('sha256', secret).update(payload).digest('base64url');
  return `${payload}.${sig}`;
}

export function verifyYoutubeOAuthState(state: string): { userId: string } {
  const secret = getStateSecret();
  const dot = state.lastIndexOf('.');
  if (dot <= 0) {
    throw new Error('Invalid OAuth state');
  }
  const payload = state.slice(0, dot);
  const sig = state.slice(dot + 1);
  const expected = createHmac('sha256', secret).update(payload).digest('base64url');
  const a = Buffer.from(sig, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  if (a.length !== b.length || !timingSafeEqual(a, b)) {
    throw new Error('Invalid OAuth state signature');
  }
  const parsed = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as {
    userId: string;
    exp: number;
  };
  if (typeof parsed.userId !== 'string' || typeof parsed.exp !== 'number') {
    throw new Error('Invalid OAuth state payload');
  }
  if (parsed.exp < Date.now()) {
    throw new Error('OAuth state expired');
  }
  return { userId: parsed.userId };
}

/** Browser redirect URL to start Google consent (offline refresh token). */
export function buildYoutubeAuthorizationUrl(userId: string): string {
  const oauth2Client = createYoutubeOAuth2Client();
  const state = signYoutubeOAuthState(userId);
  return oauth2Client.generateAuthUrl({
    access_type: 'offline',
    prompt: 'consent',
    scope: [YOUTUBE_UPLOAD_SCOPE],
    state,
  });
}

export async function exchangeYoutubeOAuthCode(
  code: string,
  state: string,
): Promise<{ userId: string; channelId: string | null; channelTitle: string | null }> {
  assertYoutubeOAuthConfigured();
  const { userId } = verifyYoutubeOAuthState(state);
  const oauth2Client = createYoutubeOAuth2Client();
  const { tokens } = await oauth2Client.getToken(code);
  if (!tokens.refresh_token) {
    throw new Error(
      'Google did not return a refresh token. Revoke app access in Google Account settings and reconnect with prompt=consent.',
    );
  }
  oauth2Client.setCredentials(tokens);

  const yt = google.youtube({ version: 'v3', auth: oauth2Client });
  const ch = await yt.channels.list({ part: ['snippet'], mine: true });
  const item = ch.data.items?.[0];
  const channelId = item?.id ?? null;
  const channelTitle = item?.snippet?.title ?? null;

  const encryptedRefresh = encryptYoutubeSecret(tokens.refresh_token);
  const encryptedAccess =
    tokens.access_token != null ? encryptYoutubeSecret(tokens.access_token) : null;
  const accessTokenExpiresAt =
    tokens.expiry_date != null ? new Date(tokens.expiry_date) : null;

  await prisma.youTubeCredential.upsert({
    where: { userId },
    create: {
      userId,
      channelId,
      channelTitle,
      encryptedRefreshToken: encryptedRefresh,
      encryptedAccessToken: encryptedAccess,
      accessTokenExpiresAt,
    },
    update: {
      channelId,
      channelTitle,
      encryptedRefreshToken: encryptedRefresh,
      encryptedAccessToken: encryptedAccess,
      accessTokenExpiresAt,
    },
  });

  return { userId, channelId, channelTitle };
}

/** Loads stored credentials and ensures a valid access token (refreshes when expired). */
export async function getYoutubeOAuthClientForUser(
  userId: string,
): Promise<OAuth2Client | null> {
  if (!isYoutubeOAuthConfigured()) {
    return null;
  }
  const row = await prisma.youTubeCredential.findUnique({ where: { userId } });
  if (!row) {
    return null;
  }

  const oauth2Client = createYoutubeOAuth2Client();
  const refresh_token = decryptYoutubeSecret(row.encryptedRefreshToken);
  oauth2Client.setCredentials({
    refresh_token,
    access_token: row.encryptedAccessToken ? decryptYoutubeSecret(row.encryptedAccessToken) : undefined,
    expiry_date: row.accessTokenExpiresAt?.getTime(),
  });

  await oauth2Client.getAccessToken();
  await persistYoutubeOAuthTokensFromClient(userId, oauth2Client);

  return oauth2Client;
}

export async function persistYoutubeOAuthTokensFromClient(
  userId: string,
  client: OAuth2Client,
): Promise<void> {
  const c = client.credentials;
  const data: Prisma.YouTubeCredentialUpdateInput = {};
  if (c.access_token) {
    data.encryptedAccessToken = encryptYoutubeSecret(c.access_token);
    data.accessTokenExpiresAt =
      c.expiry_date != null ? new Date(c.expiry_date) : null;
  }
  if (c.refresh_token) {
    data.encryptedRefreshToken = encryptYoutubeSecret(c.refresh_token);
  }
  if (Object.keys(data).length === 0) {
    return;
  }
  await prisma.youTubeCredential.update({
    where: { userId },
    data,
  });
}
