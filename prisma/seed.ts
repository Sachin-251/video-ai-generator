import 'dotenv/config';
import bcrypt from 'bcryptjs';
import {
  JobStatus,
  JobType,
  PrismaClient,
  VideoStatus,
} from '@prisma/client';

const prisma = new PrismaClient();

async function main(): Promise<void> {
  await prisma.log.deleteMany();
  await prisma.job.deleteMany();
  await prisma.video.deleteMany();
  await prisma.user.deleteMany();

  const passwordHash = bcrypt.hashSync('changeme', 12);

  const user = await prisma.user.create({
    data: {
      email: 'creator@example.com',
      plan: 'pro',
      passwordHash,
    },
  });

  const video = await prisma.video.create({
    data: {
      userId: user.id,
      topic: 'Ten tips for better thumbnails',
      script:
        'Hey everyone, welcome back. Today we are breaking down ten practical tips you can use this week to improve your thumbnails and lift your click-through rate.',
      status: VideoStatus.processing,
      videoUrl: null,
    },
  });

  const scriptJob = await prisma.job.create({
    data: {
      videoId: video.id,
      type: JobType.script,
      status: JobStatus.completed,
      retryCount: 0,
      logs: {
        phase: 'complete',
        model: 'gpt-4.1-mini',
        tokenEstimate: 812,
      },
    },
  });

  const voiceJob = await prisma.job.create({
    data: {
      videoId: video.id,
      type: JobType.voice,
      status: JobStatus.processing,
      retryCount: 1,
      logs: {
        attempts: [{ at: new Date().toISOString(), detail: 'retry after timeout' }],
      },
    },
  });

  await prisma.job.create({
    data: {
      videoId: video.id,
      type: JobType.asset_fetch,
      status: JobStatus.pending,
      retryCount: 0,
      logs: { note: 'awaiting voice completion' },
    },
  });

  await prisma.job.create({
    data: {
      videoId: video.id,
      type: JobType.render,
      status: JobStatus.pending,
      retryCount: 0,
      logs: {},
    },
  });

  await prisma.job.create({
    data: {
      videoId: video.id,
      type: JobType.publish,
      status: JobStatus.pending,
      retryCount: 0,
      logs: { queued: true },
    },
  });

  const base = new Date('2026-05-01T12:00:00.000Z');

  await prisma.log.createMany({
    data: [
      {
        jobId: scriptJob.id,
        message: 'Fetched user preferences and tone guidelines.',
        timestamp: new Date(base.getTime()),
      },
      {
        jobId: scriptJob.id,
        message: 'Draft script approved by pipeline validator.',
        timestamp: new Date(base.getTime() + 45_000),
      },
      {
        jobId: voiceJob.id,
        message: 'TTS provider accepted job; synthesizing audio.',
        timestamp: new Date(base.getTime() + 120_000),
      },
    ],
  });

  await prisma.user.create({
    data: {
      email: 'hobby@example.com',
      plan: 'free',
      passwordHash,
      videos: {
        create: [
          {
            topic: 'Weekend vlog — coffee and code',
            script: 'Quick weekend update: shipped a small feature and tried a new beans roast.',
            status: VideoStatus.completed,
            videoUrl: 'https://cdn.example.com/videos/sample-abc123.mp4',
            jobs: {
              create: [
                {
                  type: JobType.script,
                  status: JobStatus.completed,
                  retryCount: 0,
                  logs: { note: 'single-pass' },
                },
                {
                  type: JobType.publish,
                  status: JobStatus.failed,
                  retryCount: 3,
                  logs: {
                    lastError: 'OAuth token expired',
                    attempts: [401, 401, 403],
                  },
                },
              ],
            },
          },
        ],
      },
    },
  });

  console.info('Seed finished: demo users, videos, jobs, and log lines created.');
}

main()
  .catch((e) => {
    console.error(e);
    process.exit(1);
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
