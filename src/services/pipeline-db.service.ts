import { JobStatus, JobType, Prisma, VideoStatus } from '@prisma/client';
import { prisma } from './prisma.service';
import { JOB_NAMES, type VideoJobName } from '../queues/job-names';

export async function markVideoStatus(videoId: string, status: VideoStatus): Promise<void> {
  await prisma.video.update({
    where: { id: videoId },
    data: { status },
  });
}

export async function findDbJobByVideoAndType(videoId: string, type: JobType) {
  return prisma.job.findFirst({
    where: { videoId, type },
  });
}

export async function updateDbJobStatus(
  jobId: string,
  status: JobStatus,
  retryCount?: number,
): Promise<void> {
  await prisma.job.update({
    where: { id: jobId },
    data: {
      status,
      ...(retryCount !== undefined ? { retryCount } : {}),
    },
  });
}

export async function mergeDbJobLogs(jobId: string, patch: Record<string, unknown>): Promise<void> {
  const row = await prisma.job.findUnique({
    where: { id: jobId },
    select: { logs: true },
  });
  const base =
    row?.logs && typeof row.logs === 'object' && !Array.isArray(row.logs)
      ? (row.logs as Record<string, unknown>)
      : {};
  await prisma.job.update({
    where: { id: jobId },
    data: {
      logs: { ...base, ...patch } as Prisma.InputJsonValue,
    },
  });
}

export async function appendProgressLog(jobId: string, message: string): Promise<void> {
  await prisma.log.create({
    data: {
      jobId,
      message,
      timestamp: new Date(),
    },
  });
}

const BULL_TO_DB_JOB_TYPE: Partial<Record<VideoJobName, JobType>> = {
  [JOB_NAMES.SCRIPT_GENERATION]: JobType.script,
  [JOB_NAMES.VOICE_GENERATION]: JobType.voice,
  [JOB_NAMES.ASSET_FETCHING]: JobType.asset_fetch,
  [JOB_NAMES.VIDEO_RENDERING]: JobType.render,
  [JOB_NAMES.PUBLISHING]: JobType.publish,
};

export async function handleTerminalVideoJobFailure(
  jobName: VideoJobName,
  videoId: string,
  error: Error,
): Promise<void> {
  const mappedType = BULL_TO_DB_JOB_TYPE[jobName];
  if (mappedType) {
    const dbJob = await findDbJobByVideoAndType(videoId, mappedType);
    if (dbJob) {
      await updateDbJobStatus(dbJob.id, JobStatus.failed);
      await mergeDbJobLogs(dbJob.id, {
        terminalError: error.message,
        failedAt: new Date().toISOString(),
      });
      await appendProgressLog(dbJob.id, `Failed permanently after retries: ${error.message}`);
    }
  }

  await markVideoStatus(videoId, VideoStatus.failed);
}

export async function handleTerminalPipelineFailure(videoId: string, error: Error): Promise<void> {
  await markVideoStatus(videoId, VideoStatus.failed);
  const scriptJob = await findDbJobByVideoAndType(videoId, JobType.script);
  if (scriptJob) {
    await appendProgressLog(
      scriptJob.id,
      `Pipeline aborted before steps completed: ${error.message}`,
    );
  }
}
