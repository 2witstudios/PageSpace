import { describe, it, expect } from 'vitest';
import { ACTIVITY_SETTLE_LAG_MS, activityHolder, chargeColumns, chargeOfRow, sameActivityCharge, settleSpan, unpaidMs } from '../activity-core';
import type { ComputeCharge } from '../../../../billing/compute-charge';

const at = (ms: number) => new Date(ms);
const span = (from: number, to: number) => ({ from: at(from), to: at(to) });

describe('unpaidMs', () => {
  it.each([
    ['nothing paid', [], 100],
    ['paid in the middle', [span(20, 50)], 70],
    ['paid at both ends and beyond them', [span(-50, 10), span(90, 500)], 80],
    ['paid twice over the same time', [span(20, 60), span(40, 70), span(30, 35)], 50],
    ['all paid', [span(-1, 101)], 0],
    ['paid only outside', [span(-50, -10), span(100, 130)], 100],
  ])('%s', (_name, paid, expected) => {
    expect(unpaidMs(span(0, 100), paid)).toBe(expected);
  });
});

describe('settleSpan', () => {
  const now = at(ACTIVITY_SETTLE_LAG_MS + 1000);
  it('stays behind while the stretch goes on, and starts where the last settle stopped', () => {
    expect(settleSpan({ startedAt: at(0), lastSeenAt: at(5000), settledThrough: null }, now)).toEqual({ span: span(0, 1000), finishes: false });
    expect(settleSpan({ startedAt: at(0), lastSeenAt: at(5000), settledThrough: at(400) }, now)).toEqual({ span: span(400, 1000), finishes: false });
  });
  it('finishes a stretch that ended long enough ago, even one of no length', () => {
    expect(settleSpan({ startedAt: at(0), lastSeenAt: at(900), settledThrough: at(400) }, now)).toEqual({ span: span(400, 900), finishes: true });
    expect(settleSpan({ startedAt: at(900), lastSeenAt: at(900), settledThrough: null }, now)).toEqual({ span: null, finishes: true });
  });
});

describe('whose record it is', () => {
  const place = { machine: 'm', driveId: 'd', ownerId: 'o', envId: null, workspaceId: 'ws' };
  it('an environment owns its machine, whichever session came through it', () => {
    expect(activityHolder({ ...place, envId: 'e' })).toEqual({ holderKind: 'env', holderId: 'e' });
    expect(activityHolder(place)).toEqual({ holderKind: 'session', holderId: 'ws' });
  });
  it('a charge survives the row, and another payer or another person on the record is another charge', () => {
    const charges: ComputeCharge[] = [
      { kind: 'user', userId: 'u' },
      { kind: 'user', userId: 'v' },
      { kind: 'org', orgId: 'g', userId: 'u' },
      { kind: 'org', orgId: 'g', userId: 'u', accrual: true },
    ];
    for (const a of charges) {
      expect(chargeOfRow(chargeColumns(a))).toEqual(a);
      for (const b of charges) expect(sameActivityCharge(a, b)).toBe(a === b);
    }
  });
});
