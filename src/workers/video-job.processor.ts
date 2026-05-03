import type { Job as BullJob } from 'bullmq';
import { JOB_NAMES } from '../queues/job-names';
import type { VideoPipelineJobData } from '../queues/video.payload';
import { runPipelineOrchestrator } from '../services/video-pipeline.service';
import { processAssetFetching } from './steps/asset-fetching.step';
import { processPublishing } from './steps/publishing.step';
import { processScriptGeneration } from './steps/script-generation.step';
import { processVideoRendering } from './steps/video-rendering.step';
import { processVoiceGeneration } from './steps/voice-generation.step';

export async function processVideoQueueJob(job: BullJob<VideoPipelineJobData>): Promise<void> {
  switch (job.name) {
    case JOB_NAMES.VIDEO_PIPELINE_JOB:
      await runPipelineOrchestrator(job.data);
      return;
    case JOB_NAMES.SCRIPT_GENERATION:
      await processScriptGeneration(job);
      return;
    case JOB_NAMES.VOICE_GENERATION:
      await processVoiceGeneration(job);
      return;
    case JOB_NAMES.ASSET_FETCHING:
      await processAssetFetching(job);
      return;
    case JOB_NAMES.VIDEO_RENDERING:
      await processVideoRendering(job);
      return;
    case JOB_NAMES.PUBLISHING:
      await processPublishing(job);
      return;
    default:
      throw new Error(`Unsupported video queue job name: ${job.name}`);
  }
}
