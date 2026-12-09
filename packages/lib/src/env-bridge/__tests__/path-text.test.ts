/**
 * The env-bridge's shared path and string helpers (LEN-39). Each trim is a
 * backwards walk, never a `[…]+$` regex: an end-anchored repeat is polynomial
 * on a long run that is not at the end (CodeQL on #2583 and #3057).
 */
import { describe, expect, it } from 'vitest';
import { basename, trimTrailing, trimTrailingSeparators } from '../path-text';

describe('trimTrailingSeparators — the identity of a directory, never below one character', () => {
  it('trims trailing separators and keeps the root', () => {
    expect(trimTrailingSeparators('/c/proj///', '/')).toBe('/c/proj');
    expect(trimTrailingSeparators('/', '/')).toBe('/');
    expect(trimTrailingSeparators('C:\\Windows\\\\', '\\')).toBe('C:\\Windows');
    expect(trimTrailingSeparators('/home/u/', '/')).toBe('/home/u');
  });

  it('handles 200k separators NOT at the end (the quadratic case for an end-anchored repeat) in well under a second', () => {
    const hostile = `/c${'/'.repeat(200_000)}x`;
    const started = performance.now();
    expect(trimTrailingSeparators(hostile, '/')).toBe(hostile);
    expect(trimTrailing(hostile, '/')).toBe(hostile);
    expect(performance.now() - started).toBeLessThan(1_000);
  });
});

describe('trimTrailing — every trailing character in the set, all the way', () => {
  it('trims to empty when every character is in the set', () => {
    expect(trimTrailing('/', '/')).toBe('');
    expect(trimTrailing('ls)}))', ')}')).toBe('ls');
    expect(trimTrailing('abc', '/')).toBe('abc');
  });
});

describe('basename — POSIX and Windows', () => {
  it('takes the last component after either separator', () => {
    expect(basename('/usr/bin/env')).toBe('env');
    expect(basename('C:\\Windows\\System32\\cmd.exe')).toBe('cmd.exe');
    expect(basename('rm')).toBe('rm');
  });
});
