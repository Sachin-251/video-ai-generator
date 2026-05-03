import '../config/env';
import { Worker } from 'bullmq';
import { env } from '../config/env';
import { getBullMqConnection } from '../queues/connection';
import { JOB_NAMES, type VideoJobName } from '../queues/job-names';
import type { VideoPipelineJobData } from '../queues/video.payload';
import {
  PUBLISH_SCHEDULE_QUEUE_NAME,
  SCHEDULED_PUBLISH_JOB_NAME,
  type ScheduledPublishJobData,
} from '../queues/publish-schedule.queue';
import { VIDEO_PIPELINE_JOB_OPTIONS, VIDEO_QUEUE_NAME } from '../queues/video.queue';
import {
  handleTerminalPipelineFailure,
  handleTerminalVideoJobFailure,
} from '../services/pipeline-db.service';
import { executePublishStep } from '../services/publish.service';
import { processVideoQueueJob } from './video-job.processor';

function workerVideoConcurrency(): number {
  const n = env.WORKER_VIDEO_CONCURRENCY;
  if (!Number.isFinite(n) || n < 1) {
    return 2;
  }
  return Math.min(32, Math.floor(n));
}

async function main(): Promise<void> {
  const connection = getBullMqConnection();

  const videoWorker = new Worker<VideoPipelineJobData>(
    VIDEO_QUEUE_NAME,
    async (job) => processVideoQueueJob(job),
    {
      connection,
      concurrency: workerVideoConcurrency(),
    },
  );

  const scheduleWorker = new Worker<ScheduledPublishJobData>(
    PUBLISH_SCHEDULE_QUEUE_NAME,
    async (job) => {
      if (job.name === SCHEDULED_PUBLISH_JOB_NAME) {
        await executePublishStep(job.data.videoId, job.attemptsMade);
      }
    },
    {
      connection,
      concurrency: 2,
    },
  );

  videoWorker.on('completed', (job) => {
    console.info(`[video-worker] ${job.name} ${job.id} completed`);
  });

  videoWorker.on('failed', async (job, err) => {
    console.error(`[video-worker] ${job?.name} ${job?.id} failed`, err);

    if (!job?.data?.videoId) {
      return;
    }

    const maxAttempts = job.opts.attempts ?? VIDEO_PIPELINE_JOB_OPTIONS.attempts ?? 3;
    if (job.attemptsMade < maxAttempts) {
      return;
    }

    const error = err instanceof Error ? err : new Error(String(err));
    const name = job.name as VideoJobName;

    if (name === JOB_NAMES.VIDEO_PIPELINE_JOB) {
      await handleTerminalPipelineFailure(job.data.videoId, error);
      return;
    }

    await handleTerminalVideoJobFailure(name, job.data.videoId, error);
  });

  scheduleWorker.on('completed', (job) => {
    console.info(`[publish-schedule-worker] ${job.name} ${job.id} completed`);
  });

  scheduleWorker.on('failed', (job, err) => {
    console.error(`[publish-schedule-worker] ${job?.name} ${job?.id} failed`, err);
  });

  const shutdown = async (signal: string): Promise<void> => {
    console.info(`[workers] ${signal}, closing`);
    await Promise.all([videoWorker.close(), scheduleWorker.close()]);
    process.exit(0);
  };

  process.once('SIGINT', () => void shutdown('SIGINT'));
  process.once('SIGTERM', () => void shutdown('SIGTERM'));
}

main().catch((err) => {
  console.error('[workers] fatal', err);
  process.exit(1);
});
