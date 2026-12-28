/**
 * What happens to a task's triggers when its page or its drive goes to the trash: they are switched off in the
 * transaction that trashes it, and stay off after a restore until someone saves them again. The rows and their
 * workflows stay, so a restored task still shows what was set up.
 */
import { db } from '@pagespace/db/db';
import { and, eq, inArray, sql, type SQL } from '@pagespace/db/operators';
import { drives, pages } from '@pagespace/db/schema/core';
import { taskItems } from '@pagespace/db/schema/tasks';
import { taskTriggers } from '@pagespace/db/schema/task-triggers';
import { DRIVE_TRASHED_TRIGGER_REASON, TASK_TRASHED_TRIGGER_REASON } from '../permissions/automation-ownership';

type Executor = Pick<typeof db, 'select' | 'update'>;

/** Why a task's trigger may not fire, or null when neither its page nor its drive is in the trash. */
export function taskTrashedReason(task: { pageTrashed: boolean; driveTrashed: boolean }): string | null {
  if (task.pageTrashed) return TASK_TRASHED_TRIGGER_REASON;
  return task.driveTrashed ? DRIVE_TRASHED_TRIGGER_REASON : null;
}

/** The same for one task, read now. Null for a task that is gone. */
export async function findTaskTrashedReason(taskId: string): Promise<string | null> {
  const [task] = await db
    .select({ pageTrashed: pages.isTrashed, driveTrashed: drives.isTrashed })
    .from(taskItems)
    .innerJoin(pages, eq(pages.id, taskItems.pageId))
    .innerJoin(drives, eq(drives.id, pages.driveId))
    .where(eq(taskItems.id, taskId));
  return task ? taskTrashedReason(task) : null;
}

async function disableTriggers(executor: Executor, onPages: SQL, reason: string): Promise<void> {
  const disabled = await executor
    .update(taskTriggers)
    .set({ isEnabled: false, lastFireError: reason })
    .where(and(
      eq(taskTriggers.isEnabled, true),
      inArray(taskTriggers.taskItemId, executor.select({ id: taskItems.id }).from(taskItems).where(onPages)),
    ))
    .returning({ taskId: taskTriggers.taskItemId });
  if (disabled.length === 0) return;

  // None of a task's triggers is on now, so this is what recomputing its metadata would say.
  await executor
    .update(taskItems)
    .set({ metadata: sql`COALESCE(${taskItems.metadata}, '{}'::jsonb) || '{"triggerTypes": [], "hasTrigger": false}'::jsonb` })
    .where(inArray(taskItems.id, [...new Set(disabled.map((row) => row.taskId))]));
}

/**
 * Switch off the triggers of the tasks on exactly these pages, which are going to the trash. Call it before the first
 * page write that logs activity: from that write on the transaction holds the global activity log lock. Throws on
 * failure, so the caller's transaction rolls back.
 */
export async function disableTriggersOfTrashedTasks(executor: Executor, pageIds: readonly string[]): Promise<void> {
  if (pageIds.length === 0) return;
  await disableTriggers(executor, inArray(taskItems.pageId, [...pageIds]), TASK_TRASHED_TRIGGER_REASON);
}

/** The same for every task in a drive that is going to the trash. Its pages keep their own state. */
export async function disableTriggersOfTrashedDrive(executor: Executor, driveId: string): Promise<void> {
  const inDrive = executor.select({ id: pages.id }).from(pages).where(eq(pages.driveId, driveId));
  await disableTriggers(executor, inArray(taskItems.pageId, inDrive), DRIVE_TRASHED_TRIGGER_REASON);
}
