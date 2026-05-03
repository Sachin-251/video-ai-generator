import type { VideoLanguage } from '@prisma/client';
import { mkdir, writeFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import os from 'node:os';
import { TextToSpeechClient } from '@google-cloud/text-to-speech';
import type { protos } from '@google-cloud/text-to-speech';
import { parseFile } from 'music-metadata';
import { env } from '../config/env';
import { withRetry } from '../utils/retry';

export type TtsVoiceLocale = 'en-IN' | 'hi-IN';

export interface SynthesizeScriptOptions {
  /** Indian English or Hindi neural voice */
  locale?: TtsVoiceLocale;
}

export interface SynthesizeScriptResult {
  filePath: string;
  durationSeconds: number;
  languageCode: string;
  voiceName: string;
}

/** Google hard limit — stay below regardless of env */
const GOOGLE_TTS_HARD_CHAR_LIMIT = 4500;

function maxTtsScriptChars(): number {
  const n = env.TTS_MAX_SCRIPT_CHARS;
  const v = Number.isFinite(n) ? Math.floor(n) : 2500;
  return Math.min(GOOGLE_TTS_HARD_CHAR_LIMIT, Math.max(80, v));
}

function ttsCacheHash(trimmed: string, locale: TtsVoiceLocale): string {
  const { languageCode, name } = resolveVoiceConfig(locale);
  return createHash('sha256').update(`${trimmed}\0${languageCode}\0${name}`, 'utf8').digest('hex');
}

async function tryReadTtsCache(
  trimmed: string,
  locale: TtsVoiceLocale,
): Promise<SynthesizeScriptResult | null> {
  if (!env.TTS_CACHE_ENABLED) {
    return null;
  }
  const dir = path.join(resolveAudioOutputDir(), 'tts-cache');
  const filePath = path.join(dir, `${ttsCacheHash(trimmed, locale)}.mp3`);
  try {
    const st = await stat(filePath);
    const ttlSec = env.TTS_CACHE_TTL_SEC;
    if (Number.isFinite(ttlSec) && ttlSec > 0 && Date.now() - st.mtimeMs > ttlSec * 1000) {
      return null;
    }
    const { languageCode, name: voiceName } = resolveVoiceConfig(locale);
    let durationSeconds = 0;
    try {
      const meta = await parseFile(filePath);
      durationSeconds = meta.format.duration ?? 0;
    } catch {
      durationSeconds = 0;
    }
    return { filePath, durationSeconds, languageCode, voiceName };
  } catch {
    return null;
  }
}

let ttsClient: TextToSpeechClient | null = null;

function getTextToSpeechClient(): TextToSpeechClient {
  if (!ttsClient) {
    const raw = env.GOOGLE_CLOUD_CREDENTIALS_JSON.trim();
    if (raw) {
      let credentials: object;
      try {
        credentials = JSON.parse(raw) as object;
      } catch {
        throw new Error('GOOGLE_CLOUD_CREDENTIALS_JSON is not valid JSON');
      }
      ttsClient = new TextToSpeechClient({ credentials });
    } else {
      ttsClient = new TextToSpeechClient();
    }
  }
  return ttsClient;
}

function resolveAudioOutputDir(): string {
  const override = env.AUDIO_OUTPUT_DIR.trim();
  if (override) {
    return path.resolve(override);
  }
  return path.join(os.tmpdir(), 'audio');
}

const DEFAULT_VOICE_BY_LOCALE: Record<TtsVoiceLocale, string> = {
  'en-IN': 'en-IN-Neural2-A',
  'hi-IN': 'hi-IN-Neural2-A',
};

function resolveVoiceConfig(locale: TtsVoiceLocale): {
  languageCode: string;
  name: string;
} {
  const envVoice = env.GOOGLE_TTS_VOICE_NAME.trim();
  if (envVoice) {
    const inferred = envVoice.match(/^([a-z]{2}-[A-Z]{2})-/);
    const languageCode = inferred?.[1] ?? (env.GOOGLE_TTS_LANGUAGE_CODE.trim() || locale);
    return { languageCode, name: envVoice };
  }

  return {
    languageCode: locale,
    name: DEFAULT_VOICE_BY_LOCALE[locale],
  };
}

/** Maps pipeline language → Google Cloud TTS Neural2 locale (Hinglish uses hi-IN for better code-mix). */
export function ttsLocaleForVideoLanguage(lang: VideoLanguage): TtsVoiceLocale {
  switch (lang) {
    case 'hi':
      return 'hi-IN';
    case 'en':
      return 'en-IN';
    case 'hinglish':
    default:
      return 'hi-IN';
  }
}

async function synthesizeOnce(
  script: string,
  locale: TtsVoiceLocale,
): Promise<{ buffer: Buffer; languageCode: string; voiceName: string }> {
  const client = getTextToSpeechClient();
  const { languageCode, name: voiceName } = resolveVoiceConfig(locale);

  const request: protos.google.cloud.texttospeech.v1.ISynthesizeSpeechRequest = {
    input: { text: script },
    voice: {
      languageCode,
      name: voiceName,
    },
    audioConfig: {
      audioEncoding: 'MP3',
      speakingRate: 1.0,
      pitch: 0,
      sampleRateHertz: 24000,
    },
  };

  const [response] = await client.synthesizeSpeech(request);
  const audio = response.audioContent;
  if (!audio || audio.length === 0) {
    throw new Error('Google Text-to-Speech returned empty audio');
  }

  const buffer = Buffer.isBuffer(audio) ? audio : Buffer.from(audio as Uint8Array);
  return { buffer, languageCode, voiceName };
}

/**
 * Synthesizes narration to MP3 using Google Cloud Text-to-Speech (Indian English or Hindi neural voices).
 * Writes under `/tmp/audio` on Linux when `AUDIO_OUTPUT_DIR` is unset (actually `{tmpdir}/audio`).
 */
export async function synthesizeScriptToMp3(
  script: string,
  options?: SynthesizeScriptOptions,
): Promise<SynthesizeScriptResult> {
  const trimmed = script.trim();
  if (!trimmed) {
    throw new Error('TTS script is empty');
  }
  const maxChars = maxTtsScriptChars();
  if (trimmed.length > maxChars) {
    throw new Error(`TTS script exceeds ${maxChars} characters (cap via TTS_MAX_SCRIPT_CHARS; Google limit ${GOOGLE_TTS_HARD_CHAR_LIMIT})`);
  }

  const locale: TtsVoiceLocale =
    options?.locale ?? (env.GOOGLE_TTS_LANGUAGE_CODE === 'hi-IN' ? 'hi-IN' : 'en-IN');

  const cached = await tryReadTtsCache(trimmed, locale);
  if (cached) {
    return cached;
  }

  const outputDir = resolveAudioOutputDir();
  await mkdir(outputDir, { recursive: true });
  const cacheDir = path.join(outputDir, 'tts-cache');
  await mkdir(cacheDir, { recursive: true });

  const filePath = env.TTS_CACHE_ENABLED
    ? path.join(cacheDir, `${ttsCacheHash(trimmed, locale)}.mp3`)
    : path.join(outputDir, `tts-${randomUUID()}.mp3`);

  const { buffer, languageCode, voiceName } = await withRetry(
    async () => synthesizeOnce(trimmed, locale),
    { maxAttempts: 3, baseDelayMs: 1000 },
  );

  try {
    await writeFile(filePath, buffer);
  } catch (err) {
    throw new Error(
      `Failed to write MP3 to ${filePath}: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  let durationSeconds = 0;
  try {
    const meta = await parseFile(filePath);
    durationSeconds = meta.format.duration ?? 0;
  } catch {
    // Duration is best-effort; synthesis still succeeded.
    durationSeconds = 0;
  }

  return {
    filePath,
    durationSeconds,
    languageCode,
    voiceName,
  };
}
