/**
 * `createAccountChangeLock` — the per-account lock the authority's changes run
 * under (slice 2): a main-DB advisory lock, so two web replicas editing one
 * account never interleave describe → rebind → record. Non-blocking: a change
 * that finds it held is `busy` (the UI says "someone else is changing it"); one whose lock connection failed is
 * `unavailable`, which is not the same thing and must not be shown as it.
 */
import { withAdvisoryLock, type AdvisoryLockPool } from '@pagespace/db/advisory-lock';
import type { AccountAuthorityDeps } from './account-authority-executor';

export function createAccountChangeLock(pool: AdvisoryLockPool): AccountAuthorityDeps['lockAccount'] {
  return async (accountId, fn) => {
    // The lock's loss signal reaches the change, so a step that must not run without exclusion can stop (a model
    // key's activation, ADR 0009).
    const locked = await withAdvisoryLock(pool, `agent-accounts:change:${accountId}`, (signal) => fn(signal));
    if (locked.outcome === 'acquired') return { acquired: true, result: locked.result, lockLost: locked.lockLost };
    // `busy`: someone else holds it. `unavailable`: the lock's own connection failed, so nobody may hold it at all.
    return { acquired: false, reason: locked.outcome === 'lock_busy' ? 'busy' : 'unavailable' };
  };
}
