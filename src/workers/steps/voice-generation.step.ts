import type { Job as BullJob } from 'bullmq';
import { JobStatus, JobType } from '@prisma/client';
import { env } from '../../config/env';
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
import { synthesizeScriptToMp3, ttsLocaleForVideoLanguage } from '../../services/tts.service';

export async function processVoiceGeneration(job: BullJob<VideoPipelineJobData>): Promise<void> {
  const { videoId, userId, topic } = job.data;

  const dbJob = await findDbJobByVideoAndType(videoId, JobType.voice);
  if (!dbJob) {
    throw new Error(`Missing voice Job row for video ${videoId}`);
  }

  const video = await prisma.video.findUnique({
    where: { id: videoId },
    select: { script: true, language: true },
  });
  const language = resolvePipelineLanguage(job.data.language ?? video?.language);
  const locale = ttsLocaleForVideoLanguage(language);

  await updateDbJobStatus(dbJob.id, JobStatus.processing, Math.max(0, job.attemptsMade - 1));
  await mergeDbJobLogs(dbJob.id, {
    step: 'voice',
    bullAttempt: job.attemptsMade,
    voiceProfile: `google-tts/${locale}`,
    videoLanguage: language,
  });
  await appendProgressLog(dbJob.id, `Voice synthesis attempt ${job.attemptsMade} started.`);

  if (!video?.script?.trim()) {
    throw new Error(`Video ${videoId} has no script text for TTS`);
  }

  const tts = await synthesizeScriptToMp3(video.script, { locale });

  const maxDur = env.MAX_VIDEO_DURATION_SECONDS;
  if (Number.isFinite(maxDur) && maxDur > 0 && tts.durationSeconds > maxDur) {
    throw new Error(
      `Narration duration ${tts.durationSeconds.toFixed(2)}s exceeds MAX_VIDEO_DURATION_SECONDS (${maxDur}s). Shorten the script or raise the limit.`,
    );
  }

  await mergeDbJobLogs(dbJob.id, {
    phase: 'voice_track_ready',
    audioPath: tts.filePath,
    durationSeconds: tts.durationSeconds,
    voiceName: tts.voiceName,
    languageCode: tts.languageCode,
  });
  await appendProgressLog(
    dbJob.id,
    `Voice saved (${tts.durationSeconds.toFixed(2)}s): ${tts.filePath}`,
  );

  await updateDbJobStatus(dbJob.id, JobStatus.completed, Math.max(0, job.attemptsMade - 1));

  await enqueueVideoJob(
    JOB_NAMES.ASSET_FETCHING,
    { videoId, userId, topic, language },
    { jobId: `${videoId}:${JOB_NAMES.ASSET_FETCHING}` },
  );
}
