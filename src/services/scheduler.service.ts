import { DateTime } from 'luxon';
import {
  publishScheduleQueue,
  SCHEDULED_PUBLISH_JOB_NAME,
  scheduledPublishJobId,
} from '../queues/publish-schedule.queue';
import { env } from '../config/env';
import { prisma } from './prisma.service';

export const SCHEDULE_SLOT_HOURS = [9, 12, 15, 18, 21] as const;

export function getSchedulerTimezone(): string {
  const tz = env.SCHEDULER_TIMEZONE.trim();
  return tz.length > 0 ? tz : 'UTC';
}

function maxScheduledVideosPerDay(): number {
  const n = env.MAX_SCHEDULED_VIDEOS_PER_DAY;
  if (!Number.isFinite(n) || n < 1) {
    return 5;
  }
  return Math.min(50, Math.floor(n));
}

/** Validates wall-clock slot in SCHEDULER_TIMEZONE (hour must match slot list, on the hour). */
export function assertValidPublishSlot(publishAt: Date): void {
  const zone = getSchedulerTimezone();
  const local = DateTime.fromJSDate(publishAt, { zone: 'utc' }).setZone(zone);
  if (!local.isValid) {
    throw new Error('Invalid publishAt date');
  }

  const hour = local.hour as (typeof SCHEDULE_SLOT_HOURS)[number];
  if (!SCHEDULE_SLOT_HOURS.includes(hour)) {
    throw new Error(
      `publishAt hour must be one of ${SCHEDULE_SLOT_HOURS.join(', ')} (${zone}). Got ${local.toFormat('HH:mm')}.`,
    );
  }

  if (local.minute !== 0) {
    throw new Error(`publishAt must be on the hour for slot scheduling (${zone}).`);
  }
}

function localDayUtcBounds(publishAt: Date): { start: Date; end: Date } {
  const zone = getSchedulerTimezone();
  const local = DateTime.fromJSDate(publishAt, { zone: 'utc' }).setZone(zone);
  const start = local.startOf('day').toUTC().toJSDate();
  const end = local.endOf('day').toUTC().toJSDate();
  return { start, end };
}

async function countScheduledForUserOnDay(
  userId: string,
  publishAt: Date,
  excludeVideoId?: string,
): Promise<number> {
  const { start, end } = localDayUtcBounds(publishAt);
  return prisma.video.count({
    where: {
      userId,
      publishAt: {
        not: null,
        gte: start,
        lte: end,
      },
      ...(excludeVideoId ? { id: { not: excludeVideoId } } : {}),
    },
  });
}

async function assertSlotFreeForUser(
  userId: string,
  publishAt: Date,
  excludeVideoId?: string,
): Promise<void> {
  const zone = getSchedulerTimezone();
  const targetLocal = DateTime.fromJSDate(publishAt, { zone: 'utc' }).setZone(zone);
  const { start, end } = localDayUtcBounds(publishAt);

  const others = await prisma.video.findMany({
    where: {
      userId,
      publishAt: { not: null, gte: start, lte: end },
      ...(excludeVideoId ? { id: { not: excludeVideoId } } : {}),
    },
    select: { id: true, publishAt: true },
  });

  for (const row of others) {
    if (!row.publishAt) continue;
    const otherLocal = DateTime.fromJSDate(row.publishAt, { zone: 'utc' }).setZone(zone);
    if (
      otherLocal.hasSame(targetLocal, 'day') &&
      otherLocal.hour === targetLocal.hour &&
      otherLocal.minute === targetLocal.minute
    ) {
      throw new Error('That time slot is already taken for this user on this day.');
    }
  }
}

async function assertSchedulingAllowed(
  userId: string,
  publishAt: Date,
  excludeVideoId?: string,
): Promise<void> {
  assertValidPublishSlot(publishAt);

  const delayMs = publishAt.getTime() - Date.now();
  if (delayMs < 15_000) {
    throw new Error('publishAt must be at least 15 seconds in the future.');
  }

  const daily = await countScheduledForUserOnDay(userId, publishAt, excludeVideoId);
  if (daily >= maxScheduledVideosPerDay()) {
    throw new Error(
      `Scheduling limit reached: max ${maxScheduledVideosPerDay()} videos per day per user.`,
    );
  }

  await assertSlotFreeForUser(userId, publishAt, excludeVideoId);
}

export async function removeScheduledPublishJob(videoId: string): Promise<void> {
  const id = scheduledPublishJobId(videoId);
  const existing = await publishScheduleQueue.getJob(id);
  if (existing) {
    await existing.remove();
  }
}

/**
 * Persists `publishAt` and registers a BullMQ delayed job (deduped per video).
 */
export async function scheduleVideoPublish(videoId: string, publishAt: Date): Promise<void> {
  const video = await prisma.video.findUnique({
    where: { id: videoId },
    select: { userId: true },
  });
  if (!video) {
    throw new Error(`Video ${videoId} not found`);
  }

  await assertSchedulingAllowed(video.userId, publishAt, videoId);

  await removeScheduledPublishJob(videoId);

  await prisma.video.update({
    where: { id: videoId },
    data: { publishAt },
  });

  const delay = Math.max(0, publishAt.getTime() - Date.now());

  await publishScheduleQueue.add(
    SCHEDULED_PUBLISH_JOB_NAME,
    { videoId },
    {
      delay,
      jobId: scheduledPublishJobId(videoId),
    },
  );
}

/** Replace existing delayed job and `publishAt`. */
export async function rescheduleVideoPublish(videoId: string, publishAt: Date): Promise<void> {
  await scheduleVideoPublish(videoId, publishAt);
}

/** Clears DB schedule and removes queued delayed job. */
export async function cancelScheduledPublish(videoId: string): Promise<void> {
  await removeScheduledPublishJob(videoId);
  await prisma.video.update({
    where: { id: videoId },
    data: { publishAt: null },
  });
}

/**
 * Finds the next free slot (within ~14 days) respecting quota and slot collisions.
 */
export async function suggestNextPublishSlot(
  userId: string,
  excludeVideoId?: string,
): Promise<Date | null> {
  const zone = getSchedulerTimezone();
  const now = DateTime.now().setZone(zone);

  for (let dayOffset = 0; dayOffset < 14; dayOffset++) {
    const day = now.startOf('day').plus({ days: dayOffset });
    for (const hour of SCHEDULE_SLOT_HOURS) {
      const candidate = day.set({ hour, minute: 0, second: 0, millisecond: 0 });
      const utc = candidate.toUTC().toJSDate();
      if (utc.getTime() - Date.now() < 15_000) {
        continue;
      }
    try {
        await assertSchedulingAllowed(userId, utc, excludeVideoId);
        return utc;
      } catch {
        /* slot taken or quota */
      }
    }
  }

  return null;
}
