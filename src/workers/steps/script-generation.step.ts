import type { Job as BullJob } from 'bullmq';
import { JobStatus, JobType } from '@prisma/client';
import { JOB_NAMES } from '../../queues/job-names';
import { resolvePipelineLanguage, type VideoPipelineJobData } from '../../queues/video.payload';
import { enqueueVideoJob } from '../../queues/enqueue-video-job';
import { env } from '../../config/env';
import { prisma } from '../../services/prisma.service';
import { generateViralScript } from '../../services/script-generation.service';
import {
  appendProgressLog,
  findDbJobByVideoAndType,
  mergeDbJobLogs,
  updateDbJobStatus,
} from '../../services/pipeline-db.service';

export async function processScriptGeneration(job: BullJob<VideoPipelineJobData>): Promise<void> {
  const { videoId, userId, topic } = job.data;

  const dbJob = await findDbJobByVideoAndType(videoId, JobType.script);
  if (!dbJob) {
    throw new Error(`Missing script Job row for video ${videoId}`);
  }

  const videoMeta = await prisma.video.findUnique({
    where: { id: videoId },
    select: { language: true },
  });
  const language = resolvePipelineLanguage(job.data.language ?? videoMeta?.language);

  await updateDbJobStatus(dbJob.id, JobStatus.processing, Math.max(0, job.attemptsMade - 1));
  await mergeDbJobLogs(dbJob.id, {
    step: 'script',
    bullAttempt: job.attemptsMade,
    startedAt: new Date().toISOString(),
    language,
  });
  await appendProgressLog(dbJob.id, `Script generation attempt ${job.attemptsMade} started.`);

  const generated = await generateViralScript(topic, language);

  const wordCount = generated.script.split(/\s+/).filter(Boolean).length;

  const maxWords = env.MAX_SCRIPT_WORDS;
  if (Number.isFinite(maxWords) && maxWords > 0 && wordCount > maxWords) {
    throw new Error(
      `Script word count ${wordCount} exceeds MAX_SCRIPT_WORDS (${maxWords}). Tighten the prompt or raise the limit.`,
    );
  }

  await prisma.video.update({
    where: { id: videoId },
    data: { script: generated.script },
  });

  await mergeDbJobLogs(dbJob.id, {
    phase: 'script_ready',
    hook: generated.hook,
    hookRanking: generated.hookRanking,
    hookAlternatives: generated.hookAlternatives,
    scenes: generated.scenes,
    wordCount,
    llmProvider: generated.provider,
    cacheHit: generated.cached,
    language,
  });
  await appendProgressLog(dbJob.id, 'Script saved on Video record.');

  await updateDbJobStatus(dbJob.id, JobStatus.completed, Math.max(0, job.attemptsMade - 1));

  await enqueueVideoJob(
    JOB_NAMES.VOICE_GENERATION,
    { videoId, userId, topic, language },
    { jobId: `${videoId}:${JOB_NAMES.VOICE_GENERATION}` },
  );
}
