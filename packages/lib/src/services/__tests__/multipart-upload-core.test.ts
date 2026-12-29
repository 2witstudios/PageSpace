import { describe, it, expect } from 'vitest';
import {
  MIN_PART_BYTES,
  MULTIPART_IDLE_MS,
  MULTIPART_MAX_AGE_MS,
  SINGLE_PUT_MAX_BYTES,
  buildUploadStagingKey,
  fitsBesideReservations,
  missingParts,
  multipartExpiresAt,
  partLength,
  planParts,
  usesMultipart,
} from '../multipart-upload-core';

const MB = 1024 * 1024;
const GB = 1024 * MB;

describe('how a file is cut into parts', () => {
  it.each([1, MIN_PART_BYTES - 1, MIN_PART_BYTES, MIN_PART_BYTES + 1, 65 * MB, 10 * GB, 50 * GB, 50 * GB - 1, 5 * 1024 * GB])(
    '%i bytes: every byte is in exactly one part, within what storage takes',
    (size) => {
      const { partSize, partCount } = planParts(size);
      expect(partCount).toBeLessThanOrEqual(10_000);
      expect(partSize).toBeGreaterThanOrEqual(5 * MB);
      expect(partSize).toBeLessThanOrEqual(5 * GB);
      let total = 0;
      for (let n = 1; n <= partCount; n++) total += partLength(size, n) as number;
      expect(total).toBe(size);
      expect(partLength(size, partCount)).toBeGreaterThan(0);
    },
  );

  it.each([0, -1, 1.5, NaN, Infinity])('refuses a file of %s bytes', (size) => {
    expect(() => planParts(size)).toThrow();
  });

  it.each([0, 6, -1, 1.5])('has no part %s of five', (n) => {
    expect(partLength(5 * MIN_PART_BYTES, n)).toBeNull();
  });

  it('sends files in one piece up to the threshold', () => {
    expect(usesMultipart(SINGLE_PUT_MAX_BYTES)).toBe(false);
    expect(usesMultipart(SINGLE_PUT_MAX_BYTES + 1)).toBe(true);
  });
});

describe('missingParts', () => {
  const size = 2 * MIN_PART_BYTES + 10;
  const all = [{ partNumber: 1, size: MIN_PART_BYTES }, { partNumber: 2, size: MIN_PART_BYTES }, { partNumber: 3, size: 10 }];

  it('is empty when each part has its exact length, in any order', () => {
    expect(missingParts(size, [...all].reverse())).toEqual([]);
  });

  it('names parts that are absent or of another length', () => {
    expect(missingParts(size, [all[1], { partNumber: 3, size: 11 }])).toEqual([1, 3]);
  });
});

describe('multipartExpiresAt', () => {
  it('is a day after the last activity', () => {
    expect(multipartExpiresAt(0, 5000).getTime()).toBe(5000 + MULTIPART_IDLE_MS);
  });

  it('is never more than a week after the start', () => {
    expect(multipartExpiresAt(0, MULTIPART_MAX_AGE_MS - 1).getTime()).toBe(MULTIPART_MAX_AGE_MS);
  });
});

describe('fitsBesideReservations', () => {
  const space = { quotaBytes: 100, usedBytes: 40, reservedBytes: 30 };

  it('allows a file that takes exactly the space left', () => {
    expect(fitsBesideReservations({ ...space, fileSize: 30 })).toBe(true);
  });

  it('refuses one byte more, which stored bytes alone would allow', () => {
    expect(fitsBesideReservations({ ...space, fileSize: 31 })).toBe(false);
  });
});

describe('buildUploadStagingKey', () => {
  it.each(['', '../files/x', 'a/b', 'a.b'])('refuses %j', (id) => {
    expect(() => buildUploadStagingKey(id)).toThrow();
  });
});
