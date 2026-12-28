import { db } from '@pagespace/db/db'
import { eq, and, inArray, isNull } from '@pagespace/db/operators'
import { taskItems } from '@pagespace/db/schema/tasks'
import { workflows } from '@pagespace/db/schema/workflows';
import { taskTriggers } from '@pagespace/db/schema/task-triggers';
import { executeWorkflow, type WorkflowExecutionInput } from './workflow-executor';
import { creditAdmission } from './workflow-credit-gate';
import { loggers } from '@pagespace/lib/logging/logger-config';
import { errorLogFields } from '@pagespace/lib/logging/error-cause';
import { AgentTriggerInputError, validateAgentTrigger, type AgentTriggerPayload, type CanViewPage, type IsAgentClosed } from './agent-trigger-shared';
import { editTakesOver, lockWorkflowForEdit } from './run-definition';
import { DEFAULT_TRIGGER_PROMPT } from './core/run-definition';
import { automationRunOwner, DUE_DATE_CLEARED_REASON, DUE_DATE_PASSED_TRIGGER_REASON } from '@pagespace/lib/permissions/automation-ownership';
import { isTooLateToRun, savingArms } from './core/due-trigger';
import { hasRested, runsOfTriggers } from './task-trigger-runs';
import { findTaskTrashedReason } from '@pagespace/lib/services/trashed-task-triggers';

export interface AgentTriggerInput extends AgentTriggerPayload {
  triggerType: 'due_date' | 'completion';
}

export interface CreateTaskTriggerWorkflowParams {
  database: typeof db;
  driveId: string;
  userId: string;
  taskId: string;
  taskMetadata: Record<string, unknown> | null;
  agentTrigger: AgentTriggerInput;
  canViewPage: CanViewPage;
  isAgentClosed: IsAgentClosed;
  dueDate: Date | null;
  timezone: string;
}

export interface TaskTriggerWorkflowResult {
  workflowId: string;
  triggerId: string;
  triggerType: 'due_date' | 'completion';
  nextRunAt: Date | null;
  isEnabled: boolean;
  /** Whether this edit moved the trigger from someone else to the person saving. */
  nowRunsAsSaver: boolean;
  /** False when a due-date trigger was saved but has already started, and so does not start again (savingArms). */
  armed: boolean;
}

const logger = loggers.api.child({ module: 'task-trigger-helpers' });

/**
 * Recompute taskItems.metadata.triggerTypes / hasTrigger from the live taskTriggers table.
 * Use this after any insert/upsert/disable so metadata never drifts from DB truth — in
 * particular it stays correct when an agent page cascade-deletes a workflow row, which
 * cascades to its task_triggers row, without touching the task itself.
 */
export async function recomputeTaskTriggerMetadata(
  database: Pick<typeof db, 'select' | 'update'>,
  taskId: string,
  baseMetadata: Record<string, unknown> | null,
): Promise<void> {
  const rows = await database
    .select({ triggerType: taskTriggers.triggerType })
    .from(taskTriggers)
    .where(and(
      eq(taskTriggers.taskItemId, taskId),
      eq(taskTriggers.isEnabled, true),
    ));
  const triggerTypes = Array.from(new Set(rows.map((r) => r.triggerType)));
  await database.update(taskItems).set({
    metadata: {
      ...(baseMetadata ?? {}),
      triggerTypes,
      hasTrigger: triggerTypes.length > 0,
    },
  }).where(eq(taskItems.id, taskId));
}

/**
 * The trigger as a run claimed it. Editing a trigger re-arms it, so a run that was already going writes its outcome
 * only while its own claim stands and never switches the edited trigger off.
 */
export function claimedTrigger(trigger: { id: string; lastFiredAt: Date | null }) {
  return trigger.lastFiredAt
    ? and(eq(taskTriggers.id, trigger.id), eq(taskTriggers.lastFiredAt, trigger.lastFiredAt))
    : eq(taskTriggers.id, trigger.id);
}

/**
 * Create (or upsert) a task trigger.
 *
 * Validates agent page, instruction page, and context pages, then atomically
 * writes one workflows row (execution payload) and one task_triggers row
 * (the "when") in a single transaction. The transaction reads the existing
 * task_triggers row (if any) by (taskItemId, triggerType) and either updates
 * the linked workflow + trigger in place, or inserts a fresh pair. The
 * select-then-branch shape is intentional: a single onConflictDoUpdate would
 * orphan the previously-linked workflows row when the workflowId changes,
 * and reusing the same workflowId across upserts means the workflow update
 * targets a known id rather than a returned excluded.workflowId.
 *
 * A due-date trigger that already started is saved but not armed again, unless savingArms says so.
 *
 * An edit that changes what the run does also makes `userId` the person it runs as (run-definition.ts).
 */
export async function createTaskTriggerWorkflow(params: CreateTaskTriggerWorkflowParams): Promise<TaskTriggerWorkflowResult> {
  const { database, driveId, userId, taskId, taskMetadata, agentTrigger, canViewPage, isAgentClosed, dueDate, timezone } = params;
  const triggerType = agentTrigger.triggerType;

  if (triggerType === 'due_date' && !dueDate) {
    throw new AgentTriggerInputError('Due date is required for due_date triggers');
  }

  const [kept] = await database
    .select({ instructionPageId: workflows.instructionPageId, contextPageIds: workflows.contextPageIds })
    .from(taskTriggers)
    .innerJoin(workflows, eq(workflows.id, taskTriggers.workflowId))
    .where(and(eq(taskTriggers.taskItemId, taskId), eq(taskTriggers.triggerType, triggerType)));
  await validateAgentTrigger(database, {
    driveId,
    agentTrigger,
    canViewPage,
    isAgentClosed,
    kept,
    entityLabel: 'task list',
  });

  const contextPageIds = agentTrigger.contextPageIds ?? [];
  const triggerPrompt = agentTrigger.prompt || DEFAULT_TRIGGER_PROMPT;
  const nextRunAt = triggerType === 'due_date' && dueDate ? dueDate : null;

  const result = await database.transaction(async (tx) => {
    const existing = await tx
      .select({ workflowId: taskTriggers.workflowId, id: taskTriggers.id })
      .from(taskTriggers)
      .where(and(
        eq(taskTriggers.taskItemId, taskId),
        eq(taskTriggers.triggerType, triggerType),
      ));

    if (existing.length > 0) {
      const workflowId = existing[0].workflowId;
      // [D-OW-36] Editing the trigger of an owner-left workflow saves the edit but never switches it back
      // on: only an Owner or Admin's reassignment does.
      const current = await lockWorkflowForEdit(tx, workflowId);
      const ownerLeft = Boolean(current?.ownerLeftAt);
      const definition = {
        agentPageId: agentTrigger.agentPageId,
        prompt: triggerPrompt,
        instructionPageId: agentTrigger.instructionPageId ?? null,
        contextPageIds,
      };
      const takesOver = current !== null && editTakesOver(current, definition);
      await tx.update(workflows).set({
        ...definition,
        timezone,
        ...(takesOver ? { createdBy: userId } : {}),
        ...(ownerLeft ? {} : { isEnabled: true }),
      }).where(eq(workflows.id, workflowId));

      // Read under a lock: a tick that claims the trigger meanwhile must not have its claim cleared.
      const [trigger] = await tx
        .select({ claimedAt: taskTriggers.lastFiredAt, isEnabled: taskTriggers.isEnabled, ranFor: taskTriggers.nextRunAt })
        .from(taskTriggers)
        .where(eq(taskTriggers.id, existing[0].id))
        .for('update');
      const armed = triggerType === 'completion' || !trigger?.claimedAt
        || savingArms(trigger, dueDate, await runsOfTriggers(tx, [existing[0].id]), new Date());
      if (armed) {
        await tx.update(taskTriggers).set({
          nextRunAt,
          lastFiredAt: null,
          lastFireError: null,
          isEnabled: true,
        }).where(eq(taskTriggers.id, existing[0].id));
      }

      return {
        workflowId, triggerId: existing[0].id, armed,
        nextRunAt: armed ? nextRunAt : trigger.ranFor,
        isEnabled: (armed || trigger.isEnabled) && !ownerLeft,
        nowRunsAsSaver: takesOver && current.createdBy !== userId,
      };
    } else {
      const [createdWorkflow] = await tx.insert(workflows).values({
        driveId,
        createdBy: userId,
        name: `task-trigger-${triggerType}-${taskId}`,
        agentPageId: agentTrigger.agentPageId,
        prompt: triggerPrompt,
        instructionPageId: agentTrigger.instructionPageId ?? null,
        contextPageIds,
        triggerType: 'cron',
        timezone,
        isEnabled: true,
      }).returning({ id: workflows.id });

      const [createdTrigger] = await tx.insert(taskTriggers).values({
        workflowId: createdWorkflow.id,
        taskItemId: taskId,
        triggerType,
        nextRunAt,
        isEnabled: true,
      }).returning({ id: taskTriggers.id });

      return { workflowId: createdWorkflow.id, triggerId: createdTrigger.id, armed: true, nextRunAt, isEnabled: true, nowRunsAsSaver: false };
    }
  });

  await recomputeTaskTriggerMetadata(database, taskId, taskMetadata);

  return { ...result, triggerType };
}

/**
 * Update the nextRunAt for a task's due-date trigger when the due date changes.
 * A trigger that is waiting moves with the date. One that was closed only for its date (it had passed, or it was
 * cleared) never ran, so a new date switches it on again. One that ran, or was switched off for any other reason,
 * stays as it is.
 */
export async function syncTaskDueDateTrigger(taskId: string, newDueDate: Date | null): Promise<void> {
  try {
    if (newDueDate) {
      await db.update(taskTriggers).set({ nextRunAt: newDueDate }).where(
        and(
          eq(taskTriggers.taskItemId, taskId),
          eq(taskTriggers.triggerType, 'due_date'),
          eq(taskTriggers.isEnabled, true),
          isNull(taskTriggers.lastFiredAt),
        ),
      );
      if (isTooLateToRun(newDueDate, new Date())) return;
      await db.update(taskTriggers).set({ nextRunAt: newDueDate, lastFiredAt: null, lastFireError: null, isEnabled: true }).where(
        and(
          eq(taskTriggers.taskItemId, taskId),
          eq(taskTriggers.triggerType, 'due_date'),
          eq(taskTriggers.isEnabled, false),
          inArray(taskTriggers.lastFireError, [DUE_DATE_PASSED_TRIGGER_REASON, DUE_DATE_CLEARED_REASON]),
          // A workflow switched off since (its agent left the drive, its owner left) keeps its trigger off.
          inArray(taskTriggers.workflowId, db.select({ id: workflows.id }).from(workflows)
            .where(and(eq(workflows.isEnabled, true), isNull(workflows.ownerLeftAt)))),
        ),
      );
    } else {
      await db.update(taskTriggers).set({
        isEnabled: false,
        lastFireError: DUE_DATE_CLEARED_REASON,
        nextRunAt: null,
      }).where(
        and(
          eq(taskTriggers.taskItemId, taskId),
          eq(taskTriggers.triggerType, 'due_date'),
          eq(taskTriggers.isEnabled, true),
          isNull(taskTriggers.lastFiredAt),
        ),
      );
    }
  } catch (err) {
    logger.error('Failed to sync task due date trigger', { taskItemId: taskId, ...errorLogFields(err) });
  }
}

/**
 * Cancel a task's pending due-date trigger with a reason.
 */
export async function cancelTaskDueDateTrigger(taskId: string, reason: string): Promise<void> {
  try {
    await db.update(taskTriggers).set({
      isEnabled: false,
      lastFireError: reason,
    }).where(
      and(
        eq(taskTriggers.taskItemId, taskId),
        eq(taskTriggers.triggerType, 'due_date'),
        eq(taskTriggers.isEnabled, true),
        isNull(taskTriggers.lastFiredAt),
      ),
    );
  } catch (err) {
    logger.error('Failed to cancel task due date trigger', { taskItemId: taskId, ...errorLogFields(err) });
  }
}

/**
 * Fire a task's completion trigger.
 * Atomically claims the matching task_triggers row (lastFiredAt IS NULL guard) so
 * one fire ever happens per row, then loads the linked workflow and executes it.
 */
export async function fireCompletionTrigger(taskId: string): Promise<void> {
  try {
    const [completionTrigger] = await db
      .select()
      .from(taskTriggers)
      .where(
        and(
          eq(taskTriggers.taskItemId, taskId),
          eq(taskTriggers.triggerType, 'completion'),
          eq(taskTriggers.isEnabled, true),
        ),
      );

    if (!completionTrigger || completionTrigger.lastFiredAt !== null) return;

    // Completed while this trigger's own run is going, most likely by the agent it started: that starts nothing.
    if ((await runsOfTriggers(db, [completionTrigger.id])).some(({ status }) => status === 'running')) return;

    // Trashing switches a trigger off, so this is one trashed before it did. Asked before the claim: a trash that
    // commits after this read has switched the trigger off, and the claim then matches nothing.
    const trashedReason = await findTaskTrashedReason(taskId);
    if (trashedReason) {
      await db.update(taskTriggers).set({
        isEnabled: false,
        lastFireError: trashedReason,
      }).where(and(eq(taskTriggers.id, completionTrigger.id), isNull(taskTriggers.lastFiredAt)));
      return;
    }

    // Atomic claim: lastFiredAt IS NULL guard prevents double-fire under
    // concurrent callers. Both might pass the SELECT above (both see
    // lastFiredAt=null) but only the first UPDATE will match — the second
    // sees the now-set lastFiredAt and updates 0 rows.
    const claimed = await db.update(taskTriggers).set({
      lastFiredAt: new Date(),
    }).where(
      and(
        eq(taskTriggers.id, completionTrigger.id),
        eq(taskTriggers.isEnabled, true),
        isNull(taskTriggers.lastFiredAt),
        hasRested(),
      ),
    ).returning();

    if (claimed.length === 0) {
      // Still unclaimed means it started only minutes ago: the task-triggers cron starts it when it has rested.
      await db.update(taskTriggers).set({ nextRunAt: new Date() }).where(and(
        eq(taskTriggers.id, completionTrigger.id),
        eq(taskTriggers.isEnabled, true),
        isNull(taskTriggers.lastFiredAt),
      ));
      return;
    }

    const [workflow] = await db
      .select()
      .from(workflows)
      .where(eq(workflows.id, completionTrigger.workflowId));

    if (!workflow) {
      await db.update(taskTriggers).set({
        isEnabled: false,
        lastFireError: 'Linked workflow not found',
      }).where(claimedTrigger(claimed[0]));
      return;
    }

    // [D-OW-36] Nothing runs under a missing person: an owner-left workflow retires the one-shot
    // trigger with the reason, before any gate or hold.
    const owner = automationRunOwner(workflow);
    if (!owner.runs) {
      await db.update(taskTriggers).set({
        isEnabled: false,
        lastFireError: owner.error,
      }).where(claimedTrigger(claimed[0]));
      return;
    }

    // The completion instant is this fire's occurrence time: it bounds a
    // transient credit refusal's retries to 24h, here and in the cron.
    const firedAt = new Date();
    const input: WorkflowExecutionInput = {
      workflowId: workflow.id,
      workflowName: workflow.name,
      driveId: workflow.driveId,
      createdBy: owner.ownerId,
      agentPageId: workflow.agentPageId,
      prompt: workflow.prompt,
      contextPageIds: (workflow.contextPageIds as string[] | null) ?? [],
      instructionPageId: workflow.instructionPageId,
      timezone: workflow.timezone,
      source: { table: 'taskTriggers', id: completionTrigger.id, triggerAt: firedAt },
      taskContext: { taskItemId: taskId, triggerType: 'completion' },
    };

    // The credit gate runs inside the executor's run claim, on the owner the
    // run bills. 'user-paced', not 'scheduled': a completion fire is paced by
    // the user (completing 500 tasks fires 500 runs), not by a schedule, so the
    // tier daily cap stays on as the per-user/day backstop. The task-triggers
    // cron retries a completion under the same mode. A settled refusal comes
    // back `skipped` (a cancelled run carrying the reason) and retires the
    // one-shot trigger below; a transient one comes back `retryable` and is
    // handed to the task-triggers cron.
    void executeWorkflow(input, { admit: creditAdmission(input, 'user-paced') }).then(async (result) => {
      try {
        if (result.retryable) {
          // A retryable unstarted run (transient refusal, or the gate threw)
          // ran nothing and nothing in-process will
          // fire this again: hand it to the task-triggers cron (isEnabled,
          // nextRunAt <= now, lastFiredAt IS NULL), which retries it with the
          // same completion task context under the same 24h bound.
          await db.update(taskTriggers).set({
            lastFiredAt: null,
            nextRunAt: firedAt,
            lastFireError: result.error ?? null,
          }).where(claimedTrigger(claimed[0]));
        } else {
          await db.update(taskTriggers).set({
            lastFireError: result.error || null,
            isEnabled: false,
          }).where(claimedTrigger(claimed[0]));
        }
      } catch (dbErr) {
        logger.error('Failed to update task_trigger after execution', {
          triggerId: completionTrigger.id,
          ...errorLogFields(dbErr),
        });
      }

      logger.info('Completion trigger executed', {
        triggerId: completionTrigger.id,
        workflowId: workflow.id,
        taskItemId: taskId,
        success: result.success,
        durationMs: result.durationMs,
      });
    }).catch(async (err) => {
      const errorMsg = errorLogFields(err).error;
      logger.error('Completion trigger execution failed', {
        triggerId: completionTrigger.id,
        workflowId: workflow.id,
        taskItemId: taskId,
        ...errorLogFields(err),
      });
      try {
        await db.update(taskTriggers).set({
          lastFireError: errorMsg,
          isEnabled: false,
        }).where(claimedTrigger(claimed[0]));
      } catch (dbErr) {
        logger.error('Failed to update task_trigger error status', {
          triggerId: completionTrigger.id,
          ...errorLogFields(dbErr),
        });
      }
    });
  } catch (err) {
    logger.error('Failed to fire completion trigger', { taskItemId: taskId, ...errorLogFields(err) });
  }
}

/**
 * Delete a task's triggers with their linked workflows rows. MUST be called BEFORE the task is hard-deleted, in the
 * same transaction: task_triggers.taskItemId has ON DELETE CASCADE, so deleting taskItems first wipes task_triggers
 * and the SELECT here returns empty, leaking orphan workflows rows. Deleting the workflows rows cascades to the
 * task_triggers rows. Throws on failure, so the caller's transaction rolls back.
 */
export async function deleteTaskTriggers(database: Pick<typeof db, 'select' | 'delete'>, taskId: string): Promise<void> {
  const triggerRows = await database
    .select({ workflowId: taskTriggers.workflowId })
    .from(taskTriggers)
    .where(eq(taskTriggers.taskItemId, taskId));

  if (triggerRows.length === 0) return;

  await database.delete(workflows).where(inArray(workflows.id, triggerRows.map(r => r.workflowId)));
}
