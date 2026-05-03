import { DateTime } from 'luxon';
import { env } from '../config/env';
import { prisma } from './prisma.service';

export function generationQuotaTimezone(): string {
  const z = env.MAX_VIDEOS_DAY_TIMEZONE.trim();
  if (z.length > 0) {
    return z;
  }
  return env.SCHEDULER_TIMEZONE.trim() || 'UTC';
}

/**
 * Counts videos whose createdAt falls on the current local calendar day for `generationQuotaTimezone()`.
 */
export async function countUserVideosCreatedToday(userId: string): Promise<number> {
  const zone = generationQuotaTimezone();
  const now = DateTime.now().setZone(zone);
  const start = now.startOf('day').toUTC().toJSDate();
  const end = now.endOf('day').toUTC().toJSDate();

  return prisma.video.count({
    where: {
      userId,
      createdAt: {
        gte: start,
        lte: end,
      },
    },
  });
}

export async function assertGenerationQuotaAllows(userId: string, additionalVideos: number): Promise<void> {
  const max = env.MAX_VIDEOS_PER_USER_PER_DAY;
  if (!Number.isFinite(max) || max <= 0) {
    return;
  }

  const count = await countUserVideosCreatedToday(userId);
  if (count + additionalVideos > max) {
    throw new Error(
      `Daily video creation limit reached (${max} per day in ${generationQuotaTimezone()}). Current count: ${count}.`,
    );
  }
}
