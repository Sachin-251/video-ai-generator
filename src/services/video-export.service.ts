import { copyFile, mkdir, rename, stat } from 'node:fs/promises';
import { createWriteStream } from 'node:fs';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { VideoStatus } from '@prisma/client';
import { env } from '../config/env';
import { prisma } from './prisma.service';
import { buildInstagramExportCopy } from './instagram-export-copy.service';

function isHttpUrl(s: string): boolean {
  return /^https?:\/\//i.test(s.trim());
}

async function fileExists(p: string): Promise<boolean> {
  try {
    await stat(p);
    return true;
  } catch {
    return false;
  }
}

export type ExportDownloadSource =
  | { kind: 'filesystem'; absolutePath: string; savedCopy: boolean }
  | { kind: 'remote'; url: string };

/**
 * When VIDEO_EXPORT_DIR is set, copies or downloads the MP4 once into `{dir}/{videoId}.mp4`.
 * Otherwise returns the local render path or remote URL for streaming at download time.
 */
export async function resolveExportDownloadSource(
  videoId: string,
  videoUrl: string,
): Promise<ExportDownloadSource> {
  const trimmed = videoUrl.trim();
  const exportDir = env.VIDEO_EXPORT_DIR.trim();

  if (exportDir) {
    await mkdir(exportDir, { recursive: true });
    const dest = path.join(exportDir, `${videoId}.mp4`);
    if (!(await fileExists(dest))) {
      if (isHttpUrl(trimmed)) {
        const res = await fetch(trimmed);
        if (!res.ok || !res.body) {
          throw new Error(`Failed to fetch video for export (${res.status})`);
        }
        const tmp = `${dest}.part`;
        const webStream = res.body as import('node:stream/web').ReadableStream;
        await pipeline(Readable.fromWeb(webStream), createWriteStream(tmp));
        await rename(tmp, dest);
      } else {
        const src = path.resolve(trimmed);
        await stat(src);
        await copyFile(src, dest);
      }
    }
    return { kind: 'filesystem', absolutePath: dest, savedCopy: true };
  }

  if (isHttpUrl(trimmed)) {
    return { kind: 'remote', url: trimmed };
  }

  const src = path.resolve(trimmed);
  await stat(src);
  return { kind: 'filesystem', absolutePath: src, savedCopy: false };
}

export interface VideoExportPayload {
  strategy: 'instagram_reels_manual_export';
  videoId: string;
  status: VideoStatus;
  instagram: ReturnType<typeof buildInstagramExportCopy>;
  downloadSource: ExportDownloadSource;
}

export async function loadVideoExportPayload(videoId: string): Promise<VideoExportPayload> {
  const video = await prisma.video.findUnique({
    where: { id: videoId },
    select: { id: true, status: true, topic: true, script: true, videoUrl: true },
  });

  if (!video) {
    throw new Error('Video not found');
  }

  if (!video.videoUrl?.trim()) {
    throw new Error('Video file not ready yet — rendering may still be in progress.');
  }

  const instagram = buildInstagramExportCopy(video.topic, video.script);
  const downloadSource = await resolveExportDownloadSource(video.id, video.videoUrl);

  return {
    strategy: 'instagram_reels_manual_export',
    videoId: video.id,
    status: video.status,
    instagram,
    downloadSource,
  };
}

export function buildAbsoluteDownloadUrl(publicBase: string, videoId: string, token: string): string {
  const base = publicBase.replace(/\/$/, '');
  const q = new URLSearchParams({ token });
  return `${base}/videos/${encodeURIComponent(videoId)}/download?${q.toString()}`;
}

export function resolvePublicBaseUrl(
  appPublicUrl: string,
  forwardedProto: string | undefined,
  hostHeader: string | undefined,
): string {
  const configured = appPublicUrl.trim();
  if (configured) {
    return configured.replace(/\/$/, '');
  }
  const host = hostHeader?.split(',')[0]?.trim();
  const proto = (forwardedProto ?? 'http').split(',')[0]?.trim().replace(/:$/, '') || 'http';
  if (host && /^[\w.-]+(?::\d+)?$/.test(host)) {
    return `${proto}://${host}`;
  }
  return `http://127.0.0.1:${env.PORT}`;
}
