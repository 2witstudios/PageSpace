/**
 * Files on a machine whose payer has no credits: still reachable, only so often. Each request may wake the machine and
 * none of them is charged, so there is a limit by the hour and by the day, per machine and whoever asks.
 *
 * The counts are in `rate_limit_buckets`, so every process shares them. Not `checkDistributedRateLimit`: that counts
 * refused requests too, answers with the whole window instead of when the next one is possible, and falls back to
 * counting per process.
 */

import { db } from '@pagespace/db/db';
import { and, asc, eq, gt, sql } from '@pagespace/db/operators';
import { rateLimitBuckets } from '@pagespace/db/schema/rate-limit-buckets';

const MINUTE = 60_000;

/** Requests are counted together by this much, which is how much later than exactly the next one may be allowed. */
export const ACCESS_BUCKET_MS = 5 * MINUTE;

export const UNFUNDED_ACCESS_LIMITS = [
  { requests: 30, windowMs: 60 * MINUTE },
  { requests: 100, windowMs: 24 * 60 * MINUTE },
] as const;

const LONGEST_WINDOW_MS = Math.max(...UNFUNDED_ACCESS_LIMITS.map(({ windowMs }) => windowMs));

/** Requests that were let through between `start` and `ACCESS_BUCKET_MS` later. */
export interface AccessBucket { start: Date; count: number }

/** Pure: null when one more request is within every limit at `now`, else when it will be. `buckets` are oldest first. */
export function nextAccessAt(buckets: readonly AccessBucket[], now: Date): Date | null {
  let next = now.getTime();
  for (const { requests, windowMs } of UNFUNDED_ACCESS_LIMITS) {
    // A bucket counts until its last moment has left the window.
    const leavesAt = ({ start }: AccessBucket) => start.getTime() + ACCESS_BUCKET_MS + windowMs;
    const counted = buckets.filter((bucket) => leavesAt(bucket) > now.getTime());
    let total = counted.reduce((sum, { count }) => sum + count, 0);
    for (const bucket of counted) {
      if (total < requests) break;
      total -= bucket.count;
      next = Math.max(next, leavesAt(bucket));
    }
  }
  return next > now.getTime() ? new Date(next) : null;
}

/** Count one request against `machine` and return null, or, over a limit, count nothing and return when the next is possible. */
export async function takeUnfundedAccess(machine: string, now: Date = new Date()): Promise<Date | null> {
  const key = `unfunded-files:${machine}`;
  const start = new Date(Math.floor(now.getTime() / ACCESS_BUCKET_MS) * ACCESS_BUCKET_MS);
  return db.transaction(async (tx) => {
    // One at a time per machine, or requests that arrive together would each see room for themselves.
    await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${key}, 0))`);
    const buckets = await tx
      .select({ start: rateLimitBuckets.windowStart, count: rateLimitBuckets.count })
      .from(rateLimitBuckets)
      .where(and(eq(rateLimitBuckets.key, key), gt(rateLimitBuckets.expiresAt, now)))
      .orderBy(asc(rateLimitBuckets.windowStart));
    const next = nextAccessAt(buckets, now);
    if (next !== null) return next;
    await tx
      .insert(rateLimitBuckets)
      .values({ key, windowStart: start, count: 1, expiresAt: new Date(start.getTime() + ACCESS_BUCKET_MS + LONGEST_WINDOW_MS) })
      .onConflictDoUpdate({ target: [rateLimitBuckets.key, rateLimitBuckets.windowStart], set: { count: sql`${rateLimitBuckets.count} + 1` } });
    return null;
  });
}
