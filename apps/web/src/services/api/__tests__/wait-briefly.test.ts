import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { waitBriefly } from '../wait-briefly';

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

it('given work that ends soon, should wait for it and leave no timer behind', async () => {
  let done = false;
  const waiting = waitBriefly(new Promise<void>((resolve) => { setTimeout(() => { done = true; resolve(); }, 100); }));
  await vi.advanceTimersByTimeAsync(100);
  await waiting;
  expect(done).toBe(true);
  expect(vi.getTimerCount()).toBe(0);
});

it('given long work, should stop waiting while the work goes on', async () => {
  let done = false;
  const waiting = waitBriefly(new Promise<void>((resolve) => { setTimeout(() => { done = true; resolve(); }, 60_000); }));
  await vi.advanceTimersByTimeAsync(2000);
  await waiting;
  expect(done).toBe(false);
  await vi.advanceTimersByTimeAsync(58_000);
  expect(done).toBe(true);
});
