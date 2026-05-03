import { createHash } from 'node:crypto';
import type { VideoLanguage } from '@prisma/client';
import { GoogleGenerativeAI } from '@google/generative-ai';
import OpenAI from 'openai';
import { env } from '../config/env';
import { getRedis } from './redis.service';
import { withRetry } from '../utils/retry';

/** Self-rated 1–10 per dimension; winner = highest composite (average), ties broken by curiosity → shock → relatability. */
export interface HookVariation {
  hook: string;
  curiosity: number;
  shockFactor: number;
  relatability: number;
}

export interface ViralScriptResult {
  /** Winning hook line (same as `hookRanking[0]`). */
  hook: string;
  script: string;
  scenes: string[];
  /** Three variations sorted best → worst by composite score. */
  hookRanking: HookVariation[];
  /** Runners-up (`hookRanking.slice(1)`). */
  hookAlternatives: HookVariation[];
}

export type ScriptGenerationProvider = 'gemini' | 'openai';

export interface GenerateViralScriptResponse extends ViralScriptResult {
  cached: boolean;
  provider: ScriptGenerationProvider;
}

const CACHE_PREFIX = 'viral-script';

function normalizeTopic(topic: string): string {
  return topic.trim().replace(/\s+/g, ' ').toLowerCase();
}

function cacheKey(topic: string, language: VideoLanguage): string {
  const ver = env.SCRIPT_CACHE_VERSION.trim() || 'v1';
  const hash = createHash('sha256')
    .update(`${normalizeTopic(topic)}\0${language}`, 'utf8')
    .digest('hex');
  return `${CACHE_PREFIX}:${ver}:${language}:${hash}`;
}

const JSON_SHAPE = `Return ONLY valid JSON (no markdown fences, no commentary). Shape exactly:
{"hook_variations":[{"hook":"<opening line max ~18 words>","curiosity":<1-10>,"shock_factor":<1-10>,"relatability":<1-10>},{"hook":"...","curiosity":...,"shock_factor":...,"relatability":...},{"hook":"...","curiosity":...,"shock_factor":...,"relatability":...}],"script":"<full narration: winning hook as first sentence + body + CTA>","scenes":["<visual beat 1>","..."]}

Field rules:
- "hook_variations": exactly 3 objects; scores must honestly reflect each hook.
- "script": 60–90 words; FIRST sentence starts verbatim with the winning hook (highest average of curiosity, shock_factor, relatability; ties → curiosity, then shock_factor, then relatability).
- "scenes": 5–7 short strings — one visual beat per sentence in order (may mention mood/objects for B-roll; English keywords mixed in are OK).`;

function buildPrompt(topic: string, language: VideoLanguage): string {
  const topicLine = `Topic:\n${topic.trim()}`;

  if (language === 'hi') {
    return `You are a viral short-form Hindi scriptwriter for Indian audiences (YouTube Shorts / Instagram Reels).

Write entirely in Hindi using Devanagari script (देवनागरी). Casual spoken Hindi — जैसे creators बोलते हैं; छोटे वाक्य, कोई न्यूज़ एंकर टोन नहीं।

Requirements:
- First brainstorm EXACTLY 3 distinct opening hooks (different angles).
- For EACH hook, self-score 1–10 (integers): curiosity, shock_factor, relatability (same meanings as before).
- Full "script" narration 60–90 Hindi words (count carefully).
- Exactly 5–7 short sentences total (winning hook = sentence 1).
- Last sentence = clear Hindi CTA (subscribe / comment / share — natural).

${JSON_SHAPE}

${topicLine}`;
  }

  if (language === 'en') {
    return `You are a viral short-form video scriptwriter for Indian audiences.

Write in casual Indian English — how creators talk on Reels/Shorts (friendly, fast, conversational). Avoid Devanagari; Latin script only.

Requirements:
- First brainstorm EXACTLY 3 distinct opening hooks (different angles).
- For EACH hook, self-score 1–10 (integers): curiosity, shock_factor, relatability.
- Full "script" 60–90 words.
- Exactly 5–7 short sentences (winning hook = sentence 1).
- Last sentence = clear CTA (subscribe, comment, share — natural).

${JSON_SHAPE}

${topicLine}`;
  }

  return `You are a viral short-form video scriptwriter for Indian audiences.

Write in Hinglish — natural mix of Hindi + English, casual spoken tone (how creators talk on Reels/Shorts).

Requirements:
- First brainstorm EXACTLY 3 distinct opening hooks for the same topic (different angles).
- For EACH hook, self-score 1–10 (integers only): curiosity (pattern interrupt / open loop), shock_factor (surprise or bold claim without being abusive), relatability (viewer sees themselves / everyday truth).
- Winning hook = highest average of (curiosity + shock_factor + relatability) / 3. On ties, prefer higher curiosity, then shock_factor, then relatability.
- The full narration in field "script" MUST be between 60 and 90 words (count carefully).
- The FIRST sentence of "script" MUST start with the winning hook text verbatim; strong pacing after that.
- Exactly 5 to 7 short sentences total inside "script" (winning hook counts as sentence 1).
- Last sentence MUST be a clear CTA (subscribe, comment, share, follow — natural Hinglish).

${JSON_SHAPE}

${topicLine}`;
}

function extractJsonObject(raw: string): unknown {
  const trimmed = raw.trim();
  const fence = /^```(?:json)?\s*([\s\S]*?)```$/im.exec(trimmed);
  const payload = fence ? fence[1].trim() : trimmed;
  return JSON.parse(payload) as unknown;
}

function clampScore1To10(raw: unknown, field: string): number {
  const n = typeof raw === 'number' ? raw : Number(raw);
  if (!Number.isFinite(n)) {
    throw new Error(`Invalid numeric score for ${field}`);
  }
  const rounded = Math.round(n);
  if (rounded < 1 || rounded > 10) {
    throw new Error(`${field} must be between 1 and 10`);
  }
  return rounded;
}

function parseHookVariation(raw: unknown, index: number): HookVariation {
  if (!raw || typeof raw !== 'object') {
    throw new Error(`hook_variations[${index}] must be an object`);
  }
  const o = raw as Record<string, unknown>;
  if (typeof o.hook !== 'string' || !o.hook.trim()) {
    throw new Error(`hook_variations[${index}].hook must be a non-empty string`);
  }
  const shockRaw = o.shock_factor ?? o.shockFactor;
  return {
    hook: o.hook.trim(),
    curiosity: clampScore1To10(o.curiosity, `hook_variations[${index}].curiosity`),
    shockFactor: clampScore1To10(shockRaw, `hook_variations[${index}].shock_factor`),
    relatability: clampScore1To10(o.relatability, `hook_variations[${index}].relatability`),
  };
}

function compositeScore(h: HookVariation): number {
  return (h.curiosity + h.shockFactor + h.relatability) / 3;
}

/** Sort best → worst: higher composite first; ties → curiosity, shock, relatability. */
function compareHookRanking(a: HookVariation, b: HookVariation): number {
  const sc = compositeScore(b) - compositeScore(a);
  if (sc !== 0) return sc;
  const cq = b.curiosity - a.curiosity;
  if (cq !== 0) return cq;
  const sh = b.shockFactor - a.shockFactor;
  if (sh !== 0) return sh;
  return b.relatability - a.relatability;
}

function scriptOpensWithWinningHook(script: string, winningHook: string): boolean {
  const s = script.trimStart();
  const h = winningHook.trim();
  if (!h) return false;
  return s.startsWith(h);
}

function validateViralScript(data: unknown): ViralScriptResult {
  if (!data || typeof data !== 'object') {
    throw new Error('Model returned non-object JSON');
  }
  const o = data as Record<string, unknown>;
  if (typeof o.script !== 'string') {
    throw new Error('Missing or invalid script string');
  }
  if (!Array.isArray(o.hook_variations)) {
    throw new Error('Missing hook_variations array');
  }
  if (o.hook_variations.length !== 3) {
    throw new Error('hook_variations must contain exactly 3 hooks');
  }
  const variations = o.hook_variations.map((item, i) => parseHookVariation(item, i));
  const hookRanking = [...variations].sort(compareHookRanking);
  const winner = hookRanking[0];
  if (!winner) {
    throw new Error('Empty hook ranking');
  }

  const scriptTrimmed = o.script.trim();
  if (!scriptOpensWithWinningHook(scriptTrimmed, winner.hook)) {
    throw new Error(
      'Script must begin with the winning hook text (server picked winner from curiosity/shock_factor/relatability scores)',
    );
  }

  if (!Array.isArray(o.scenes)) {
    throw new Error('Missing scenes array');
  }
  if (!o.scenes.every((s) => typeof s === 'string')) {
    throw new Error('scenes must all be strings');
  }
  return {
    hook: winner.hook,
    script: scriptTrimmed,
    scenes: o.scenes.map((s) => String(s).trim()),
    hookRanking,
    hookAlternatives: hookRanking.slice(1),
  };
}

interface CachedPayload extends ViralScriptResult {
  provider: ScriptGenerationProvider;
}

function parseCached(raw: string): CachedPayload | null {
  try {
    const data = JSON.parse(raw) as Record<string, unknown>;
    const parsed = validateViralScript(data);
    const provider: ScriptGenerationProvider = data.provider === 'openai' ? 'openai' : 'gemini';
    return { ...parsed, provider };
  } catch {
    return null;
  }
}

async function callGemini(
  topic: string,
  language: VideoLanguage,
  apiKey: string,
): Promise<ViralScriptResult> {
  const genAI = new GoogleGenerativeAI(apiKey);
  const model = genAI.getGenerativeModel({
    model: env.GEMINI_MODEL,
    generationConfig: {
      temperature: 0.85,
      maxOutputTokens: 1024,
      responseMimeType: 'application/json',
    },
  });

  const result = await model.generateContent(buildPrompt(topic, language));
  const text = result.response.text();
  if (!text) {
    throw new Error('Gemini returned empty response');
  }
  return validateViralScript(extractJsonObject(text));
}

async function callOpenAI(
  topic: string,
  language: VideoLanguage,
  apiKey: string,
): Promise<ViralScriptResult> {
  const client = new OpenAI({ apiKey });
  const completion = await client.chat.completions.create({
    model: env.OPENAI_SCRIPT_MODEL,
    temperature: 0.85,
    max_tokens: 1024,
    response_format: { type: 'json_object' },
    messages: [
      {
        role: 'user',
        content: buildPrompt(topic, language),
      },
    ],
  });

  const text = completion.choices[0]?.message?.content;
  if (!text) {
    throw new Error('OpenAI returned empty completion');
  }
  return validateViralScript(extractJsonObject(text));
}

async function generateFresh(
  topic: string,
  language: VideoLanguage,
): Promise<{ result: ViralScriptResult; provider: ScriptGenerationProvider }> {
  const geminiKey = env.GEMINI_API_KEY;
  const openaiKey = env.OPENAI_API_KEY;

  if (!geminiKey && !openaiKey) {
    throw new Error(
      'No LLM API key configured. Set GEMINI_API_KEY and/or OPENAI_API_KEY in your environment.',
    );
  }

  return withRetry(
    async () => {
      if (geminiKey) {
        try {
          const result = await callGemini(topic, language, geminiKey);
          return { result, provider: 'gemini' as const };
        } catch (geminiErr) {
          if (!openaiKey) {
            throw geminiErr;
          }
          try {
            const result = await callOpenAI(topic, language, openaiKey);
            return { result, provider: 'openai' as const };
          } catch (openaiErr) {
            const msg = [
              geminiErr instanceof Error ? geminiErr.message : String(geminiErr),
              openaiErr instanceof Error ? openaiErr.message : String(openaiErr),
            ].join(' | ');
            throw new Error(`Gemini failed and OpenAI fallback failed: ${msg}`);
          }
        }
      }

      const result = await callOpenAI(topic, language, openaiKey!);
      return { result, provider: 'openai' as const };
    },
    { maxAttempts: 3, baseDelayMs: 900 },
  );
}

/**
 * Generates a short viral script (60–90 words) with Redis caching and retries.
 * Language selects Hindi / Hinglish / English voice and caption style in the LLM prompt.
 * Prefers Gemini when GEMINI_API_KEY is set; falls back to OpenAI on Gemini failure if OPENAI_API_KEY is set.
 */
export async function generateViralScript(
  topic: string,
  language: VideoLanguage,
): Promise<GenerateViralScriptResponse> {
  const key = cacheKey(topic, language);
  const redis = getRedis();

  let cachedRaw: string | null = null;
  if (env.SCRIPT_CACHE_ENABLED) {
    try {
      cachedRaw = await redis.get(key);
    } catch {
      cachedRaw = null;
    }
  }

  if (cachedRaw) {
    const cached = parseCached(cachedRaw);
    if (cached) {
      const { provider, ...rest } = cached;
      return { ...rest, cached: true, provider };
    }
  }

  const { result, provider } = await generateFresh(topic, language);

  const payload: CachedPayload = { ...result, provider };
  if (env.SCRIPT_CACHE_ENABLED) {
    try {
      await redis.set(key, JSON.stringify(payload), 'EX', env.SCRIPT_CACHE_TTL_SEC);
    } catch {
      // Cache write is best-effort; script generation still succeeds.
    }
  }

  return { ...result, cached: false, provider };
}
