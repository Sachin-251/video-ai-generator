import type { Job as BullJob } from 'bullmq';
import { JobStatus, JobType, VideoStatus } from '@prisma/client';
import type { VideoPipelineJobData } from '../queues/video.payload';
import { env } from '../config/env';
import { prisma } from './prisma.service';
import {
  appendProgressLog,
  findDbJobByVideoAndType,
  mergeDbJobLogs,
  markVideoStatus,
  updateDbJobStatus,
} from './pipeline-db.service';
import { isYoutubeOAuthConfigured } from './youtube-oauth.service';
import { deriveTagsFromHook, uploadYoutubeShortVideo } from './youtube-upload.service';

function envYoutubePrivacy(): string {
  const p = env.YOUTUBE_DEFAULT_PRIVACY.trim().toLowerCase();
  if (p === 'public' || p === 'private' || p === 'unlisted') {
    return p;
  }
  return 'public';
}

/**
 * Runs DB publish step for a video (used by pipeline worker and delayed scheduler worker).
 */
export async function executePublishStep(videoId: string, attemptsMade: number): Promise<void> {
  const dbJob = await findDbJobByVideoAndType(videoId, JobType.publish);
  if (!dbJob) {
    throw new Error(`Missing publish Job row for video ${videoId}`);
  }

  await updateDbJobStatus(dbJob.id, JobStatus.processing, Math.max(0, attemptsMade - 1));
  await mergeDbJobLogs(dbJob.id, {
    step: 'publish',
    bullAttempt: attemptsMade,
    targets: ['youtube', 'internal-catalog'],
  });
  await appendProgressLog(dbJob.id, `Publishing attempt ${attemptsMade} started.`);

  const video = await prisma.video.findUnique({
    where: { id: videoId },
    select: { videoUrl: true, userId: true, topic: true, script: true },
  });
  if (!video?.videoUrl) {
    throw new Error('Cannot publish: videoUrl missing');
  }

  let youtubeShortUrl: string | undefined;
  let youtubeVideoId: string | undefined;

  const credential = await prisma.youTubeCredential.findUnique({
    where: { userId: video.userId },
  });

  if (credential && isYoutubeOAuthConfigured()) {
    const hook = video.topic.trim().slice(0, 100);
    const tags = deriveTagsFromHook(video.topic);
    const yt = await uploadYoutubeShortVideo({
      userId: video.userId,
      videoSourcePathOrUrl: video.videoUrl,
      title: hook || 'Short',
      description: video.script.trim().slice(0, 4500),
      tags,
    });
    youtubeVideoId = yt.videoId;
    youtubeShortUrl = yt.shortsUrl;
    await appendProgressLog(dbJob.id, `YouTube Short uploaded: ${yt.shortsUrl}`);
  } else {
    await appendProgressLog(
      dbJob.id,
      'YouTube upload skipped (no linked channel or OAuth not configured).',
    );
  }

  await mergeDbJobLogs(dbJob.id, {
    phase: 'published',
    publicUrl: youtubeShortUrl ?? video.videoUrl,
    visibility: envYoutubePrivacy(),
    ...(youtubeVideoId && { youtubeVideoId }),
    ...(youtubeShortUrl && { youtubeShortUrl }),
  });

  await updateDbJobStatus(dbJob.id, JobStatus.completed, Math.max(0, attemptsMade - 1));
  await markVideoStatus(videoId, VideoStatus.completed);
}

export async function processPublishing(job: BullJob<VideoPipelineJobData>): Promise<void> {
  await executePublishStep(job.data.videoId, job.attemptsMade);
}
