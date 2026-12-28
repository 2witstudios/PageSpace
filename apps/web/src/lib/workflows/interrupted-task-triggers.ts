import { db } from '@pagespace/db/db';
import { and, asc, eq, inArray, lte } from '@pagespace/db/operators';
import { taskTriggers } from '@pagespace/db/schema/task-triggers';
import { workflowRuns } from '@pagespace/db/schema/workflow-runs';
import { INTERRUPTED_AFTER_MS, interruptedClaim } from './core/due-trigger';
import { claimedTrigger } from './task-trigger-helpers';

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

  const runs = await db
    .select({ sourceId: workflowRuns.sourceId, status: workflowRuns.status, startedAt: workflowRuns.startedAt, error: workflowRuns.error })
    .from(workflowRuns)
    .where(and(eq(workflowRuns.sourceTable, 'taskTriggers'), inArray(workflowRuns.sourceId, left.map(({ id }) => id))));

  for (const trigger of left) {
    if (!trigger.lastFiredAt) continue;
    const next = interruptedClaim(trigger.lastFiredAt, runs.filter(({ sourceId }) => sourceId === trigger.id));
    if (next.act === 'wait') continue;
    await db.update(taskTriggers)
      .set(next.act === 'retry' ? { lastFiredAt: null } : { isEnabled: false, lastFireError: next.error })
      .where(and(claimedTrigger(trigger), eq(taskTriggers.isEnabled, true)));
  }
}
