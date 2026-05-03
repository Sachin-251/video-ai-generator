import type { Job as BullJob } from 'bullmq';
import { JobStatus, JobType } from '@prisma/client';
import { JOB_NAMES } from '../../queues/job-names';
import { resolvePipelineLanguage, type VideoPipelineJobData } from '../../queues/video.payload';
import { enqueueVideoJob } from '../../queues/enqueue-video-job';
import {
  appendProgressLog,
  findDbJobByVideoAndType,
  mergeDbJobLogs,
  updateDbJobStatus,
} from '../../services/pipeline-db.service';
import { prisma } from '../../services/prisma.service';
import { renderVerticalVideo, type RenderAssetInput } from '../../services/video-render.service';

function parseAudioPathFromLogs(logs: unknown): string | null {
  if (!logs || typeof logs !== 'object' || Array.isArray(logs)) {
    return null;
  }
  const v = (logs as Record<string, unknown>).audioPath;
  return typeof v === 'string' && v.length > 0 ? v : null;
}

function parseSceneAssetsFromLogs(logs: unknown): RenderAssetInput[] {
  if (!logs || typeof logs !== 'object' || Array.isArray(logs)) {
    return [];
  }
  const raw = (logs as Record<string, unknown>).sceneAssets;
  if (!Array.isArray(raw)) {
    return [];
  }
  const out: RenderAssetInput[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const o = item as Record<string, unknown>;
    const url = o.url;
    const mediaType = o.mediaType;
    if (typeof url !== 'string' || url.length === 0) continue;
    out.push({
      url,
      mediaType: mediaType === 'video' ? 'video' : 'image',
    });
  }
  return out;
}

function parseScenesFromScriptLogs(logs: unknown): string[] {
  if (!logs || typeof logs !== 'object' || Array.isArray(logs)) {
    return [];
  }
  const raw = (logs as Record<string, unknown>).scenes;
  if (!Array.isArray(raw)) {
    return [];
  }
  return raw.filter((x): x is string => typeof x === 'string' && x.trim().length > 0);
}

export async function processVideoRendering(job: BullJob<VideoPipelineJobData>): Promise<void> {
  const { videoId, userId, topic } = job.data;

  const dbJob = await findDbJobByVideoAndType(videoId, JobType.render);
  if (!dbJob) {
    throw new Error(`Missing render Job row for video ${videoId}`);
  }

  const videoRow = await prisma.video.findUnique({
    where: { id: videoId },
    select: { language: true },
  });
  const language = resolvePipelineLanguage(job.data.language ?? videoRow?.language);

  await updateDbJobStatus(dbJob.id, JobStatus.processing, Math.max(0, job.attemptsMade - 1));
  await mergeDbJobLogs(dbJob.id, {
    step: 'render',
    bullAttempt: job.attemptsMade,
    preset: '1080x1920_vertical_h264',
    videoLanguage: language,
  });
  await appendProgressLog(dbJob.id, `Render attempt ${job.attemptsMade} started.`);

  const voiceJob = await findDbJobByVideoAndType(videoId, JobType.voice);
  const assetJob = await findDbJobByVideoAndType(videoId, JobType.asset_fetch);
  const scriptJob = await findDbJobByVideoAndType(videoId, JobType.script);

  const audioPath = parseAudioPathFromLogs(voiceJob?.logs);
  if (!audioPath) {
    throw new Error(`Missing narration audio path on voice job for video ${videoId}`);
  }

  const assets = parseSceneAssetsFromLogs(assetJob?.logs);
  const captions = parseScenesFromScriptLogs(scriptJob?.logs);
  if (assets.length === 0 || captions.length === 0) {
    throw new Error(`Missing scene assets or captions for video ${videoId}`);
  }

  const rendered = await renderVerticalVideo({
    audioPath,
    assets,
    captions,
    language,
  });

  const videoUrl = rendered.outputPath;
  const videoMeta = await prisma.video.update({
    where: { id: videoId },
    data: { videoUrl },
    select: { publishAt: true },
  });

  await mergeDbJobLogs(dbJob.id, {
    phase: 'mux_complete',
    videoUrl,
    durationSeconds: rendered.durationSeconds,
    renderOutputPath: rendered.outputPath,
  });
  await appendProgressLog(dbJob.id, `Rendered vertical video: ${videoUrl}`);

  await updateDbJobStatus(dbJob.id, JobStatus.completed, Math.max(0, job.attemptsMade - 1));

  const deferPublish =
    videoMeta.publishAt != null && videoMeta.publishAt.getTime() > Date.now() + 5_000;

  if (deferPublish) {
    await mergeDbJobLogs(dbJob.id, {
      publishDeferredUntil: videoMeta.publishAt!.toISOString(),
    });
    await appendProgressLog(
      dbJob.id,
      `Publish deferred until ${videoMeta.publishAt!.toISOString()} (BullMQ publish-schedule).`,
    );
    return;
  }

  await enqueueVideoJob(
    JOB_NAMES.PUBLISHING,
    { videoId, userId, topic, language },
    { jobId: `${videoId}:${JOB_NAMES.PUBLISHING}` },
  );
}
