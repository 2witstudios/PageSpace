import { db } from '@pagespace/db/db';
import { count, sql, type SQL } from '@pagespace/db/operators';
import { activityLogs } from '@pagespace/db/schema/monitoring';

/**
 * How many activity rows match a condition that includes the access rule. The rule's lookups are cheap to run but
 * planned as expensive, so Postgres would compile the query first, which takes longer than running it (over 300 ms on
 * 200 000 rows). Compilation is switched off for this one query.
 */
export async function countActivities(where: SQL | undefined): Promise<number> {
  return db.transaction(async (tx) => {
    await tx.execute(sql`set local jit = off`);
    const [row] = await tx.select({ total: count() }).from(activityLogs).where(where);
    return row?.total ?? 0;
  });
}
