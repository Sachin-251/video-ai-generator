import { VideoLanguage } from '@prisma/client';

/**
 * Payload carried by every step in the video pipeline (BullMQ job.data).
 */
export interface VideoPipelineJobData {
  videoId: string;
  userId: string;
  topic: string;
  /** Omitted on legacy queued jobs — treat as `hinglish`. */
  language?: VideoLanguage;
}

/** Effective language for script/TTS/captions (defaults for older jobs). */
export function resolvePipelineLanguage(language: VideoLanguage | undefined): VideoLanguage {
  return language ?? VideoLanguage.hinglish;
}
