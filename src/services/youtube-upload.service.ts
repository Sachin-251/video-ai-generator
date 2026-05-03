import { createWriteStream, createReadStream } from 'node:fs';
import { access, unlink } from 'node:fs/promises';
import { constants } from 'node:fs';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { google } from 'googleapis';
import { env } from '../config/env';
import {
  getYoutubeOAuthClientForUser,
  persistYoutubeOAuthTokensFromClient,
} from './youtube-oauth.service';

const SHORTS_FOOTER = '\n\n#Shorts';
const MAX_TITLE_LEN = 100;

export interface UploadYoutubeShortInput {
  userId: string;
  /** Local filesystem path or http(s) URL to an MP4 file */
  videoSourcePathOrUrl: string;
  /** Hook line shown as the Short title */
  title: string;
  description: string;
  tags: string[];
  privacyStatus?: 'public' | 'private' | 'unlisted';
}

export interface UploadYoutubeShortResult {
  videoId: string;
  watchUrl: string;
  shortsUrl: string;
}

function resolveDefaultPrivacy(): 'public' | 'private' | 'unlisted' {
  const p = env.YOUTUBE_DEFAULT_PRIVACY.trim().toLowerCase();
  if (p === 'public' || p === 'private' || p === 'unlisted') {
    return p;
  }
  return 'public';
}

function normalizeYoutubeTags(raw: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const r of raw) {
    const t = r.trim().slice(0, 30);
    if (!t || seen.has(t)) continue;
    seen.add(t);
    out.push(t);
    if (out.length >= 30) break;
  }
  return out;
}

/** Derive keyword tags from the hook/topic line */
export function deriveTagsFromHook(hook: string): string[] {
  const words = hook
    .toLowerCase()
    .split(/\s+/)
    .map((w) => w.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, ''))
    .filter((w) => w.length >= 2);
  return [...new Set(words)].slice(0, 20);
}

async function openVideoReadStream(
  source: string,
): Promise<{ stream: Readable; cleanup: () => Promise<void> }> {
  const trimmed = source.trim();
  if (/^https?:\/\//i.test(trimmed)) {
    const res = await fetch(trimmed);
    if (!res.ok || !res.body) {
      throw new Error(`Failed to download video for upload (${res.status})`);
    }
    const tmp = path.join(tmpdir(), `yt-up-${randomUUID()}.mp4`);
    const webStream = res.body as import('node:stream/web').ReadableStream;
    await pipeline(Readable.fromWeb(webStream), createWriteStream(tmp));
    return {
      stream: createReadStream(tmp),
      cleanup: async () => {
        await unlink(tmp).catch(() => {});
      },
    };
  }

  const resolved = path.resolve(trimmed);
  await access(resolved, constants.R_OK);
  return {
    stream: createReadStream(resolved),
    cleanup: async () => {},
  };
}

/**
 * Uploads an MP4 as a YouTube Short (vertical ≤60s recommended).
 * Discovery is improved by adding `#Shorts` to the description (YouTube convention).
 */
export async function uploadYoutubeShortVideo(
  input: UploadYoutubeShortInput,
): Promise<UploadYoutubeShortResult> {
  const auth = await getYoutubeOAuthClientForUser(input.userId);
  if (!auth) {
    throw new Error('No YouTube channel linked for this user.');
  }

  const privacy = input.privacyStatus ?? resolveDefaultPrivacy();
  const title = input.title.trim().slice(0, MAX_TITLE_LEN);
  const maxBody = 5000 - SHORTS_FOOTER.length;
  const description = `${input.description.trim().slice(0, maxBody)}${SHORTS_FOOTER}`;
  const tags = normalizeYoutubeTags([...input.tags, 'Shorts']);

  const yt = google.youtube({ version: 'v3', auth });
  const { stream, cleanup } = await openVideoReadStream(input.videoSourcePathOrUrl);

  try {
    const res = await yt.videos.insert({
      part: ['snippet', 'status'],
      requestBody: {
        snippet: {
          title,
          description,
          tags,
          categoryId: '22',
        },
        status: {
          privacyStatus: privacy,
          selfDeclaredMadeForKids: false,
        },
      },
      media: {
        mimeType: 'video/mp4',
        body: stream,
      },
    });

    await persistYoutubeOAuthTokensFromClient(input.userId, auth);

    const videoId = res.data.id;
    if (!videoId) {
      throw new Error('YouTube upload succeeded but response had no video id.');
    }

    return {
      videoId,
      watchUrl: `https://www.youtube.com/watch?v=${videoId}`,
      shortsUrl: `https://www.youtube.com/shorts/${videoId}`,
    };
  } finally {
    await cleanup();
  }
}
