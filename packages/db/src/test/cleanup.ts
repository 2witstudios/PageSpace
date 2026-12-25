import { sql, type SQL } from 'drizzle-orm';
import { db } from '../db';
import { drives } from '../schema/core';

/** The lock that every insert into activity_logs holds: ACTIVITY_CHAIN_LOCK_KEY in @pagespace/lib, which imports this package. */
const ACTIVITY_CHAIN_LOCK_KEY = 5829174063;

/**
 * Deletes a test's drives. Activity logs are written in the background, so one of the test before may still be running,
 * and it locks the same drive and pages in another order: a deadlock. Its lock is taken first, so this waits for it, and
 * a later one waits for this.
 */
export async function deleteDrives(where: SQL | undefined): Promise<void> {
  await db.transaction(async (tx) => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(${ACTIVITY_CHAIN_LOCK_KEY})`);
    await tx.delete(drives).where(where);
  });
}
