import { createHash } from 'node:crypto';
import { GoogleGenerativeAI } from '@google/generative-ai';
import { env } from '../config/env';
import { getRedis } from './redis.service';
import { withRetry } from '../utils/retry';

export interface SceneAsset {
  scene: string;
  url: string;
  mediaType: 'video' | 'image';
  /** Effective search query sent to Pexels */
  searchQuery: string;
  cached: boolean;
}

const CACHE_VER = 'v1';
const CACHE_PREFIX = `stock-asset:${CACHE_VER}`;

interface CachedAssetPayload {
  url: string;
  mediaType: 'video' | 'image';
  searchQuery: string;
}

interface PexelsVideoDto {
  video_files?: Array<{ link?: string; width?: number }>;
}

interface PexelsVideosResponse {
  videos?: PexelsVideoDto[];
}

interface PexelsPhotoDto {
  src?: { large?: string; original?: string; large2x?: string };
}

interface PexelsPhotosResponse {
  photos?: PexelsPhotoDto[];
}

function normalizeScene(scene: string): string {
  return scene.trim().replace(/\s+/g, ' ').toLowerCase();
}

function sceneCacheKey(scene: string): string {
  const hash = createHash('sha256').update(normalizeScene(scene), 'utf8').digest('hex');
  return `${CACHE_PREFIX}:${hash}`;
}

function extractJsonObject(raw: string): unknown {
  const trimmed = raw.trim();
  const fence = /^```(?:json)?\s*([\s\S]*?)```$/im.exec(trimmed);
  const payload = fence ? fence[1].trim() : trimmed;
  return JSON.parse(payload) as unknown;
}

function parseGeminiQuery(data: unknown): string | null {
  if (!data || typeof data !== 'object') return null;
  const q = (data as Record<string, unknown>).query;
  return typeof q === 'string' ? q.trim().slice(0, 120) : null;
}

function fallbackQueryFromScene(scene: string): string {
  const cleaned = scene.replace(/[^\w\s\u0900-\u097F]/gu, ' ').trim();
  const words = cleaned.split(/\s+/).filter(Boolean).slice(0, 8);
  const joined = words.join(' ');
  return joined.length >= 2 ? joined : 'abstract lifestyle people';
}

/**
 * Fixed-window per-minute limits (Redis). Cache hits do not consume quota.
 */
async function consumeRateLimit(kind: 'gemini' | 'pexels'): Promise<void> {
  const limit = kind === 'gemini' ? env.GEMINI_ASSET_MAX_PER_MINUTE : env.PEXELS_MAX_PER_MINUTE;
  const bucket = Math.floor(Date.now() / 60_000);
  const key = `asset-fetch:rl:${kind}:${bucket}`;
  const redis = getRedis();

  try {
    const n = await redis.incr(key);
    if (n === 1) {
      await redis.expire(key, 180);
    }
    if (n > limit) {
      throw new Error(
        `Asset fetch ${kind} rate limit (${limit}/min) exceeded; retry later or raise limits.`,
      );
    }
  } catch (err) {
    if (err instanceof Error && err.message.includes('rate limit')) {
      throw err;
    }
    // Redis unavailable — proceed without global throttle (local dev).
  }
}

async function geminiRefineQuery(sceneText: string): Promise<string> {
  const apiKey = env.GEMINI_API_KEY.trim();
  if (!apiKey) {
    return fallbackQueryFromScene(sceneText);
  }

  const modelName = env.GEMINI_ASSET_MODEL.trim() || env.GEMINI_MODEL;
  const genAI = new GoogleGenerativeAI(apiKey);
  const model = genAI.getGenerativeModel({
    model: modelName,
    generationConfig: {
      temperature: 0.35,
      maxOutputTokens: 128,
      responseMimeType: 'application/json',
    },
  });

  const prompt = `You output search keywords for stock footage on Pexels.

Scene / visual beat (may include Hindi–English mix):
"""${sceneText.trim()}"""

Return ONLY JSON:
{"query":"<3 to 6 English words — concrete objects, actions, lighting/mood if helpful — good for stock VIDEO search>"}

Rules:
- English only in "query".
- No punctuation inside query except spaces.
- No proper nouns or brands unless essential.`;

  const result = await model.generateContent(prompt);
  const text = result.response.text();
  if (!text) {
    return fallbackQueryFromScene(sceneText);
  }

  try {
    const parsed = parseGeminiQuery(extractJsonObject(text));
    return parsed && parsed.length >= 2 ? parsed : fallbackQueryFromScene(sceneText);
  } catch {
    return fallbackQueryFromScene(sceneText);
  }
}

async function resolveSearchQuery(sceneText: string): Promise<string> {
  const geminiKey = env.GEMINI_API_KEY.trim();
  if (geminiKey) {
    await consumeRateLimit('gemini');
    return withRetry(() => geminiRefineQuery(sceneText), {
      maxAttempts: 2,
      baseDelayMs: 600,
    });
  }
  return fallbackQueryFromScene(sceneText);
}

function pickBestVideoUrl(video: PexelsVideoDto, maxVideoWidth: number): string | null {
  const files = (video.video_files ?? []).filter(
    (f): f is { link: string; width?: number } =>
      typeof f.link === 'string' && f.link.length > 0,
  );
  if (files.length === 0) return null;
  const sortedDesc = [...files].sort((a, b) => (b.width ?? 0) - (a.width ?? 0));
  if (!maxVideoWidth || maxVideoWidth <= 0) {
    return sortedDesc[0]!.link;
  }
  const fitting = sortedDesc.filter((f) => (f.width ?? 0) > 0 && (f.width ?? 0) <= maxVideoWidth);
  const chosen = fitting.length > 0 ? fitting[0]! : sortedDesc[sortedDesc.length - 1]!;
  return chosen.link;
}

async function searchPexelsVideo(query: string): Promise<string | null> {
  const pexelsKey = env.PEXELS_API_KEY.trim();
  if (!pexelsKey) {
    throw new Error('PEXELS_API_KEY is required for asset fetching');
  }

  await consumeRateLimit('pexels');

  const params = new URLSearchParams({ query, per_page: '1', orientation: 'landscape' });
  const res = await fetch(`https://api.pexels.com/videos/search?${params}`, {
    headers: { Authorization: pexelsKey },
  });

  if (!res.ok) {
    throw new Error(`Pexels video search failed: HTTP ${res.status}`);
  }

  const body = (await res.json()) as PexelsVideosResponse;
  const video = body.videos?.[0];
  if (!video) return null;
  const maxW = env.ASSET_PEXELS_MAX_VIDEO_WIDTH;
  return pickBestVideoUrl(video, Number.isFinite(maxW) ? maxW : 1280);
}

async function searchPexelsPhoto(query: string): Promise<string | null> {
  const pexelsKey = env.PEXELS_API_KEY.trim();
  if (!pexelsKey) {
    throw new Error('PEXELS_API_KEY is required for asset fetching');
  }

  await consumeRateLimit('pexels');

  const params = new URLSearchParams({ query, per_page: '1', orientation: 'landscape' });
  const res = await fetch(`https://api.pexels.com/v1/search?${params}`, {
    headers: { Authorization: pexelsKey },
  });

  if (!res.ok) {
    throw new Error(`Pexels photo search failed: HTTP ${res.status}`);
  }

  const body = (await res.json()) as PexelsPhotosResponse;
  const photo = body.photos?.[0];
  const url = photo?.src?.large2x ?? photo?.src?.large ?? photo?.src?.original;
  return typeof url === 'string' && url.length > 0 ? url : null;
}

async function fetchOneAssetForScene(sceneText: string): Promise<SceneAsset> {
  const redis = getRedis();
  const key = sceneCacheKey(sceneText);

  let cachedRaw: string | null = null;
  try {
    cachedRaw = await redis.get(key);
  } catch {
    cachedRaw = null;
  }

  if (cachedRaw) {
    try {
      const parsed = JSON.parse(cachedRaw) as CachedAssetPayload;
      if (
        parsed &&
        typeof parsed.url === 'string' &&
        (parsed.mediaType === 'video' || parsed.mediaType === 'image')
      ) {
        return {
          scene: sceneText,
          url: parsed.url,
          mediaType: parsed.mediaType,
          searchQuery: parsed.searchQuery ?? '',
          cached: true,
        };
      }
    } catch {
      /* stale cache */
    }
  }

  const query = await resolveSearchQuery(sceneText);

  let url = await withRetry(() => searchPexelsVideo(query), {
    maxAttempts: 2,
    baseDelayMs: 700,
  });

  let mediaType: 'video' | 'image' = 'video';
  if (!url) {
    url = await withRetry(() => searchPexelsPhoto(query), {
      maxAttempts: 2,
      baseDelayMs: 700,
    });
    mediaType = 'image';
  }

  if (!url) {
    throw new Error(`No Pexels assets found for query: ${query}`);
  }

  const payload: CachedAssetPayload = { url, mediaType, searchQuery: query };
  try {
    await redis.set(key, JSON.stringify(payload), 'EX', env.ASSET_CACHE_TTL_SEC);
  } catch {
    /* cache write best-effort */
  }

  return { scene: sceneText, url, mediaType, searchQuery: query, cached: false };
}

/**
 * Resolves one stock asset per scene (video preferred, then image) using Gemini-refined queries and Pexels.
 * Results are cached per scene text in Redis. Per-minute Gemini/Pexels caps apply on cache misses.
 */
export async function fetchAssetsForScenes(
  scenes: string[],
  fallbackTopic?: string,
): Promise<SceneAsset[]> {
  let list = scenes.map((s) => s.trim()).filter(Boolean);
  if (list.length === 0 && fallbackTopic?.trim()) {
    list = [fallbackTopic.trim()];
  }
  if (list.length === 0) {
    throw new Error('No scenes or fallback topic provided for asset fetch');
  }

  const maxScenes = env.MAX_ASSET_SCENES_PER_JOB;
  if (list.length > maxScenes) {
    list = list.slice(0, maxScenes);
  }

  const results: SceneAsset[] = [];
  const dedupeKeyToAsset = new Map<string, SceneAsset>();

  for (const scene of list) {
    const normKey = normalizeScene(scene);

    if (env.ASSET_REUSE_IDENTICAL_SCENES) {
      const existing = dedupeKeyToAsset.get(normKey);
      if (existing) {
        results.push({
          ...existing,
          scene,
          cached: existing.cached,
        });
        continue;
      }
    }

    const asset = await fetchOneAssetForScene(scene);
    if (env.ASSET_REUSE_IDENTICAL_SCENES) {
      dedupeKeyToAsset.set(normKey, asset);
    }
    results.push(asset);
  }

  return results;
}
