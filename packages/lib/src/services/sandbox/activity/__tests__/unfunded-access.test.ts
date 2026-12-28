import { describe, expect, it } from 'vitest';
import { ACCESS_BUCKET_MS, nextAccessAt, UNFUNDED_ACCESS_LIMITS, type AccessBucket } from '../unfunded-access';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const NOW = new Date('2026-12-01T12:00:00Z');
const ago = (ms: number, count: number): AccessBucket => ({ start: new Date(NOW.getTime() - ms), count });
const from = (bucket: AccessBucket, windowMs: number) => new Date(bucket.start.getTime() + ACCESS_BUCKET_MS + windowMs);

describe('nextAccessAt', () => {
  it('lets a request through while there is room in the hour and in the day', () => {
    expect(nextAccessAt([], NOW)).toBeNull();
    expect(nextAccessAt([ago(10 * MINUTE, 29)], NOW)).toBeNull();
    expect(nextAccessAt([ago(20 * HOUR, 70), ago(10 * MINUTE, 29)], NOW)).toBeNull();
  });

  it('a full hour: possible again once enough of its oldest requests are an hour old', () => {
    const [first, second] = [ago(50 * MINUTE, 10), ago(10 * MINUTE, 20)];
    expect(nextAccessAt([first!, second!], NOW)).toEqual(from(first!, HOUR));
    const [few, many] = [ago(50 * MINUTE, 1), ago(10 * MINUTE, 30)];
    expect(nextAccessAt([few!, many!], NOW)).toEqual(from(many!, HOUR));
  });

  it('a full day of spaced requests, although the hour has room', () => {
    const spaced = Array.from({ length: 20 }, (_, i) => ago((20 - i) * HOUR, 5));
    expect(nextAccessAt(spaced, NOW)).toEqual(from(spaced[0]!, 24 * HOUR));
  });

  it('never lets more than the limits through in any hour or day, however often it is asked', () => {
    const buckets: AccessBucket[] = [];
    const passed: number[] = [];
    for (let at = 0; at < 60 * HOUR; at += 20_000) {
      const now = new Date(NOW.getTime() + at);
      if (nextAccessAt(buckets, now) !== null) continue;
      passed.push(at);
      const start = Math.floor(now.getTime() / ACCESS_BUCKET_MS) * ACCESS_BUCKET_MS;
      const last = buckets[buckets.length - 1];
      if (last?.start.getTime() === start) last.count += 1;
      else buckets.push({ start: new Date(start), count: 1 });
    }
    for (const { requests, windowMs } of UNFUNDED_ACCESS_LIMITS) {
      for (const [i, at] of passed.entries()) {
        const later = passed[i + requests];
        if (later !== undefined) expect(later - at).toBeGreaterThanOrEqual(windowMs);
      }
    }
    expect(passed.length).toBeGreaterThan(200);
  });
});
