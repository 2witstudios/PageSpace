import { describe, expect, it } from 'vitest';
import { createSlots } from '../rollback-slots';

describe('createSlots', () => {
  it('given more runs than slots, should run them in order and never more than the limit at once', async () => {
    const withSlot = createSlots(2);
    const started: number[] = [];
    let running = 0;
    let most = 0;
    const results = await Promise.all([0, 1, 2, 3, 4].map((n) => withSlot(async () => {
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

  it('given a run that fails, should pass the error on and free its slot', async () => {
    const withSlot = createSlots(1);
    const failing = withSlot(async () => { throw new Error('failed'); });
    const waiting = withSlot(async () => 'next');
    await expect(failing).rejects.toThrow('failed');
    expect(await waiting).toBe('next');
    expect(await withSlot(async () => 'later')).toBe('later');
  });
});
