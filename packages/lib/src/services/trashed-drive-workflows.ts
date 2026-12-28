/**
 * What happens to a drive's workflows while it is in the trash: they stay on, but no run starts. The crons leave them
 * alone, every other way to start one is refused, and restoring the drive passes over what came due meanwhile.
 *
 * A task's trigger is switched off instead (trashed-task-triggers.ts): it fires once, for one task. A schedule is a
 * standing setting that recurs, so it goes on when its drive comes back.
 *
 * An agent does not run by itself while its own drive is in the trash either, whatever would start it: a workflow of
 * another drive, a wakeup, a watch, a mention, or another agent's message.
 */
import { db } from '@pagespace/db/db';
import { and, eq, inArray, isNotNull, lte, sql, type SQL } from '@pagespace/db/operators';
import { calendarTriggers } from '@pagespace/db/schema/calendar-triggers';
import { drives, pages } from '@pagespace/db/schema/core';
import { workflowRuns } from '@pagespace/db/schema/workflow-runs';
import { workflows } from '@pagespace/db/schema/workflows';
import { loggers } from '../logging/logger-config';
import { AGENT_DRIVE_TRASHED_REASON, DRIVE_TRASHED_TRIGGER_REASON } from '../permissions/automation-ownership';
import { getNextRunDate } from './next-run-date';

type Executor = Pick<typeof db, 'select' | 'update' | 'insert'>;

/** Rows per insert: Postgres takes a bounded number of values in one statement. */
const CHUNK = 1000;

/** Why no workflow of this drive may run, read now, or null when the drive is not in the trash. */
export async function findDriveTrashedReason(driveId: string): Promise<string | null> {
  const [drive] = await db.select({ isTrashed: drives.isTrashed }).from(drives).where(eq(drives.id, driveId));
  return drive?.isTrashed ? DRIVE_TRASHED_TRIGGER_REASON : null;
}

/** Those of these agents whose drive is in the trash, read now. Trashing a drive does not mark its pages. */
export async function agentsInTrashedDrives(agentPageIds: readonly string[]): Promise<Set<string>> {
  if (agentPageIds.length === 0) return new Set();
  const rows = await db
    .select({ id: pages.id })
    .from(pages)
    .innerJoin(drives, eq(drives.id, pages.driveId))
    .where(and(inArray(pages.id, [...agentPageIds]), eq(drives.isTrashed, true)));
  return new Set(rows.map(({ id }) => id));
}

/** Why a workflow of `driveId` that uses these agents may not run, or null: its drive, or that of an agent, is in the trash. */
export async function findWorkflowTrashedReason(driveId: string, agentPageIds: readonly string[]): Promise<string | null> {
  const ofDrive = await findDriveTrashedReason(driveId);
  if (ofDrive) return ofDrive;
  return (await agentsInTrashedDrives(agentPageIds)).size > 0 ? AGENT_DRIVE_TRASHED_REASON : null;
}

/** For a cron's query over `workflows`: only those whose drive is not in the trash. */
export const workflowDriveIsLive = (): SQL =>
  sql`NOT EXISTS (SELECT 1 FROM ${drives} WHERE ${drives.id} = ${workflows.driveId} AND ${drives.isTrashed})`;

/** The same for a query over `calendar_triggers`. */
export const calendarTriggerDriveIsLive = (): SQL => sql`NOT EXISTS (
  SELECT 1 FROM ${workflows} INNER JOIN ${drives} ON ${drives.id} = ${workflows.driveId}
  WHERE ${workflows.id} = ${calendarTriggers.workflowId} AND ${drives.isTrashed}
)`;

function nextRunOf(workflow: { id: string; cronExpression: string | null; timezone: string }): Date | null {
  if (workflow.cronExpression === null) return null;
  try {
    return getNextRunDate(workflow.cronExpression, workflow.timezone);
  } catch {
    loggers.api.warn('Restored drive: a workflow has a schedule that cannot be read', { workflowId: workflow.id });
    return null;
  }
}

/**
 * Pass over the runs a drive missed in the trash, so that none of them starts once it is back: a schedule moves to its
 * next time from now, and a calendar trigger that came due gets a skipped run that says why. Call it in the transaction
 * that restores the drive, before the drive is written: one that is not in the trash has missed nothing, and is left as
 * it is. Until the transaction commits, the crons still leave its workflows alone.
 */
export async function passOverRunsMissedInTrash(executor: Executor, driveId: string): Promise<void> {
  const [drive] = await executor.select({ isTrashed: drives.isTrashed }).from(drives).where(eq(drives.id, driveId)).for('no key update');
  if (!drive?.isTrashed) return;

  const now = new Date();
  const overdue = await executor
    .select({ id: workflows.id, cronExpression: workflows.cronExpression, timezone: workflows.timezone })
    .from(workflows)
    .where(and(eq(workflows.driveId, driveId), isNotNull(workflows.cronExpression), lte(workflows.nextRunAt, now)))
    .orderBy(workflows.id)
    .for('no key update');
  for (const workflow of overdue) {
    await executor.update(workflows).set({ nextRunAt: nextRunOf(workflow) }).where(eq(workflows.id, workflow.id));
  }

  const missed = await executor
    .select({ id: calendarTriggers.id, workflowId: calendarTriggers.workflowId, triggerAt: calendarTriggers.triggerAt })
    .from(calendarTriggers)
    .innerJoin(workflows, eq(workflows.id, calendarTriggers.workflowId))
    .where(and(
      eq(workflows.driveId, driveId),
      lte(calendarTriggers.triggerAt, now),
      sql`NOT EXISTS (
        SELECT 1 FROM ${workflowRuns}
        WHERE ${workflowRuns.sourceTable} = 'calendarTriggers'
          AND ${workflowRuns.sourceId} = ${calendarTriggers.id}
      )`,
    ));
  const skipped = missed.map(({ id, workflowId, triggerAt }) => ({
    workflowId,
    sourceTable: 'calendarTriggers' as const,
    sourceId: id,
    triggerAt,
    status: 'cancelled' as const,
    endedAt: now,
    error: DRIVE_TRASHED_TRIGGER_REASON,
  }));
  for (let i = 0; i < skipped.length; i += CHUNK) await executor.insert(workflowRuns).values(skipped.slice(i, i + CHUNK));
}
