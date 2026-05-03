import type { JobsOptions } from 'bullmq';
import { VIDEO_PIPELINE_JOB_OPTIONS, videoQueue } from './video.queue';
import type { VideoJobName } from './job-names';
import type { VideoPipelineJobData } from './video.payload';

export async function enqueueVideoJob(
  name: VideoJobName,
  data: VideoPipelineJobData,
  opts?: JobsOptions,
): Promise<void> {
  await videoQueue.add(name, data, {
    ...VIDEO_PIPELINE_JOB_OPTIONS,
    ...opts,
  });
}
