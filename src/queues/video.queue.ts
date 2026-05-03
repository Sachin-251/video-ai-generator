import type { JobsOptions } from 'bullmq';
import { Queue } from 'bullmq';
import { getBullMqConnection } from './connection';

export const VIDEO_QUEUE_NAME = 'video' as const;

/** 3 attempts with exponential backoff (shared by pipeline + steps). */
export const VIDEO_PIPELINE_JOB_OPTIONS: JobsOptions = {
  attempts: 3,
  backoff: { type: 'exponential', delay: 2000 },
};

export const videoQueue = new Queue(VIDEO_QUEUE_NAME, {
  connection: getBullMqConnection(),
  defaultJobOptions: VIDEO_PIPELINE_JOB_OPTIONS,
});
