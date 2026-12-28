import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ComputeCharge } from '../../../../billing/compute-charge';
import { ACTIVITY_ANSWER_MS, ACTIVITY_HOLD_FRESH_MS, activityRefusalOf, createActivityMeter, type ActivityMeterDeps } from '../activity-meter';
import { ACTIVITY_UNASKED_MS } from '../activity-core';
import { fakeRecord, PLACE } from './fakes';

const MINUTE = 60_000;
beforeEach(() => { vi.useFakeTimers({ now: new Date('2026-12-01T00:00:00Z') }); });
afterEach(() => { vi.useRealTimers(); });

const refused = async () => ({ allowed: false as const, reason: 'out_of_credits' });

function setup(over: Partial<ActivityMeterDeps> = {}) {
  const world = fakeRecord();
  const gate = vi.fn(over.gate ?? world.meter.gate);
  const deps = { ...world.meter, ...over, gate };
  return { ...world, deps, gate, meter: createActivityMeter(deps) };
}

describe('fund', () => {
  it('a page load of many requests, in two processes, holds once', async () => {
    const { meter, deps, gate, holds, rows } = setup();
    const other = createActivityMeter(deps);
    await Promise.all(Array.from({ length: 20 }, () => meter.fund('preview', PLACE)));
    await other.fund('preview', PLACE);
    expect(gate).toHaveBeenCalledTimes(1);
    expect([rows.length, holds.size]).toEqual([1, 1]);
  });

  it('renews one hold for as long as the preview is open, sized for the time not charged yet', async () => {
    const { meter, gate, holds, rows } = setup();
    await meter.fund('preview', PLACE);
    meter.begin('preview', PLACE);
    for (let minute = 0; minute < 60; minute += 1) {
      await vi.advanceTimersByTimeAsync(MINUTE);
      expect(await meter.fund('preview', PLACE)).toEqual({ ok: true });
      expect(holds.size).toBe(1);
    }
    expect(rows).toHaveLength(1);
    expect(gate.mock.calls[gate.mock.calls.length - 1]![1]).toBeGreaterThan(gate.mock.calls[0]![1]);
  });

  it('a page loaded again and again, each load a new stretch, holds once', async () => {
    const { meter, holds, rows } = setup();
    for (let load = 0; load < 5; load += 1) {
      await meter.fund('preview', PLACE);
      expect(holds.size).toBe(1);
      const end = meter.begin('preview', PLACE);
      await vi.advanceTimersByTimeAsync(1000);
      end();
      await vi.advanceTimersByTimeAsync(MINUTE);
    }
    expect(rows).toHaveLength(5);
    expect(holds.size).toBe(1);
  });

  it('two processes that start at the same moment are left with one hold', async () => {
    const { meter, deps, holds, rows } = setup();
    const other = createActivityMeter(deps);
    await Promise.all([meter.fund('preview', PLACE), other.fund('preview', PLACE)]);
    expect(holds.size).toBe(1);
    expect(rows.filter((r) => r.holdId !== null)).toHaveLength(1);
  });

  it('an answer read from another process is not kept past the age of its hold, so every connection closes within two minutes', async () => {
    const { meter, deps, gate } = setup();
    const other = createActivityMeter(deps);
    await meter.fund('preview', PLACE);
    meter.begin('preview', PLACE);
    gate.mockImplementation(refused);
    await vi.advanceTimersByTimeAsync(ACTIVITY_HOLD_FRESH_MS - 1000);
    expect(await other.fund('preview', PLACE)).toEqual({ ok: true });
    await vi.advanceTimersByTimeAsync(1000);
    expect(await other.fund('preview', PLACE)).toEqual({ ok: false, reason: 'no_credits' });
  });

  it('no credits: refused, nothing held or recorded, and asked again shortly', async () => {
    const { meter, gate, rows, deps } = setup({ gate: refused });
    expect(await meter.fund('preview', PLACE)).toEqual({ ok: false, reason: 'no_credits' });
    expect(rows).toEqual([]);
    gate.mockImplementation(fakeRecord().meter.gate);
    await vi.advanceTimersByTimeAsync(ACTIVITY_ANSWER_MS);
    expect(await meter.fund('preview', PLACE)).toEqual({ ok: true });
    expect(deps.gate).toHaveBeenCalledTimes(2);
  });

  it('credits that run out while it is open are refused in every process', async () => {
    const { meter, deps, gate, holds } = setup();
    const other = createActivityMeter(deps);
    await meter.fund('preview', PLACE);
    meter.begin('preview', PLACE);
    await vi.advanceTimersByTimeAsync(ACTIVITY_HOLD_FRESH_MS);
    gate.mockImplementation(refused);
    expect(await meter.fund('preview', PLACE)).toEqual({ ok: false, reason: 'no_credits' });
    expect(await other.fund('preview', PLACE)).toEqual({ ok: false, reason: 'no_credits' });
    expect(holds.size).toBe(0);
  });

  it('a check that fails says so, closes nothing, and is asked again at once', async () => {
    const { meter, gate } = setup({ gate: async () => { throw new Error('database is away'); } });
    expect(await meter.fund('preview', PLACE)).toEqual({ ok: false, reason: 'unknown' });
    await meter.fund('preview', PLACE);
    expect(gate).toHaveBeenCalledTimes(2);
  });

  it('a payer that cannot be resolved is not replaced by anyone', async () => {
    const { meter, gate } = setup({ resolveCharge: async () => null });
    expect(await meter.fund('preview', PLACE)).toEqual({ ok: false, reason: 'unknown' });
    expect(gate).not.toHaveBeenCalled();
  });

  it('a new payer starts a new stretch, and the old one keeps its own', async () => {
    let charge: ComputeCharge = { kind: 'user', userId: 'before' };
    const { meter, rows } = setup({ resolveCharge: async () => charge });
    await meter.fund('preview', PLACE);
    meter.begin('preview', PLACE);
    await vi.advanceTimersByTimeAsync(MINUTE);
    charge = { kind: 'org', orgId: 'org', userId: 'lead', accrual: true };
    await meter.fund('preview', PLACE);
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(rows.map((r) => [r.userId, r.orgId, r.accrual, r.lastSeenAt.getTime() - r.startedAt.getTime()])).toEqual([
      ['before', null, false, MINUTE],
      ['lead', 'org', true, MINUTE],
    ]);
  });

  it('where nothing is billed it asks and records nothing', async () => {
    const { meter, gate, rows } = setup({ billingEnabled: () => false });
    expect(await meter.fund('preview', PLACE)).toEqual({ ok: true });
    meter.begin('preview', PLACE)();
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(gate).not.toHaveBeenCalled();
    expect(rows).toEqual([]);
  });
});

describe('begin', () => {
  it('two viewers in two processes are one stretch of time', async () => {
    const { meter, deps, rows } = setup();
    const other = createActivityMeter(deps);
    await meter.fund('preview', PLACE);
    const ends = [meter.begin('preview', PLACE), meter.begin('preview', PLACE), other.begin('preview', PLACE)];
    for (let minute = 0; minute < 5; minute += 1) {
      await vi.advanceTimersByTimeAsync(MINUTE);
      await Promise.all([meter.fund('preview', PLACE), other.fund('preview', PLACE)]);
    }
    for (const end of ends) end();
    await vi.advanceTimersByTimeAsync(5 * MINUTE);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.lastSeenAt.getTime() - rows[0]!.startedAt.getTime()).toBe(5 * MINUTE);
  });

  it('a short pause is part of the stretch; a longer one ends it and is not counted', async () => {
    const { meter, rows } = setup();
    const visit = async (then: number) => {
      const end = meter.begin('preview', PLACE);
      await vi.advanceTimersByTimeAsync(1000);
      end();
      await vi.advanceTimersByTimeAsync(then);
    };
    await visit(20_000);
    await visit(10 * MINUTE);
    await visit(MINUTE);
    expect(rows.map((r) => r.lastSeenAt.getTime() - r.startedAt.getTime())).toEqual([22_000, 1000]);
  });

  it('one that nobody asks about any more stops counting, and counts again once someone does', async () => {
    const { meter, rows } = setup();
    meter.begin('preview', PLACE);
    await vi.advanceTimersByTimeAsync(60 * MINUTE);
    const counted = () => rows.reduce((sum, r) => sum + r.lastSeenAt.getTime() - r.startedAt.getTime(), 0);
    const lost = counted();
    expect(lost).toBeLessThanOrEqual(ACTIVITY_UNASKED_MS);
    expect(lost).toBeGreaterThan(ACTIVITY_UNASKED_MS - MINUTE);
    await meter.fund('preview', PLACE);
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(counted() - lost).toBeGreaterThanOrEqual(MINUTE - 15_000);
  });

  it('keeps going through a write that failed', async () => {
    const { store, rows, deps } = setup();
    let down = false;
    const meter = createActivityMeter({ ...deps, store: { ...store, touch: async (input) => { if (down) throw new Error('away'); return store.touch(input); } } });
    meter.begin('preview', PLACE);
    await vi.advanceTimersByTimeAsync(MINUTE);
    down = true;
    await vi.advanceTimersByTimeAsync(15_000);
    down = false;
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.lastSeenAt.getTime() - rows[0]!.startedAt.getTime()).toBe(2 * MINUTE + 15_000);
  });
});

describe('peek', () => {
  it('holds nothing, and a recent hold answers for the payer it is holding for', async () => {
    const fundingRefusal = vi.fn(async () => 'no_credits' as const);
    const { meter, gate, holds } = setup({ fundingRefusal });
    expect(await meter.peek('preview', PLACE)).toEqual({ ok: false, reason: 'no_credits' });
    expect([gate.mock.calls.length, holds.size]).toEqual([0, 0]);
    await meter.fund('preview', PLACE);
    await vi.advanceTimersByTimeAsync(ACTIVITY_ANSWER_MS);
    expect(await meter.peek('preview', PLACE)).toEqual({ ok: true });
  });
});

describe('activityRefusalOf', () => {
  it.each([
    [{ reason: 'out_of_credits' }, 'no_credits'],
    [{ reason: 'requires_funding' }, 'no_credits'],
    [{ reason: 'daily_cap_exceeded' }, 'allowance_reached'],
    [{ reason: 'too_many_in_flight' }, null],
    [{ reason: 'concurrency_limit', orgRefusal: 'concurrency_limit' as const }, null],
    [{ reason: 'org_wallet_paused', orgRefusal: 'org_wallet_paused' as const }, 'org_wallet_paused'],
    [{ reason: 'org_member_cap_reached', orgRefusal: 'org_member_cap_reached' as const }, 'allowance_reached'],
  ])('%j', (gate, expected) => {
    expect(activityRefusalOf({ allowed: false, ...gate })).toBe(expected);
  });
});
