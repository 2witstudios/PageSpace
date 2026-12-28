import { db } from '@pagespace/db/db';
import { and, asc, eq, lte } from '@pagespace/db/operators';
import { taskTriggers } from '@pagespace/db/schema/task-triggers';
import { INTERRUPTED_AFTER_MS, interruptedClaim } from './core/due-trigger';
import { claimedTrigger } from './task-trigger-helpers';
import { runsOfTriggers } from './task-trigger-runs';

const MAX_RECOVERED = 50;

/**
 * Settle the due-date triggers a stopped server left claimed: without this they would never run and never say so.
 * Each write holds only while that claim stands, so a run still going keeps the last word.
 */
export async function recoverInterruptedTriggers(now: Date): Promise<void> {
  const left = await db.select().from(taskTriggers)
    .where(and(
      eq(taskTriggers.triggerType, 'due_date'),
      eq(taskTriggers.isEnabled, true),
      lte(taskTriggers.lastFiredAt, new Date(now.getTime() - INTERRUPTED_AFTER_MS)),
    ))
    .orderBy(asc(taskTriggers.lastFiredAt))
    .limit(MAX_RECOVERED);
  if (left.length === 0) return;

  const runs = await runsOfTriggers(db, left.map(({ id }) => id));

  for (const trigger of left) {
    if (!trigger.lastFiredAt) continue;
    const next = interruptedClaim(trigger.lastFiredAt, runs.filter(({ sourceId }) => sourceId === trigger.id));
    if (next.act === 'wait') continue;
    await db.update(taskTriggers)
      .set(next.act === 'retry' ? { lastFiredAt: null } : { isEnabled: false, lastFireError: next.error })
      .where(and(claimedTrigger(trigger), eq(taskTriggers.isEnabled, true)));
  }
}
