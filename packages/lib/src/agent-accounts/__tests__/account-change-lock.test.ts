/**
 * `createAccountChangeLock`: the authority's per-account (and per-person model-key) lock over a main-DB advisory lock.
 * Pinned: a held lock runs the change and hands it the lock's loss signal (ADR 0009: a model key is never activated
 * once exclusion is gone); a busy or broken lock runs nothing.
 */
import { describe, expect, it, vi } from 'vitest';

const { mockWithAdvisoryLock } = vi.hoisted(() => ({ mockWithAdvisoryLock: vi.fn() }));
vi.mock('@pagespace/db/advisory-lock', () => ({ withAdvisoryLock: mockWithAdvisoryLock }));

import { createAccountChangeLock } from '../account-change-lock';

const pool = {} as never;

describe('createAccountChangeLock', () => {
  it('given the lock acquired, should run the change with the lock\'s loss signal and return its result', async () => {
    const signal = new AbortController().signal;
    mockWithAdvisoryLock.mockImplementation(async (_pool: unknown, key: string, fn: (s: AbortSignal) => Promise<unknown>) => ({ outcome: 'acquired', result: { key, ran: await fn(signal) }, lockLost: false }));
    const seen: Array<AbortSignal | undefined> = [];
    const result = await createAccountChangeLock(pool)('acct_1', async (lockLost) => {
      seen.push(lockLost);
      return 'done';
    });
    expect([result, seen[0] === signal]).toEqual([{ acquired: true, result: { key: 'agent-accounts:change:acct_1', ran: 'done' }, lockLost: false }, true]);
  });

  it('given the lock busy or its connection failing, should run nothing and report it not acquired', async () => {
    const change = vi.fn(async () => 'done');
    mockWithAdvisoryLock.mockResolvedValueOnce({ outcome: 'lock_busy' });
    const busy = await createAccountChangeLock(pool)('acct_1', change);
    mockWithAdvisoryLock.mockResolvedValueOnce({ outcome: 'connection_error', error: new Error('reset') });
    const broken = await createAccountChangeLock(pool)('acct_1', change);
    expect([busy, broken, change.mock.calls.length]).toEqual([{ acquired: false, reason: 'busy' }, { acquired: false, reason: 'unavailable' }, 0]);
  });
});
