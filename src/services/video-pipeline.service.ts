import { JobStatus, JobType, VideoLanguage, VideoStatus } from '@prisma/client';
import { prisma } from './prisma.service';
import { JOB_NAMES } from '../queues/job-names';
import { enqueueVideoJob } from '../queues/enqueue-video-job';
import {
  appendProgressLog,
  findDbJobByVideoAndType,
  markVideoStatus,
  mergeDbJobLogs,
} from './pipeline-db.service';

export async function createVideoPipelineJob(topic: string, userId: string, language: VideoLanguage) {
  const video = await prisma.video.create({
    data: {
      userId,
      topic,
      language,
      script: '',
      status: VideoStatus.pending,
      jobs: {
        create: [
          { type: JobType.script, status: JobStatus.pending },
          { type: JobType.voice, status: JobStatus.pending },
          { type: JobType.asset_fetch, status: JobStatus.pending },
          { type: JobType.render, status: JobStatus.pending },
          { type: JobType.publish, status: JobStatus.pending },
        ],
      },
    },
  });

  await enqueueVideoJob(
    JOB_NAMES.VIDEO_PIPELINE_JOB,
    {
      videoId: video.id,
      userId,
      topic,
      language,
    },
    { jobId: `${video.id}:${JOB_NAMES.VIDEO_PIPELINE_JOB}` },
  );

  return video;
}

/** Creates multiple pipeline-backed videos (same topic/hook per video) and enqueues each BullMQ job. */
export async function createMultipleVideoPipelineJobs(
  topic: string,
  userId: string,
  count: number,
  language: VideoLanguage,
): Promise<Awaited<ReturnType<typeof createVideoPipelineJob>>[]> {
  if (!Number.isFinite(count) || count < 1 || count > 25) {
    throw new Error('count must be between 1 and 25');
  }
  const results: Awaited<ReturnType<typeof createVideoPipelineJob>>[] = [];
  for (let i = 0; i < count; i++) {
    results.push(await createVideoPipelineJob(topic, userId, language));
  }
  return results;
}

export async function runPipelineOrchestrator(input: {
  videoId: string;
  userId: string;
  topic: string;
  language?: VideoLanguage;
}): Promise<void> {
  const { videoId, userId, topic } = input;

  const video = await prisma.video.findUnique({
    where: { id: videoId },
    select: { language: true },
  });
  const language = input.language ?? video?.language;

  await markVideoStatus(videoId, VideoStatus.processing);

  const scriptRow = await findDbJobByVideoAndType(videoId, JobType.script);
  if (scriptRow) {
    await appendProgressLog(
      scriptRow.id,
      'VIDEO_PIPELINE_JOB started; enqueueing script generation.',
    );
    await mergeDbJobLogs(scriptRow.id, {
      pipeline: { phase: 'orchestrated', at: new Date().toISOString() },
    });
  }

  await enqueueVideoJob(
    JOB_NAMES.SCRIPT_GENERATION,
    { videoId, userId, topic, language },
    { jobId: `${videoId}:${JOB_NAMES.SCRIPT_GENERATION}` },
  );
}
