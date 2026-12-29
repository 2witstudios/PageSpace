import { NextResponse } from 'next/server';
import { db } from '@pagespace/db/db'
import { eq, and, lte, inArray, isNull, asc } from '@pagespace/db/operators'
import { drives, pages } from '@pagespace/db/schema/core';
import { workflows } from '@pagespace/db/schema/workflows';
import { taskTriggers } from '@pagespace/db/schema/task-triggers';
import { taskItems } from '@pagespace/db/schema/tasks';
import { validateSignedCronRequest } from '@/lib/auth/cron-auth';
import { executeWorkflow, type WorkflowExecutionInput, type WorkflowExecutionResult } from '@/lib/workflows/workflow-executor';
import { claimedTrigger } from '@/lib/workflows/task-trigger-helpers';
import { isTooLateToRun } from '@/lib/workflows/core/due-trigger';
import { recoverInterruptedTriggers } from '@/lib/workflows/interrupted-task-triggers';
import { hasRested } from '@/lib/workflows/task-trigger-runs';
import { creditAdmission } from '@/lib/workflows/workflow-credit-gate';
import { loggers } from '@pagespace/lib/logging/logger-config';
import { errorLogFields } from '@pagespace/lib/logging/error-cause';
import { audit } from '@pagespace/lib/audit/audit-log';
import { automationRunOwner, COMPLETION_RETRY_EXPIRED_REASON, DUE_DATE_CLEARED_REASON, DUE_DATE_PASSED_TRIGGER_REASON, TASK_COMPLETED_EARLY_REASON, TASK_REOPENED_REASON } from '@pagespace/lib/permissions/automation-ownership';
import { taskTrashedReason } from '@pagespace/lib/services/trashed-task-triggers';

const MAX_CONCURRENT_TRIGGERS = 5;
const MAX_DUE_TRIGGERS = 50;

const logger = loggers.api.child({ module: 'cron-task-triggers' });

/**
 * POST /api/cron/task-triggers — fire due task triggers (one-shot, due_date).
 *
 * Picks task_triggers rows where isEnabled = true, nextRunAt <= NOW(),
 * lastFiredAt IS NULL. Atomically claims by setting lastFiredAt = NOW()
 * with a returning() clause so concurrent invocations cannot double-fire,
 * then loads the linked workflow and pre-checks the underlying task before
 * executing. One that is more than 24 hours late is closed with a reason and
 * starts no agent. Claims a restart left behind are settled first. Ticks may
 * overlap: one waiting for a slow agent holds nothing back, since the next tick
 * claims what is left. A trigger starts at most once every 5 minutes.
 */
export async function POST(req: Request) {
  const authError = validateSignedCronRequest(req);
  if (authError) return authError;

  try {
    const now = new Date();
    await recoverInterruptedTriggers(now);

    const dueTriggers = await db
      .select()
      .from(taskTriggers)
      .where(
        and(
          eq(taskTriggers.isEnabled, true),
          lte(taskTriggers.nextRunAt, now),
          isNull(taskTriggers.lastFiredAt),
          hasRested(),
        ),
      )
      .orderBy(asc(taskTriggers.nextRunAt))
      .limit(MAX_DUE_TRIGGERS);

    if (dueTriggers.length === 0) {
      audit({ eventType: 'data.write', resourceType: 'cron_job', resourceId: 'task_triggers', details: { executed: 0, failed: 0 } });
      return NextResponse.json({ message: 'No task triggers due', executed: 0 });
    }

    logger.info(`Task trigger cron: Found ${dueTriggers.length} due triggers`);

    let executed = 0;
    let deferred = 0;
    let totalClaimed = 0;
    let skipped = 0;
    const errors: string[] = [];

    for (let i = 0; i < dueTriggers.length; i += MAX_CONCURRENT_TRIGGERS) {
      const batch = dueTriggers.slice(i, i + MAX_CONCURRENT_TRIGGERS);
      const batchIds = batch.map(t => t.id);

      // Read per batch: earlier batches wait for their agents, so the tick's own start can be long ago.
      const claimedAt = new Date();

      // Atomically claim: lastFiredAt IS NULL guard prevents double-fire
      const claimed = await db
        .update(taskTriggers)
        .set({ lastFiredAt: claimedAt })
        .where(
          and(
            inArray(taskTriggers.id, batchIds),
            eq(taskTriggers.isEnabled, true),
            isNull(taskTriggers.lastFiredAt),
            lte(taskTriggers.nextRunAt, claimedAt),
            hasRested(),
          ),
        )
        .returning();

      if (claimed.length === 0) continue;
      totalClaimed += claimed.length;

      // Load linked workflows
      const workflowIds = [...new Set(claimed.map(t => t.workflowId))];
      const linkedWorkflows = await db
        .select()
        .from(workflows)
        .where(inArray(workflows.id, workflowIds));
      const workflowMap = new Map(linkedWorkflows.map(w => [w.id, w]));

      // Load linked tasks, for the skip checks before execution. Read after the claim, so a trash that committed
      // before it is seen here.
      const taskIds = [...new Set(claimed.map(t => t.taskItemId))];
      const tasks = await db
        .select({ id: taskItems.id, completedAt: taskItems.completedAt, dueDate: taskItems.dueDate, pageTrashed: pages.isTrashed, driveTrashed: drives.isTrashed })
        .from(taskItems)
        .innerJoin(pages, eq(pages.id, taskItems.pageId))
        .innerJoin(drives, eq(drives.id, pages.driveId))
        .where(inArray(taskItems.id, taskIds));
      const taskMap = new Map(tasks.map(t => [t.id, t]));

      const batchResults = await Promise.allSettled(
        claimed.map(async (trigger) => {
          const workflow = workflowMap.get(trigger.workflowId);
          if (!workflow) {
            await db.update(taskTriggers).set({
              isEnabled: false,
              lastFireError: 'Linked workflow not found',
            }).where(claimedTrigger(trigger));
            const skippedResult: WorkflowExecutionResult = { success: false, durationMs: 0, error: 'Linked workflow not found' };
            return { trigger, result: skippedResult };
          }

          // A completion trigger reaches the cron only as a retry after a
          // transient credit refusal; if the task was reopened meanwhile, the
          // "on completion" workflow no longer applies.
          if (trigger.triggerType === 'completion') {
            const task = taskMap.get(trigger.taskItemId);
            const skipReason = !task ? 'Task not found' : taskTrashedReason(task) ?? (!task.completedAt
              ? TASK_REOPENED_REASON
              : trigger.nextRunAt && isTooLateToRun(trigger.nextRunAt, claimedAt) ? COMPLETION_RETRY_EXPIRED_REASON : null);
            if (skipReason) {
              await db.update(taskTriggers).set({
                isEnabled: false,
                lastFireError: skipReason,
              }).where(claimedTrigger(trigger));
              const skippedResult: WorkflowExecutionResult = { success: false, durationMs: 0, error: skipReason };
              return { trigger, result: skippedResult };
            }
          }

          // Pre-execution skip for due_date triggers whose task became ineligible
          if (trigger.triggerType === 'due_date') {
            const task = taskMap.get(trigger.taskItemId);
            const skipReason = !task
              ? 'Task not found'
              : taskTrashedReason(task) ?? (task.completedAt
                ? TASK_COMPLETED_EARLY_REASON
                : !task.dueDate
                  ? DUE_DATE_CLEARED_REASON
                  : isTooLateToRun(task.dueDate, claimedAt) ? DUE_DATE_PASSED_TRIGGER_REASON : null);

            if (skipReason) {
              await db.update(taskTriggers).set({
                isEnabled: false,
                lastFireError: skipReason,
              }).where(claimedTrigger(trigger));
              const skippedResult: WorkflowExecutionResult = { success: false, durationMs: 0, error: skipReason };
              return { trigger, result: skippedResult };
            }

            // Postponed after this tick read the trigger as due, before the new date reached it: it waits for that date.
            if (task?.dueDate && task.dueDate > claimedAt) {
              await db.update(taskTriggers).set({
                nextRunAt: task.dueDate,
                lastFiredAt: null,
              }).where(claimedTrigger(trigger));
              const postponed: WorkflowExecutionResult = { success: false, skipped: true, durationMs: 0, error: 'Task due date postponed' };
              return { trigger, result: postponed };
            }
          }

          // [D-OW-36] Nothing runs under a missing person: an owner-left workflow retires the one-shot
          // trigger with the reason, before any gate or hold.
          const owner = automationRunOwner(workflow);
          if (!owner.runs) {
            await db.update(taskTriggers).set({
              isEnabled: false,
              lastFireError: owner.error,
            }).where(claimedTrigger(trigger));
            const skippedResult: WorkflowExecutionResult = { success: false, skipped: true, durationMs: 0, error: owner.error };
            return { trigger, result: skippedResult };
          }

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
            source: { table: 'taskTriggers', id: trigger.id, triggerAt: trigger.nextRunAt },
            taskContext: { taskItemId: trigger.taskItemId, triggerType: trigger.triggerType },
          };

          // The credit gate runs inside the executor's run claim, on the owner
          // the run bills, before any model is built. A settled refusal comes
          // back `skipped` (recorded as a cancelled run with the reason); the
          // one-shot trigger is retired with that reason just below, like any
          // other fire. A retryable one gave its claim back and is re-armed.
          // A due-date fire is bounded by its schedule, so it skips the daily
          // cap ('scheduled'); a completion retry keeps it, the same mode as its
          // first fire ('user-paced').
          const result = await executeWorkflow(input, {
            admit: creditAdmission(input, trigger.triggerType === 'due_date' ? 'scheduled' : 'user-paced'),
          });

          // The trigger was edited while its workflow is still on an earlier run: nothing started, so try next tick.
          if (result.claimConflict) result.retryable = true;

          if (result.retryable) {
            // Nothing started (a transient refusal, a gate that threw, or the
            // conflict above): release this tick's claim so the next tick fires
            // the trigger again, for 24h, and show why it is waiting.
            await db.update(taskTriggers).set({
              lastFiredAt: null,
              lastFireError: result.error ?? null,
            }).where(claimedTrigger(trigger));
            return { trigger, result };
          }

          await db.update(taskTriggers).set({
            isEnabled: false,
            lastFireError: result.error || null,
          }).where(claimedTrigger(trigger));

          return { trigger, result };
        }),
      );

      for (let j = 0; j < batchResults.length; j++) {
        const settled = batchResults[j];
        if (settled.status === 'fulfilled') {
          const outcome = settled.value;
          if (outcome.result.skipped) {
            logger.info('Task trigger: skipped', { triggerId: outcome.trigger.id, reason: outcome.result.error });
            skipped++;
            continue;
          }
          if (outcome.result.success) {
            executed++;
          } else if (outcome.result.retryable) {
            deferred++;
          } else {
            errors.push(`task-trigger-${outcome.trigger.id}: ${outcome.result.error}`);
          }
          if (outcome.result.finalizeError) {
            errors.push(`task-trigger-${outcome.trigger.id}: finalize failed: ${outcome.result.finalizeError}`);
          }
        } else {
          const trigger = claimed[j];
          const errorMsg = errorLogFields(settled.reason).error;
          logger.error('Task trigger execution rejected', { triggerId: trigger.id, ...errorLogFields(settled.reason) });
          errors.push(`task-trigger-${trigger.id}: ${errorMsg}`);

          await db.update(taskTriggers).set({
            isEnabled: false,
            lastFireError: errorMsg,
          }).where(claimedTrigger(trigger));
        }
      }
    }

    logger.info(`Task trigger cron: Complete. Executed ${executed}/${totalClaimed}, skipped ${skipped}`);

    audit({ eventType: 'data.write', resourceType: 'cron_job', resourceId: 'task_triggers', details: { executed, deferred, failed: errors.length, skipped } });

    return NextResponse.json({
      message: 'Task trigger cron complete',
      executed,
      deferred,
      total: totalClaimed,
      skipped,
      errors: errors.length > 0 ? errors : undefined,
    });
  } catch (error) {
    logger.error('Task trigger cron error:', error as Error);
    return NextResponse.json({ error: 'Task trigger cron job failed' }, { status: 500 });
  }
}
