import { expect, it } from 'vitest';
import { getDownloadUrlTtl } from '../presigned-url';

const MIB = 1024 * 1024;

it.each([
  ['a small file', 'application/pdf', 5 * MIB, 900],
  ['a small video', 'video/mp4', 5 * MIB, 3600],
  ['a file of no known size', 'application/pdf', null, 900],
  ['a file that takes longer at 1 MB/s', 'application/zip', 10_000 * MIB, 10_000],
  ['the largest file', 'video/mp4', 51_200 * MIB, 6 * 3600],
])('the download URL of %s lasts long enough, and no longer than six hours', (_what, type, bytes, seconds) => {
  expect(getDownloadUrlTtl(type, bytes)).toBe(seconds);
});
