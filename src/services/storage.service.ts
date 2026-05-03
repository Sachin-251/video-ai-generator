import { createReadStream } from 'node:fs';
import { stat, unlink } from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { S3Client } from '@aws-sdk/client-s3';
import { Upload } from '@aws-sdk/lib-storage';
import { env } from '../config/env';
import { withRetry } from '../utils/retry';

export interface UploadVideoResult {
  /** HTTPS URL served via your R2 public bucket / custom domain */
  url: string;
  /** Object key in the bucket */
  key: string;
}

let s3Client: S3Client | null = null;

function assertR2Configured(): void {
  const missing: string[] = [];
  if (!env.R2_ACCESS_KEY_ID.trim()) missing.push('R2_ACCESS_KEY_ID');
  if (!env.R2_SECRET_ACCESS_KEY.trim()) missing.push('R2_SECRET_ACCESS_KEY');
  if (!env.R2_BUCKET.trim()) missing.push('R2_BUCKET');
  if (!env.R2_PUBLIC_BASE_URL.trim()) missing.push('R2_PUBLIC_BASE_URL');
  if (!env.R2_ENDPOINT.trim() && !env.R2_ACCOUNT_ID.trim()) {
    missing.push('R2_ENDPOINT or R2_ACCOUNT_ID');
  }
  if (missing.length > 0) {
    throw new Error(`R2 storage is not configured. Missing: ${missing.join(', ')}`);
  }
}

function resolveR2Endpoint(): string {
  const explicit = env.R2_ENDPOINT.trim();
  if (explicit) {
    return explicit;
  }
  const accountId = env.R2_ACCOUNT_ID.trim();
  return `https://${accountId}.r2.cloudflarestorage.com`;
}

function getS3Client(): S3Client {
  if (!s3Client) {
    s3Client = new S3Client({
      region: env.R2_REGION.trim() || 'auto',
      endpoint: resolveR2Endpoint(),
      credentials: {
        accessKeyId: env.R2_ACCESS_KEY_ID.trim(),
        secretAccessKey: env.R2_SECRET_ACCESS_KEY.trim(),
      },
      forcePathStyle: true,
    });
  }
  return s3Client;
}

export function buildPublicVideoUrl(objectKey: string): string {
  const base = env.R2_PUBLIC_BASE_URL.trim().replace(/\/$/, '');
  const key = objectKey.replace(/^\/+/, '');
  return `${base}/${key}`;
}

async function safeUnlink(filePath: string): Promise<void> {
  try {
    await unlink(filePath);
  } catch {
    /* ignore missing file or EPERM */
  }
}

/**
 * Uploads a local MP4 to Cloudflare R2 (multipart when needed), returns the public URL,
 * then deletes the local file by default. Upload is retried with exponential backoff.
 */
export async function uploadVideoFromPath(
  localPath: string,
  options?: {
    /** Defaults to videos/<uuid>.mp4 */
    objectKey?: string;
    /** Default true — remove local temp after successful upload */
    deleteLocal?: boolean;
  },
): Promise<UploadVideoResult> {
  assertR2Configured();

  const resolved = path.resolve(localPath);
  await stat(resolved);

  const ext = path.extname(resolved).toLowerCase() || '.mp4';
  const key = options?.objectKey?.replace(/^\/+/, '') ?? `videos/${randomUUID()}${ext}`;

  const bucket = env.R2_BUCKET.trim();

  await withRetry(
    async () => {
      const body = createReadStream(resolved);
      const upload = new Upload({
        client: getS3Client(),
        params: {
          Bucket: bucket,
          Key: key,
          Body: body,
          ContentType: 'video/mp4',
        },
      });
      await upload.done();
    },
    { maxAttempts: 3, baseDelayMs: 1200 },
  );

  const url = buildPublicVideoUrl(key);

  if (options?.deleteLocal !== false) {
    await safeUnlink(resolved);
  }

  return { url, key };
}
