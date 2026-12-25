import { describe, expect, it } from 'vitest';
import { createSlots, isRollbackBusy, RollbackBusyError, rollbackBusyResponse } from '../rollback-slots';

/** A run that ends when told to. */
function held() {
  let finish = () => {};
  const done = new Promise<void>((resolve) => { finish = resolve; });
  return { run: () => done, finish: () => finish() };
}

describe('createSlots', () => {
  it('given more people than slots, should run them in order and never more than the limit at once', async () => {
    const withSlot = createSlots(2, 1000);
    const started: number[] = [];
    let running = 0;
    let most = 0;
    const results = await Promise.all([0, 1, 2, 3, 4].map((n) => withSlot(`person-${n}`, async () => {
      started.push(n);
      most = Math.max(most, ++running);
      await new Promise((resolve) => setTimeout(resolve, 5));
      running -= 1;
      return n * 10;
    })));
    expect(results).toEqual([0, 10, 20, 30, 40]);
    expect(started).toEqual([0, 1, 2, 3, 4]);
    expect(most).toBe(2);
  });

  it('given one person with several, should run one, keep one waiting, refuse the next, and let others pass', async () => {
    const withSlot = createSlots(2, 1000);
    const [first, second] = [held(), held()];
    const started: string[] = [];
    const running = withSlot('a', first.run);
    const waiting = withSlot('a', () => { started.push('second'); return second.run(); });
    await expect(withSlot('a', async () => { started.push('third'); })).rejects.toBeInstanceOf(RollbackBusyError);
    expect(await withSlot('b', async () => 'passed')).toBe('passed');
    expect(started).toEqual([]);
    first.finish();
    await running;
    expect(started).toEqual(['second']);
    second.finish();
    await waiting;
    expect(await withSlot('a', async () => 'later')).toBe('later');
  });

  it('given a run that fails, should pass the error on and free its slot', async () => {
    const withSlot = createSlots(1, 1000);
    const failing = withSlot('a', async () => { throw new Error('failed'); });
    const waiting = withSlot('b', async () => 'next');
    await expect(failing).rejects.toThrow('failed');
    expect(await waiting).toBe('next');
    expect(await withSlot('a', async () => 'later')).toBe('later');
  });

  it('given a wait that gets too long, should say so without running, and leave the slots as they were', async () => {
    const withSlot = createSlots(1, 10);
    const long = held();
    const running = withSlot('a', long.run);
    let ran = false;
    for (const person of ['b', 'a']) await expect(withSlot(person, async () => { ran = true; })).rejects.toBeInstanceOf(RollbackBusyError);
    long.finish();
    await running;
    expect(ran).toBe(false);
    for (const person of ['a', 'b']) expect(await withSlot(person, async () => 'free')).toBe('free');
  });
});

describe('rollbackBusyResponse', () => {
  it('given a deadlock, wrapped or not, should say that something else changed, and otherwise that it is busy', async () => {
    const deadlock = Object.assign(new Error('deadlock detected'), { code: '40P01' });
    const changed = 'Something else changed at the same time. Try again.';
    for (const [error, text] of [
      [deadlock, changed],
      [new Error('Failed query', { cause: deadlock }), changed],
      [new RollbackBusyError(), 'Too many changes are being undone right now. Try again in a moment.'],
    ] as const) {
      const response = rollbackBusyResponse(error);
      expect(response?.status).toBe(503);
      expect((await response?.json()).error).toBe(text);
    }
  });

  it('given any other error, should leave it to the caller', () => {
    const other = Object.assign(new Error('duplicate key'), { code: '23505' });
    expect(isRollbackBusy(other)).toBe(false);
    expect(rollbackBusyResponse(other)).toBeNull();
  });
});
