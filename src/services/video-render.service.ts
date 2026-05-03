import type { VideoLanguage } from '@prisma/client';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import ffmpegStatic from 'ffmpeg-static';
import { path as ffprobeBinaryPath } from 'ffprobe-static';
import { env } from '../config/env';
import { withRetry } from '../utils/retry';

const execFileAsync = promisify(execFile);

const ALLOWED_PRESETS = new Set([
  'ultrafast',
  'superfast',
  'veryfast',
  'faster',
  'fast',
  'medium',
  'slow',
  'slower',
  'veryslow',
]);

function clampCrf(v: number): number {
  if (!Number.isFinite(v)) return 26;
  return Math.min(51, Math.max(18, Math.round(v)));
}

function resolveEncodePreset(): string {
  const p = env.VIDEO_ENCODE_PRESET.trim().toLowerCase();
  return ALLOWED_PRESETS.has(p) ? p : 'fast';
}

function resolveVideoEncodeCrf(): number {
  return clampCrf(env.VIDEO_ENCODE_CRF);
}

function resolveMuxAudioBitrate(): string {
  const b = env.VIDEO_AUDIO_BITRATE.trim();
  return /^\d+k$/i.test(b) ? b : '96k';
}

export interface RenderAssetInput {
  url: string;
  mediaType: 'video' | 'image';
}

export interface RenderVerticalVideoInput {
  audioPath: string;
  assets: RenderAssetInput[];
  captions: string[];
  /** Selects Devanagari-capable caption font when Hindi/Hinglish. */
  language?: VideoLanguage;
}

export interface RenderVerticalVideoResult {
  outputPath: string;
  durationSeconds: number;
}

function resolveFfmpegPath(): string {
  const p = ffmpegStatic;
  if (!p) {
    throw new Error(
      'ffmpeg-static binary not found. Install ffmpeg-static or install FFmpeg on PATH.',
    );
  }
  return p;
}

function resolveFfprobePath(): string {
  if (!ffprobeBinaryPath || typeof ffprobeBinaryPath !== 'string') {
    throw new Error('ffprobe-static path not found.');
  }
  return ffprobeBinaryPath;
}

function resolveVideoOutputDir(): string {
  const override = env.VIDEO_OUTPUT_DIR.trim();
  if (override) {
    return path.resolve(override);
  }
  return path.join(os.tmpdir(), 'videos');
}

function resolveCaptionFont(): string | undefined {
  const configured = env.CAPTION_FONT_PATH.trim();
  if (configured) {
    return path.resolve(configured);
  }
  if (process.platform === 'win32') {
    return path.join(process.env.SystemRoot ?? 'C:\\Windows', 'Fonts', 'arialbd.ttf');
  }
  return '/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf';
}

/** Prefer Devanagari-capable font for hi / hinglish when configured (else CAPTION_FONT_PATH / OS default). */
function resolveCaptionFontForLanguage(language?: VideoLanguage): string | undefined {
  const lang = language ?? 'hinglish';
  if (lang === 'hi' || lang === 'hinglish') {
    const dev = env.CAPTION_FONT_PATH_DEVANAGARI.trim();
    if (dev) {
      return path.resolve(dev);
    }
  }
  return resolveCaptionFont();
}

/** FFmpeg filter paths on Windows need escaped colons and forward slashes */
function escapeFilterPath(filePath: string): string {
  const normalized = path.resolve(filePath).replace(/\\/g, '/');
  return normalized.replace(/:/g, '\\:');
}

function truncateCaption(text: string, maxLen = 140): string {
  const t = text.trim().replace(/\s+/g, ' ');
  if (t.length <= maxLen) return t;
  return `${t.slice(0, maxLen - 1)}…`;
}

/** Equal split guarantees mux length matches narration.
 * When totalSec/segmentCount is between 2–4s, scenes match typical short-form pacing. */
function computeSegmentDurations(totalSec: number, segmentCount: number): number[] {
  if (segmentCount <= 0) {
    throw new Error('segmentCount must be positive');
  }
  const parts: number[] = [];
  for (let i = 0; i < segmentCount; i++) {
    const start = (totalSec * i) / segmentCount;
    const end = (totalSec * (i + 1)) / segmentCount;
    parts.push(Math.max(0.08, end - start));
  }
  return parts;
}

async function probeAudioDurationSeconds(audioPath: string): Promise<number> {
  const ffprobe = resolveFfprobePath();
  const { stdout } = await execFileAsync(ffprobe, [
    '-v',
    'error',
    '-show_entries',
    'format=duration',
    '-of',
    'default=noprint_wrappers=1:nokey=1',
    audioPath,
  ]);
  const v = parseFloat(String(stdout).trim());
  if (!Number.isFinite(v) || v <= 0) {
    throw new Error(`Could not read audio duration from ${audioPath}`);
  }
  return v;
}

async function downloadToFile(url: string, filePath: string): Promise<void> {
  const res = await fetch(url, { redirect: 'follow' });
  if (!res.ok) {
    throw new Error(`Failed to download asset (${res.status}): ${url}`);
  }
  const buf = Buffer.from(await res.arrayBuffer());
  await writeFile(filePath, buf);
}

function extensionForAsset(asset: RenderAssetInput): string {
  try {
    const u = new URL(asset.url);
    const ext = path.extname(u.pathname).toLowerCase();
    if (ext && ext.length <= 6 && /^\.[a-z0-9]+$/i.test(ext)) {
      return ext;
    }
  } catch {
    /* ignore */
  }
  return asset.mediaType === 'video' ? '.mp4' : '.jpg';
}

function buildKenBurnsDrawtextFilter(opts: {
  captionFile: string;
  frames: number;
  fps: number;
  fontfile?: string;
}): string {
  const { captionFile, frames, fps, fontfile } = opts;
  const safeCap = escapeFilterPath(captionFile);
  const zoompan = `zoompan=z='min(zoom+0.00135\\,1.42)':x='iw/2-(iw/zoom/2)':y='ih/2-(ih/zoom/2)':d=${frames}:s=1080x1920:fps=${fps}`;
  const drawBase = `drawtext=textfile='${safeCap}':reload=1:fontsize=68:fontcolor=white:borderw=5:bordercolor=black@0.95:x=(w-text_w)/2:y=h-text_h-160:line_spacing=12:box=1:boxcolor=black@0.45:boxborderw=24`;
  const draw = fontfile ? `${drawBase}:fontfile='${escapeFilterPath(fontfile)}'` : drawBase;
  return `fps=${fps},scale=1080:1920:force_original_aspect_ratio=increase,crop=1080:1920,setsar=1,${zoompan},format=yuv420p,${draw}`;
}

async function encodeSegment(opts: {
  inputPath: string;
  isVideo: boolean;
  durationSec: number;
  captionPath: string;
  segmentPath: string;
  fps: number;
  fontPath?: string;
}): Promise<void> {
  const ffmpeg = resolveFfmpegPath();
  const frames = Math.max(2, Math.round(opts.durationSec * opts.fps));
  const vf = buildKenBurnsDrawtextFilter({
    captionFile: opts.captionPath,
    frames,
    fps: opts.fps,
    fontfile: opts.fontPath,
  });

  const args: string[] = ['-y'];

  if (opts.isVideo) {
    args.push('-stream_loop', '-1', '-i', opts.inputPath, '-t', String(opts.durationSec));
  } else {
    args.push('-loop', '1', '-i', opts.inputPath, '-t', String(opts.durationSec));
  }

  args.push(
    '-vf',
    vf,
    '-pix_fmt',
    'yuv420p',
    '-an',
    '-c:v',
    'libx264',
    '-preset',
    resolveEncodePreset(),
    '-crf',
    String(resolveVideoEncodeCrf()),
    '-movflags',
    '+faststart',
    opts.segmentPath,
  );

  await execFileAsync(ffmpeg, args, { maxBuffer: 64 * 1024 * 1024 });
}

async function concatSegments(segmentPaths: string[], outputPath: string): Promise<void> {
  const ffmpeg = resolveFfmpegPath();
  const listPath = `${outputPath}.concat.txt`;
  const lines = segmentPaths
    .map((p) => `file '${path.resolve(p).replace(/\\/g, '/').replace(/'/g, `'\\''`)}'`)
    .join('\n');
  await writeFile(listPath, lines, 'utf8');

  await execFileAsync(
    ffmpeg,
    ['-y', '-f', 'concat', '-safe', '0', '-i', listPath, '-c', 'copy', outputPath],
    { maxBuffer: 64 * 1024 * 1024 },
  );

  await rm(listPath, { force: true });
}

async function muxAudio(
  videoOnlyPath: string,
  audioPath: string,
  outputPath: string,
  durationSec: number,
): Promise<void> {
  const ffmpeg = resolveFfmpegPath();
  await execFileAsync(
    ffmpeg,
    [
      '-y',
      '-i',
      videoOnlyPath,
      '-i',
      audioPath,
      '-map',
      '0:v:0',
      '-map',
      '1:a:0',
      '-t',
      String(durationSec),
      '-c:v',
      'libx264',
      '-preset',
      resolveEncodePreset(),
      '-crf',
      String(resolveVideoEncodeCrf()),
      '-c:a',
      'aac',
      '-b:a',
      resolveMuxAudioBitrate(),
      '-movflags',
      '+faststart',
      outputPath,
    ],
    { maxBuffer: 64 * 1024 * 1024 },
  );
}

async function renderVerticalVideoOnce(
  input: RenderVerticalVideoInput,
): Promise<RenderVerticalVideoResult> {
  const fps = env.RENDER_FPS;
  const fontPath = resolveCaptionFontForLanguage(input.language);

  let fontExists = false;
  if (fontPath) {
    try {
      await readFile(fontPath);
      fontExists = true;
    } catch {
      fontExists = false;
    }
  }

  const audioPath = path.resolve(input.audioPath);
  await readFile(audioPath);

  const durationSec = await probeAudioDurationSeconds(audioPath);

  const n = Math.min(input.assets.length, input.captions.length);
  if (n === 0) {
    throw new Error('Need at least one asset and one caption');
  }

  const assets = input.assets.slice(0, n);
  const captions = input.captions.slice(0, n);
  const segmentDurations = computeSegmentDurations(durationSec, n);

  const workDir = await mkdtemp(path.join(os.tmpdir(), 'render-'));
  const segmentPaths: string[] = [];

  try {
    for (let i = 0; i < n; i++) {
      const asset = assets[i]!;
      const capText = truncateCaption(captions[i] ?? '');
      const captionPath = path.join(workDir, `caption_${i}.txt`);
      await writeFile(captionPath, capText, 'utf8');

      const ext = extensionForAsset(asset);
      const rawPath = path.join(workDir, `src_${i}${ext}`);
      await downloadToFile(asset.url, rawPath);

      const segmentPath = path.join(workDir, `seg_${i}.mp4`);
      await encodeSegment({
        inputPath: rawPath,
        isVideo: asset.mediaType === 'video',
        durationSec: segmentDurations[i]!,
        captionPath,
        segmentPath,
        fps,
        fontPath: fontExists ? fontPath : undefined,
      });

      segmentPaths.push(segmentPath);
    }

    const concatPath = path.join(workDir, 'concat_noaudio.mp4');
    await concatSegments(segmentPaths, concatPath);

    const outDir = resolveVideoOutputDir();
    await mkdir(outDir, { recursive: true });
    const outputPath = path.join(outDir, `vertical-${randomUUID()}.mp4`);
    await muxAudio(concatPath, audioPath, outputPath, durationSec);

    return { outputPath, durationSeconds: durationSec };
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
}

/**
 * Builds a 1080×1920 vertical MP4: Ken Burns + captions per scene, muxed with narration audio.
 * Outputs under `{tmpdir}/videos` or `VIDEO_OUTPUT_DIR` (e.g. `/tmp/videos` on Linux).
 */
export async function renderVerticalVideo(
  input: RenderVerticalVideoInput,
): Promise<RenderVerticalVideoResult> {
  return withRetry(() => renderVerticalVideoOnce(input), {
    maxAttempts: 2,
    baseDelayMs: 1500,
  });
}
