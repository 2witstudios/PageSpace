import { describe, expect, it } from 'vitest';
import { interruptedClaim, isTooLateToRun, type TriggerRun } from './due-trigger';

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
