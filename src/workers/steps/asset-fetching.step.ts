import type { Job as BullJob } from 'bullmq';
import { JobStatus, JobType } from '@prisma/client';
import { JOB_NAMES } from '../../queues/job-names';
import { resolvePipelineLanguage, type VideoPipelineJobData } from '../../queues/video.payload';
import { enqueueVideoJob } from '../../queues/enqueue-video-job';
import { fetchAssetsForScenes } from '../../services/asset-fetch.service';
import {
  appendProgressLog,
  findDbJobByVideoAndType,
  mergeDbJobLogs,
  updateDbJobStatus,
} from '../../services/pipeline-db.service';
import { prisma } from '../../services/prisma.service';

function parseScenesFromScriptJobLogs(logs: unknown): string[] {
  if (!logs || typeof logs !== 'object' || Array.isArray(logs)) {
    return [];
  }
  const raw = (logs as Record<string, unknown>).scenes;
  if (!Array.isArray(raw)) {
    return [];
  }
  return raw.filter((x): x is string => typeof x === 'string' && x.trim().length > 0);
}

export async function processAssetFetching(job: BullJob<VideoPipelineJobData>): Promise<void> {
  const { videoId, userId, topic } = job.data;

  const dbJob = await findDbJobByVideoAndType(videoId, JobType.asset_fetch);
  if (!dbJob) {
    throw new Error(`Missing asset_fetch Job row for video ${videoId}`);
  }

  const videoRow = await prisma.video.findUnique({
    where: { id: videoId },
    select: { topic: true, language: true },
  });
  const language = resolvePipelineLanguage(job.data.language ?? videoRow?.language);

  await updateDbJobStatus(dbJob.id, JobStatus.processing, Math.max(0, job.attemptsMade - 1));
  await mergeDbJobLogs(dbJob.id, {
    step: 'asset_fetch',
    bullAttempt: job.attemptsMade,
  });
  await appendProgressLog(dbJob.id, `Asset fetch attempt ${job.attemptsMade} started.`);

  const scriptJob = await findDbJobByVideoAndType(videoId, JobType.script);
  const scenes = parseScenesFromScriptJobLogs(scriptJob?.logs);

  const sceneAssets = await fetchAssetsForScenes(scenes, videoRow?.topic ?? topic);

  await mergeDbJobLogs(dbJob.id, {
    phase: 'assets_resolved',
    sceneAssets,
    urls: sceneAssets.map((a) => a.url),
    cacheHits: sceneAssets.filter((a) => a.cached).length,
  });
  await appendProgressLog(
    dbJob.id,
    `Resolved ${sceneAssets.length} assets (${sceneAssets.filter((a) => a.mediaType === 'video').length} video, ${sceneAssets.filter((a) => a.mediaType === 'image').length} image).`,
  );

  await updateDbJobStatus(dbJob.id, JobStatus.completed, Math.max(0, job.attemptsMade - 1));

  await enqueueVideoJob(
    JOB_NAMES.VIDEO_RENDERING,
    { videoId, userId, topic, language },
    { jobId: `${videoId}:${JOB_NAMES.VIDEO_RENDERING}` },
  );
}
