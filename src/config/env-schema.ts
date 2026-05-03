import { z } from 'zod';

function boolEnv(defaultVal: boolean): z.ZodType<boolean, z.ZodTypeDef, unknown> {
  return z.preprocess((v) => {
    if (v === undefined || v === '') return defaultVal;
    const s = String(v).toLowerCase();
    if (['1', 'true', 'yes', 'on'].includes(s)) return true;
    if (['0', 'false', 'no', 'off'].includes(s)) return false;
    return defaultVal;
  }, z.boolean());
}

export const EnvSchema = z
  .object({
    NODE_ENV: z.enum(['development', 'production', 'test']).default('development'),
    HOST: z.string().default('0.0.0.0'),
    PORT: z.coerce.number().int().min(1).max(65535).default(3000),
    DATABASE_URL: z.string().min(1, 'DATABASE_URL is required'),

    REDIS_HOST: z.string().default('localhost'),
    REDIS_PORT: z.coerce.number().int().min(1).max(65535).default(6379),

    GEMINI_API_KEY: z.string().default(''),
    OPENAI_API_KEY: z.string().default(''),
    GEMINI_MODEL: z.string().default('gemini-2.0-flash'),
    OPENAI_SCRIPT_MODEL: z.string().default('gpt-4o-mini'),
    SCRIPT_CACHE_TTL_SEC: z.coerce.number().nonnegative().default(604800),
    SCRIPT_CACHE_ENABLED: boolEnv(true),
    SCRIPT_CACHE_VERSION: z.string().default('v2'),

    GOOGLE_CLOUD_CREDENTIALS_JSON: z.string().default(''),
    AUDIO_OUTPUT_DIR: z.string().default(''),
    GOOGLE_TTS_LANGUAGE_CODE: z.string().default('en-IN'),
    GOOGLE_TTS_VOICE_NAME: z.string().default(''),
    TTS_MAX_SCRIPT_CHARS: z.coerce.number().int().positive().default(2500),
    TTS_CACHE_ENABLED: boolEnv(true),
    TTS_CACHE_TTL_SEC: z.coerce.number().nonnegative().default(604800),

    PEXELS_API_KEY: z.string().default(''),
    GEMINI_ASSET_MODEL: z.string().default(''),
    ASSET_CACHE_TTL_SEC: z.coerce.number().nonnegative().default(604800),
    GEMINI_ASSET_MAX_PER_MINUTE: z.coerce.number().int().nonnegative().default(20),
    PEXELS_MAX_PER_MINUTE: z.coerce.number().int().nonnegative().default(60),
    MAX_ASSET_SCENES_PER_JOB: z.coerce.number().int().positive().default(12),
    ASSET_PEXELS_MAX_VIDEO_WIDTH: z.coerce.number().nonnegative().default(1280),
    ASSET_REUSE_IDENTICAL_SCENES: boolEnv(true),

    VIDEO_OUTPUT_DIR: z.string().default(''),
    RENDER_FPS: z.coerce.number().int().positive().default(30),
    CAPTION_FONT_PATH: z.string().default(''),
    /** Preferred font for Hindi / Hinglish Devanagari burn-in captions (falls back to CAPTION_FONT_PATH or OS default). */
    CAPTION_FONT_PATH_DEVANAGARI: z.string().default(''),

    R2_ACCOUNT_ID: z.string().default(''),
    R2_ENDPOINT: z.string().default(''),
    R2_ACCESS_KEY_ID: z.string().default(''),
    R2_SECRET_ACCESS_KEY: z.string().default(''),
    R2_BUCKET: z.string().default(''),
    R2_PUBLIC_BASE_URL: z.string().default(''),
    R2_REGION: z.string().default('auto'),

    SCHEDULER_TIMEZONE: z.string().default('UTC'),
    MAX_SCHEDULED_VIDEOS_PER_DAY: z.coerce.number().int().positive().default(5),
    MAX_VIDEOS_PER_USER_PER_DAY: z.coerce.number().nonnegative().default(0),
    MAX_VIDEOS_DAY_TIMEZONE: z.string().default(''),
    MAX_VIDEO_DURATION_SECONDS: z.coerce.number().nonnegative().default(90),
    MAX_SCRIPT_WORDS: z.coerce.number().nonnegative().default(0),
    VIDEO_ENCODE_CRF: z.coerce.number().default(26),
    VIDEO_ENCODE_PRESET: z.string().default('fast'),
    VIDEO_AUDIO_BITRATE: z.string().default('96k'),
    WORKER_VIDEO_CONCURRENCY: z.coerce.number().int().positive().default(2),

    YOUTUBE_CLIENT_ID: z.string().default(''),
    YOUTUBE_CLIENT_SECRET: z.string().default(''),
    YOUTUBE_OAUTH_REDIRECT_URI: z.string().default(''),
    YOUTUBE_TOKEN_ENCRYPTION_KEY: z.string().default(''),
    YOUTUBE_OAUTH_STATE_SECRET: z.string().default(''),
    YOUTUBE_DEFAULT_PRIVACY: z.string().default('public'),

    APP_PUBLIC_URL: z.string().default(''),
    VIDEO_EXPORT_SIGNING_SECRET: z.string().default(''),
    VIDEO_EXPORT_DIR: z.string().default(''),
    VIDEO_EXPORT_TOKEN_TTL_SEC: z.coerce.number().int().positive().default(86_400),

    /** Winston level */
    LOG_LEVEL: z.enum(['error', 'warn', 'info', 'http', 'verbose', 'debug', 'silly']).default('info'),
    SENTRY_DSN: z.string().default(''),
    SENTRY_TRACES_SAMPLE_RATE: z.coerce.number().min(0).max(1).default(0.05),

    RATE_LIMIT_MAX: z.coerce.number().int().positive().default(120),
    RATE_LIMIT_WINDOW_MS: z.coerce.number().int().positive().default(60_000),

    JWT_SECRET: z
      .string()
      .default('development-only-change-me-32chars-min!!'),
    JWT_EXPIRES_IN: z.string().default('7d'),
    /** Allow X-User-Id without JWT (local/dev only). */
    ALLOW_LEGACY_USER_HEADER: boolEnv(false),
    /** Public POST /auth/register when true */
    AUTH_REGISTER_OPEN: boolEnv(false),
    BCRYPT_ROUNDS: z.coerce.number().int().min(4).max(18).default(12),
    AUTH_LOGIN_RATE_LIMIT_MAX: z.coerce.number().int().positive().default(20),
    AUTH_LOGIN_RATE_LIMIT_WINDOW_MS: z.coerce.number().int().positive().default(900_000),
  })
  .superRefine((data, ctx) => {
    if (!data.ALLOW_LEGACY_USER_HEADER && (!data.JWT_SECRET || data.JWT_SECRET.length < 32)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message:
          'JWT_SECRET must be at least 32 characters when ALLOW_LEGACY_USER_HEADER is false',
        path: ['JWT_SECRET'],
      });
    }
    if (data.NODE_ENV === 'production' && data.ALLOW_LEGACY_USER_HEADER) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message:
          'ALLOW_LEGACY_USER_HEADER must be false in production (use JWT only)',
        path: ['ALLOW_LEGACY_USER_HEADER'],
      });
    }
  });

export type Env = z.infer<typeof EnvSchema>;

export function loadEnv(raw: NodeJS.ProcessEnv = process.env): Env {
  const parsed = EnvSchema.safeParse(raw);
  if (!parsed.success) {
    console.error('[env]', parsed.error.flatten().fieldErrors);
    console.error(parsed.error.message);
    throw new Error('Environment validation failed — check logs above.');
  }
  return parsed.data;
}
