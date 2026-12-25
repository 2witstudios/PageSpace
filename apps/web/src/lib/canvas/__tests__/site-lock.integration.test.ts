// @vitest-environment node
/**
 * A drive's site writes take turns, on connections no other lock uses — REAL Postgres.
 *
 * Requires DATABASE_URL → a running Postgres. FAILS LOUDLY when no DB is reachable.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import { createId } from '@paralleldrive/cuid2';
import { getAdvisoryLockPool, getSiteLockPool, pool } from '@pagespace/db/db';
import { requireDb } from '@pagespace/db/test/require-db';
import { withSiteLock } from '../site-lock';

let dbAvailable = false;
beforeAll(async () => {
  try {
    await pool.query('SELECT 1');
    dbAvailable = true;
  } catch (error) {
    requireDb('site-lock.integration.test.ts', error);
  }
});

describe('withSiteLock', () => {
  it('runs one write of a drive at a time, and other drives meanwhile', async () => {
    if (!dbAvailable) return;
    const [drive, other] = [createId(), createId()];
    const steps: string[] = [];
    await withSiteLock(drive, async () => {
      const second = withSiteLock(drive, async () => { steps.push('second'); });
      await withSiteLock(other, async () => { steps.push('other drive'); });
      await new Promise((resolve) => setTimeout(resolve, 100));
      steps.push('first');
      return { second };
    }).then(({ second }) => second);
    expect(steps).toEqual(['other drive', 'first', 'second']);
  });

  it('holds no connection of the pool that chat and billing locks use', async () => {
    if (!dbAvailable) return;
    await withSiteLock(createId(), async () => {
      expect(getAdvisoryLockPool().totalCount).toBe(0);
      expect(getSiteLockPool().totalCount).toBeGreaterThan(0);
    });
  });
});
