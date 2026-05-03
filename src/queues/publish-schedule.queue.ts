import type { JobsOptions } from 'bullmq';
import { Queue } from 'bullmq';
import { getBullMqConnection } from './connection';

export const PUBLISH_SCHEDULE_QUEUE_NAME = 'publish-schedule' as const;

export const SCHEDULED_PUBLISH_JOB_NAME = 'SCHEDULED_PUBLISH_VIDEO' as const;

export interface ScheduledPublishJobData {
  videoId: string;
}

const SCHEDULE_QUEUE_JOB_OPTIONS: JobsOptions = {
  attempts: 3,
  backoff: { type: 'exponential', delay: 3000 },
};

export const publishScheduleQueue = new Queue(PUBLISH_SCHEDULE_QUEUE_NAME, {
  connection: getBullMqConnection(),
  defaultJobOptions: SCHEDULE_QUEUE_JOB_OPTIONS,
});

export function scheduledPublishJobId(videoId: string): string {
  return `publish-schedule:${videoId}`;
}
