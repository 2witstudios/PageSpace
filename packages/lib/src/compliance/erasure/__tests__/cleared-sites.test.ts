import { describe, expect, it } from 'vitest';
import { currentSitesRun, drivesClearedInRun, newSitesRun } from '../cleared-sites';

const at = '2026-12-25T00:00:00.000Z';
const cleared = (run: number, clearedDrives: string[], status: 'ok' | 'failed' = 'ok') => ({ step: 'published-sites', status, at, run, clearedDrives });
const start = newSitesRun(new Date(at));

describe('drivesClearedInRun', () => {
  it('is empty before anything is recorded', () => {
    expect(drivesClearedInRun(null)).toEqual(new Set());
    expect(drivesClearedInRun([{ step: 'published-sites', status: 'ok', at }])).toEqual(new Set());
  });

  it('adds up the drives of one run, also of a clearing that failed for others', () => {
    expect(drivesClearedInRun([cleared(0, ['a'], 'failed'), cleared(0, ['b'])])).toEqual(new Set(['a', 'b']));
  });

  it('forgets an earlier run, and a clearing that began in it and ended later', () => {
    const steps = [cleared(0, ['a']), start, cleared(0, ['b']), cleared(1, ['c'])];
    expect(currentSitesRun(steps)).toBe(1);
    expect(drivesClearedInRun(steps)).toEqual(new Set(['c']));
  });
});
