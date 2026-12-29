import { describe, expect, it } from 'vitest';
import { interruptedClaim, isTooLateToRun, savingArms, type TriggerRun } from './due-trigger';

const now = new Date('2026-12-28T12:00:00Z');
const before = (ms: number) => new Date(now.getTime() - ms);
const DAY = 24 * 3_600_000;

describe('isTooLateToRun', () => {
  it('is true only past 24 hours', () => {
    expect([before(DAY + 1), before(DAY), before(0), before(-DAY)].map((at) => isTooLateToRun(at, now))).toEqual([true, false, false, false]);
  });
});

describe('interruptedClaim', () => {
  const run = (status: TriggerRun['status'], startedAt: Date, error: string | null = null): TriggerRun => ({ status, startedAt, error });

  it('tries again when no run started for this claim, whatever an earlier claim did', () => {
    expect(interruptedClaim(now, [])).toEqual({ act: 'retry' });
    expect(interruptedClaim(now, [run('success', before(DAY))])).toEqual({ act: 'retry' });
  });

  it('waits for a run that is still going', () => {
    expect(interruptedClaim(now, [run('running', now)])).toEqual({ act: 'wait' });
  });

  it('ends as the latest run of this claim did, also when the two clocks differ a little', () => {
    expect(interruptedClaim(now, [run('success', before(30_000))])).toEqual({ act: 'close', error: null });
    expect(interruptedClaim(now, [run('error', before(-1000), 'boom'), run('success', now)])).toEqual({ act: 'close', error: 'boom' });
  });
});

describe('savingArms', () => {
  const ranFor = before(120_000);
  const later = before(-DAY);
  const ran = { claimedAt: before(60_000), isEnabled: false, ranFor };
  const run = (status: TriggerRun['status']): TriggerRun[] => [{ status, startedAt: before(59_000), error: null }];

  it('arms one that never started: not claimed, closed before a run, or refused', () => {
    expect(savingArms({ claimedAt: null, isEnabled: true, ranFor }, ranFor, [], now)).toBe(true);
    expect(savingArms(ran, ranFor, [], now)).toBe(true);
    expect(savingArms(ran, ranFor, run('cancelled'), now)).toBe(true);
  });

  it.each(['running', 'success', 'error'] as const)('after a run (%s) arms only for a later date still to come', (status) => {
    const arms = (dueDate: Date | null) => savingArms(ran, dueDate, run(status), now);
    expect([ranFor, before(0), before(30_000), before(DAY), null].map(arms)).toEqual([false, false, false, false, false]);
    expect(arms(later)).toBe(true);
    expect(savingArms({ ...ran, ranFor: before(-2 * DAY) }, later, run(status), now)).toBe(false);
  });

  it('leaves alone one a tick claimed and is about to start', () => {
    expect(savingArms({ ...ran, isEnabled: true }, ranFor, [], now)).toBe(false);
  });
});
