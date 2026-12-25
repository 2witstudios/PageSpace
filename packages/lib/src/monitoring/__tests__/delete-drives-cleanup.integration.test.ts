/** The cleanup the Postgres tests share waits for an activity log that is still being written. */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { db } from '@pagespace/db/db';
import { eq, sql } from '@pagespace/db/operators';
import { users } from '@pagespace/db/schema/auth';
import { drives } from '@pagespace/db/schema/core';
import { deleteDrives } from '@pagespace/db/test/cleanup';
import { factories } from '@pagespace/db/test/factories';
import { requireDb } from '@pagespace/db/test/require-db';
import { ACTIVITY_CHAIN_LOCK_KEY } from '../activity-logger';

let dbAvailable = false;
let userId = '';

beforeAll(async () => {
  try {
    userId = (await factories.createUser()).id;
    dbAvailable = true;
  } catch (error) {
    requireDb('delete-drives-cleanup.integration.test.ts', error);
  }
});
afterAll(async () => {
  if (dbAvailable) await db.delete(users).where(eq(users.id, userId));
});

const waiting = async (pid: number) => {
  const { rows } = await db.execute<{ blocked: boolean }>(sql`
    SELECT EXISTS (SELECT 1 FROM pg_stat_activity WHERE ${pid}::int = ANY (pg_blocking_pids(pid))) AS blocked`);
  return rows[0].blocked;
};

describe('deleteDrives', () => {
  it('waits for an activity log that has locked the page and is about to lock the drive', async () => {
    if (!dbAvailable) return;
    const drive = await factories.createDrive(userId);
    const page = await factories.createPage(drive.id);
    let cleanup: Promise<void> | undefined;

    await db.transaction(async (log) => {
      await log.execute(sql`SELECT pg_advisory_xact_lock(${ACTIVITY_CHAIN_LOCK_KEY})`);
      await log.execute(sql`SELECT 1 FROM pages WHERE id = ${page.id} FOR KEY SHARE`);
      const { rows: [{ pid }] } = await log.execute<{ pid: number }>(sql`SELECT pg_backend_pid() AS pid`);
      cleanup = deleteDrives(eq(drives.id, drive.id));
      cleanup.catch(() => {});
      await expect.poll(() => waiting(pid)).toBe(true);
      await log.execute(sql`SELECT 1 FROM drives WHERE id = ${drive.id} FOR KEY SHARE`);
    });

    await cleanup;
    expect(await db.select().from(drives).where(eq(drives.id, drive.id))).toEqual([]);
  });
});
