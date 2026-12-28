import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MachineActivityKind } from '@pagespace/db/schema/machine-activity';
import type { AdvisoryLockPool } from '@pagespace/db/advisory-lock';
import { ACTIVITY_SETTLE_LAG_MS, unpaidMs, type TimeSpan } from '../activity-core';
import { createActivityMeter } from '../activity-meter';
import { settleMachineActivity, settleMachineActivitySerialized } from '../activity-settle';
import { fakeRecord, PLACE } from './fakes';

const START = new Date('2026-12-01T00:00:00Z');
const MINUTE = 60_000;

beforeEach(() => { vi.useFakeTimers({ now: START }); });
afterEach(() => { vi.useRealTimers(); });

/** A repeatable random source (mulberry32). */
function random(seed: number) {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Clock time covered by at least one of `spans`. */
const covered = (spans: TimeSpan[]) => {
  const whole = { from: new Date(START.getTime() - MINUTE), to: new Date(START.getTime() + 24 * 60 * MINUTE) };
  return whole.to.getTime() - whole.from.getTime() - unpaidMs(whole, spans);
};

/** One session-level lock, as Postgres would keep it. */
function oneLock(): () => AdvisoryLockPool {
  let holder: object | null = null;
  return () => ({
    connect: async () => {
      const me = {};
      return {
        query: async (text: string) => {
          if (text.includes('pg_try_advisory_lock')) {
            const acquired = holder === null;
            if (acquired) holder = me;
            return { rows: [{ acquired }] };
          }
          if (text.includes('pg_advisory_unlock') && holder === me) holder = null;
          return { rows: [{ released: true }] };
        },
        release: () => { if (holder === me) holder = null; },
      };
    },
  });
}

describe('machine activity is charged at most once for each second of the machine', () => {
  it.each(Array.from({ length: 40 }, (_, seed) => seed + 1))('any mix of viewers, processes, kinds, terminals, restarts and interrupted settles (%i)', async (seed) => {
    const { charged, unpaid, late } = await run(seed, false);
    expect(late).toBe(0);
    // Exactly the recorded time that no terminal paid for: never more than the clock, and nothing lost either.
    expect(charged).toBe(unpaid);
  });

  it.each(Array.from({ length: 40 }, (_, seed) => seed + 1))('a terminal charge written late moves the total by no more than its own length (%i)', async (seed) => {
    const { charged, unpaid, late } = await run(seed, true);
    expect(late).toBeGreaterThan(0);
    expect(Math.abs(charged - unpaid)).toBeLessThanOrEqual(late);
  });

  /** What was charged, what should have been, and the total length of the terminal charges written late. */
  async function run(seed: number, lateTerminals: boolean) {
    const chance = random(seed);
    const world = fakeRecord();
    const terminals: TimeSpan[] = [];
    const lock = oneLock();
    const kinds: MachineActivityKind[] = ['preview', 'files'];

    // Two processes. A restart cuts the old one off from the record and starts afresh, its connections gone.
    let late = 0;
    let waiting: Array<{ due: number; ms: number }> = [];
    /** A terminal's charge. One written late is dated when it was written, as the usage log dates it. */
    const payTerminal = (span: TimeSpan) => {
      terminals.push(span);
      const ms = span.to.getTime() - span.from.getTime();
      if (!lateTerminals || chance() < 0.5) return void world.log.push({ kind: 'terminal', span, ms: 0 });
      late += ms;
      waiting.push({ due: span.to.getTime() + Math.floor(chance() * 40 * MINUTE), ms });
    };
    const writeLate = (all = false) => {
      for (const { due, ms } of waiting) if (all || due <= Date.now()) world.log.push({ kind: 'terminal', span: { from: new Date(Date.now() - ms), to: new Date() }, ms: 0 });
      waiting = all ? [] : waiting.filter(({ due }) => due > Date.now());
    };
    const boot = () => {
      const alive = { yes: true };
      const guard = <A extends unknown[], R>(fn: (...args: A) => Promise<R>) => async (...args: A) => {
        if (!alive.yes) throw new Error('process is gone');
        return fn(...args);
      };
      const { store } = world;
      const meter = createActivityMeter({
        ...world.meter,
        store: { findCurrent: guard(store.findCurrent), insert: guard(store.insert), touch: guard(store.touch), claimHold: guard(store.claimHold), setHold: guard(store.setHold), takeHolds: guard(store.takeHolds) },
      });
      return { alive, meter, open: [] as Array<() => void> };
    };
    const processes = [boot(), boot()];

    // An interrupted settle: the charge is in the log and the progress is not saved.
    const interrupted = { ...world.settle, advance: async () => { throw new Error('stopped'); } };

    let terminalSince: number | null = null;
    for (let step = 0; step < 240; step += 1) {
      const i = chance() < 0.5 ? 0 : 1;
      const roll = chance();
      if (roll < 0.25) {
        const kind = kinds[chance() < 0.7 ? 0 : 1]!;
        await processes[i]!.meter.fund(kind, PLACE);
        processes[i]!.open.push(processes[i]!.meter.begin(kind, PLACE));
      } else if (roll < 0.5) processes[i]!.open.splice(Math.floor(chance() * processes[i]!.open.length), 1)[0]?.();
      else if (roll < 0.52) {
        processes[i]!.alive.yes = false;
        processes[i] = boot();
      } else if (roll < 0.6) terminalSince ??= Date.now();
      // A terminal pays at its end, or every ten minutes while it goes on.
      if (terminalSince !== null && (roll > 0.9 || Date.now() - terminalSince >= 10 * MINUTE)) {
        payTerminal({ from: new Date(terminalSince), to: new Date() });
        terminalSince = roll > 0.9 ? null : Date.now();
      }
      writeLate();
      // Open connections ask on, as they do each minute.
      for (const { meter, open } of processes) if (open.length > 0) for (const kind of kinds) await meter.fund(kind, PLACE);
      if (step % 20 === 0) {
        const deps = chance() < 0.3 ? interrupted : world.settle;
        await Promise.all([settleMachineActivitySerialized(deps, lock), settleMachineActivitySerialized(world.settle, lock)]);
      }
      await vi.advanceTimersByTimeAsync(Math.floor(chance() * 30_000));
    }
    if (terminalSince !== null) payTerminal({ from: new Date(terminalSince), to: new Date() });
    for (const { open } of processes) for (const end of open) end();
    await vi.advanceTimersByTimeAsync(ACTIVITY_SETTLE_LAG_MS + MINUTE);
    await settleMachineActivitySerialized(world.settle, lock);
    writeLate(true);

    const stretches = world.rows.map((r) => ({ from: r.startedAt, to: r.lastSeenAt }));
    const charged = world.log.reduce((sum, c) => sum + c.ms, 0);
    expect(world.rows.length).toBeGreaterThan(1);
    expect(world.rows.every((r) => r.settledAt !== null)).toBe(true);
    expect(charged).toBeGreaterThan(0);
    for (const c of world.log) expect(c.ms).toBeLessThanOrEqual(c.span.to.getTime() - c.span.from.getTime());
    return { charged, unpaid: covered([...stretches, ...terminals]) - covered(terminals), late };
  }
});

describe('settleMachineActivity', () => {
  /** Ten minutes of one open preview, settled long after. */
  async function tenMinutes() {
    const world = fakeRecord();
    const meter = createActivityMeter(world.meter);
    await meter.fund('preview', PLACE);
    const end = meter.begin('preview', PLACE);
    for (let minute = 0; minute < 10; minute += 1) {
      await vi.advanceTimersByTimeAsync(MINUTE);
      await meter.fund('preview', PLACE);
    }
    end();
    await vi.advanceTimersByTimeAsync(20 * MINUTE);
    return world;
  }

  it('charges the time a preview was open', async () => {
    const world = await tenMinutes();
    const run = await settleMachineActivity(world.settle);
    expect(run).toMatchObject({ processed: 1, finished: 1, chargedSeconds: 600, alreadyPaidSeconds: 0, failed: 0 });
    expect((await settleMachineActivity(world.settle)).processed).toBe(0);
  });

  it('a charge that was not recorded leaves the stretch for the next run', async () => {
    const world = await tenMinutes();
    expect(await settleMachineActivity({ ...world.settle, charge: async () => 'not-recorded' })).toMatchObject({ failed: 1, finished: 0, chargedSeconds: 0 });
    expect(await settleMachineActivity(world.settle)).toMatchObject({ finished: 1, chargedSeconds: 600 });
  });

  it.each([['preview', 'files'], ['files', 'preview']] as const)('two kinds at the same moment are charged once, with %s settled first', async (first, second) => {
    const world = fakeRecord();
    const meter = createActivityMeter(world.meter);
    for (const kind of [first, second]) await meter.fund(kind, PLACE);
    const ends = [first, second].map((kind) => meter.begin(kind, PLACE));
    await vi.advanceTimersByTimeAsync(2 * MINUTE);
    for (const end of ends) end();
    await vi.advanceTimersByTimeAsync(20 * MINUTE);
    const run = await settleMachineActivity({ ...world.settle, listUnsettled: async () => [first, second].map((kind) => world.rows.find((r) => r.kind === kind)!) });
    expect(run).toMatchObject({ finished: 2, chargedSeconds: 120, alreadyPaidSeconds: 120 });
    expect(world.log.map((c) => c.kind)).toEqual([first]);
  });

  it('stretches that fail on every run do not keep the others waiting', async () => {
    const world = fakeRecord();
    const old = new Date(START.getTime() - 60 * MINUTE);
    for (const machine of ['bad1', 'bad2', 'good']) {
      await world.store.insert({ kind: 'preview', machine, holderKind: 'env', holderId: machine, userId: 'payer', startedAt: new Date(old.getTime() + world.rows.length), lastSeenAt: new Date(old.getTime() + MINUTE) });
    }
    const charge: typeof world.settle.charge = async (row, ...rest) => { if (row.machine !== 'good') throw new Error('always'); return world.settle.charge(row, ...rest); };
    const twoAtATime = { ...world.settle, charge, listUnsettled: (input: { startedBefore: Date }) => world.settle.listUnsettled({ ...input, limit: 2 }) };
    expect(await settleMachineActivity(twoAtATime)).toMatchObject({ failed: 2, finished: 0 });
    await vi.advanceTimersByTimeAsync(5 * MINUTE);
    expect(await settleMachineActivity(twoAtATime)).toMatchObject({ failed: 1, finished: 1 });
  });

  it('an organization with no pool left is charged nothing, and the stretch is closed', async () => {
    const world = await tenMinutes();
    expect(await settleMachineActivity({ ...world.settle, charge: async () => 'no-payer' })).toMatchObject({ withoutPayer: 1, finished: 1, chargedSeconds: 0 });
  });

  it('starts no charge once the lock is lost', async () => {
    const world = await tenMinutes();
    await expect(settleMachineActivity(world.settle, AbortSignal.abort(new Error('gone')))).rejects.toThrow(/lock lost/);
    expect(world.log).toEqual([]);
  });

  it('reads nothing and takes no lock where nothing is billed', async () => {
    const world = fakeRecord();
    const listUnsettled = vi.fn(world.settle.listUnsettled);
    const pool = vi.fn(oneLock());
    expect(await settleMachineActivitySerialized({ ...world.settle, billingEnabled: () => false, listUnsettled }, pool)).toEqual({ outcome: 'disabled' });
    expect(listUnsettled).not.toHaveBeenCalled();
    expect(pool).not.toHaveBeenCalled();
  });
});
