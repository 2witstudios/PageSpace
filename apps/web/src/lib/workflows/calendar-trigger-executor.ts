import { toPersonalSubscriptionTier } from '@pagespace/lib/billing/subscription-tiers';
import { db } from '@pagespace/db/db'
import { eq } from '@pagespace/db/operators'
import { users } from '@pagespace/db/schema/auth'
import { pages } from '@pagespace/db/schema/core'
import { eventAttendees } from '@pagespace/db/schema/calendar'
import { workflows } from '@pagespace/db/schema/workflows';
import { workflowRuns } from '@pagespace/db/schema/workflow-runs';
import { AGENT_LEFT_DRIVE_ERROR, AUTOMATION_OWNER_LEFT_ERROR, automationRunOwner } from '@pagespace/lib/permissions/automation-ownership';
import { findDriveTrashedReason } from '@pagespace/lib/services/trashed-drive-workflows';
import { decryptUserRows } from '@pagespace/lib/auth/user-repository';
import type { CalendarEvent } from '@pagespace/db/schema/calendar'
import { calendarTriggers, type CalendarTrigger } from '@pagespace/db/schema/calendar-triggers';
import { executeWorkflow, type WorkflowExecutionResult, type WorkflowExecutionInput } from './workflow-executor';
import { isUserDriveMember } from '@pagespace/lib/permissions/permissions';
import { canConsumeAI } from '@pagespace/lib/billing/credit-gate';
import { runsOnOwnKey } from '@/lib/ai/core/model-key-source';
import { automationSpend } from '@pagespace/lib/billing/spend-target';
import { creditDeniedError } from '@/lib/workflows/workflow-credit-gate';
import { releaseHold } from '@pagespace/lib/billing/credit-consume';
import { loggers } from '@pagespace/lib/logging/logger-config';
import { errorLogFields } from '@pagespace/lib/logging/error-cause';
import { automationActor, inDrives } from '@pagespace/lib/permissions/access-actor';
import { classifyGateRefusal, type DeniedGateReason } from '@pagespace/lib/billing/classify-gate-refusal';
import { shouldRetryRefusal } from './core/refusal-retry';

const logger = loggers.api.child({ module: 'calendar-trigger-executor' });

/**
 * Execute a calendar-triggered LLM agent invocation.
 *
 * Loads the linked workflows row by trigger.workflowId, composes a
 * WorkflowExecutionInput with the calendar event prompt as override,
 * and delegates to the workflow executor. Per-fire state (status,
 * timings, error, durationMs, conversationId) is written by the
 * executor to workflow_runs — calendar_triggers no longer carries any
 * per-fire columns.
 */
export async function executeCalendarTrigger(
  trigger: CalendarTrigger,
  event: CalendarEvent
): Promise<WorkflowExecutionResult> {
  const startTime = Date.now();

  try {
    // 1. Load the linked workflows row (the trigger holds only "when"; payload lives on workflows) and the person
    //    it is scheduled as, in one read: an edit since the poller's read may have changed both.
    const [linked] = await db
      .select({ workflow: workflows, scheduledById: calendarTriggers.scheduledById })
      .from(workflows)
      .innerJoin(calendarTriggers, eq(calendarTriggers.workflowId, workflows.id))
      .where(eq(calendarTriggers.id, trigger.id));

    if (!linked) {
      const error = `Linked workflow ${trigger.workflowId} not found`;
      return { success: false, durationMs: Date.now() - startTime, error };
    }

    const { workflow, scheduledById } = linked;

    // 2. [D-OW-36] Nothing runs under a missing person: a workflow whose creator left the org (flagged
    //    owner-left), or a trigger whose scheduler's account is gone, is skipped before the access check,
    //    the credit gate or any hold. A cancelled run records why and consumes this occurrence, so the
    //    poller does not re-discover it every tick.
    const owner = automationRunOwner(workflow);
    if (!owner.runs || scheduledById === null) {
      const error = owner.runs ? AUTOMATION_OWNER_LEFT_ERROR : owner.error;
      await db.insert(workflowRuns).values({
        workflowId: trigger.workflowId,
        sourceTable: 'calendarTriggers',
        sourceId: trigger.id,
        triggerAt: trigger.triggerAt,
        status: 'cancelled',
        endedAt: new Date(),
        error,
      }).onConflictDoNothing();
      logger.info('Calendar trigger: skipped (owner left)', { triggerId: trigger.id, workflowId: workflow.id });
      return { success: false, skipped: true, durationMs: Date.now() - startTime, error };
    }

    // Read as due just before its drive went to the trash. Settled like one that came due in there.
    const trashedReason = await findDriveTrashedReason(workflow.driveId);
    if (trashedReason) {
      await recordUnstartedRun(trigger, 'cancelled', trashedReason);
      logger.info('Calendar trigger: skipped (drive in the trash)', { triggerId: trigger.id, workflowId: workflow.id });
      return { success: false, skipped: true, durationMs: Date.now() - startTime, error: trashedReason };
    }

    // A move switched it off when its agent left the drive. Each day that comes is settled once, like an owner-left one.
    if (!workflow.isEnabled) {
      await recordUnstartedRun(trigger, 'cancelled', AGENT_LEFT_DRIVE_ERROR);
      logger.info('Calendar trigger: skipped (switched off)', { triggerId: trigger.id, workflowId: workflow.id });
      return { success: false, skipped: true, durationMs: Date.now() - startTime, error: AGENT_LEFT_DRIVE_ERROR };
    }

    // Verify the scheduling user still has drive access (may have been removed since scheduling)
    // An automation runs as its scheduler (D-OW-34): membership applies, sign-in policy does not.
    const hasDriveAccess = await isUserDriveMember(automationActor(scheduledById, 'calendar-trigger', inDrives(trigger.driveId)), trigger.driveId);
    if (!hasDriveAccess) {
      const error = 'Scheduling user no longer has access to the drive';
      return { success: false, durationMs: Date.now() - startTime, error };
    }

    // 3. Cheap preflight: verify agent page still exists. Calendar triggers
    //    are AI-only — a step-based workflow without an agent cannot run here.
    if (!workflow.agentPageId) {
      const error = 'Workflow has no agent page (step-based workflows are not supported by calendar triggers)';
      return { success: false, durationMs: Date.now() - startTime, error };
    }
    const [agentPage] = await db
      .select({ id: pages.id, isTrashed: pages.isTrashed })
      .from(pages)
      .where(eq(pages.id, workflow.agentPageId));

    if (!agentPage || agentPage.isTrashed) {
      const error = `Trigger agent page ${workflow.agentPageId} not found or trashed`;
      return { success: false, durationMs: Date.now() - startTime, error };
    }

    // 4. Credit gate — blocks out-of-credits users before the model is invoked.
    //    Looks up the scheduling user's tier for accurate allowance comparison.
    //    skipDailyCap: server-scheduled triggers are not interactive fan-out, so the
    //    per-user/day runaway backstop does not apply here.
    const [schedulingUser] = await db
      .select({ subscriptionTier: users.subscriptionTier })
      .from(users)
      .where(eq(users.id, scheduledById));
    //    SPEND-6: a trigger has no person present; it spends the workflow's drive wallet
    //    or is skipped, never the scheduling user's credits or allowance.
    //
    //    The discovery cron re-fires an occurrence only while it has NO
    //    workflow_runs row, so how a refusal is left decides whether the
    //    meeting run is retried or settled: a transient refusal (or a gate
    //    that threw) inside the 24h window writes no row and comes back
    //    `retryable`; anything else is recorded once as a cancelled/error run,
    //    so a terminal refusal (out of credits, an unclaimed agent's
    //    requires_funding, an empty drive wallet) is not re-fired every tick.
    const source = { table: 'calendarTriggers', triggerAt: trigger.triggerAt } as const;
    const spend = automationSpend(workflow.driveId);
    let gate: Awaited<ReturnType<typeof canConsumeAI>>;
    let onOwnKey = false;
    try {
      // BYOK (ADR 0009): a run on the owner's own OpenRouter key needs no PageSpace credits: no hold.
      onOwnKey = await runsOnOwnKey({ userId: scheduledById, driveId: workflow.driveId, agentPageIds: [workflow.agentPageId] });
      gate = onOwnKey
        ? { allowed: true, reason: 'ok' }
        : await canConsumeAI(
        scheduledById,
        toPersonalSubscriptionTier(schedulingUser?.subscriptionTier),
        { spend, skipDailyCap: true },
      );
    } catch (gateErr) {
      const error = errorLogFields(gateErr).error;
      if (shouldRetryRefusal({ kind: 'transient', source, now: new Date() })) {
        logger.warn('Calendar trigger: deferred (credit gate failed)', { triggerId: trigger.id, ...errorLogFields(gateErr) });
        return { success: false, retryable: true, durationMs: Date.now() - startTime, error };
      }
      await recordUnstartedRun(trigger, 'error', error);
      return { success: false, durationMs: Date.now() - startTime, error };
    }
    if (!gate.allowed) {
      const reason = gate.reason as DeniedGateReason;
      const refusal = { reason, kind: classifyGateRefusal(reason) };
      const error = creditDeniedError(gate.reason, gate.refusal);
      if (shouldRetryRefusal({ kind: refusal.kind, source, now: new Date() })) {
        logger.info('Calendar trigger: deferred (transient credit refusal)', { triggerId: trigger.id, reason: gate.reason });
        return { success: false, retryable: true, refusal, durationMs: Date.now() - startTime, error };
      }
      logger.info('Calendar trigger: skipped (credit gate denied)', {
        triggerId: trigger.id,
        reason: gate.reason,
        refusal: gate.refusal?.reason,
      });
      await recordUnstartedRun(trigger, 'cancelled', error);
      return { success: false, skipped: true, refusal, durationMs: Date.now() - startTime, error };
    }
    const holdId = gate.holdId;

    // 5. Build the prompt from the workflow's stored prompt + event context.
    //    The instruction page is loaded by executeWorkflow (input.instructionPageId),
    //    so we don't double-inject it here.
    const promptOverride = await buildTriggerPrompt(workflow.prompt, event);

    // 6. Compose execution input — the executor writes workflow_runs and
    //    handles per-fire bookkeeping; we just pass the source coordinates.
    const input: WorkflowExecutionInput = {
      workflowId: workflow.id,
      workflowName: `calendar-trigger-${trigger.id}`,
      driveId: workflow.driveId,
      createdBy: scheduledById,
      agentPageId: workflow.agentPageId,
      prompt: workflow.prompt,
      contextPageIds: (workflow.contextPageIds as string[] | null) ?? [],
      instructionPageId: workflow.instructionPageId,
      timezone: event.timezone,
      source: { table: 'calendarTriggers', id: trigger.id, triggerAt: trigger.triggerAt },
      eventContext: { promptOverride, calendarEventId: event.id },
    };

    // executeWorkflow calls AIMonitoring.trackUsage → consumeCredits internally,
    // which debits the balance directly (no holdId). Release the reservation here
    // so the user's spendable balance is accurate immediately after execution:
    // awaited, or the trigger would report done while the hold still counts
    // (and never throws: a failed release is the hold's TTL to clean up).
    let result: WorkflowExecutionResult;
    try {
      result = await executeWorkflow(input, { creditSpend: { spend, walletId: gate.walletId, ...(onOwnKey ? { onOwnKey: true as const } : {}) } });
    } finally {
      if (holdId) await releaseHold(holdId).catch(() => {});
    }

    logger.info('Calendar trigger executed', {
      triggerId: trigger.id,
      workflowId: workflow.id,
      agentPageId: workflow.agentPageId,
      success: result.success,
      durationMs: result.durationMs,
    });

    return result;

  } catch (error) {
    const durationMs = Date.now() - startTime;
    const errorMessage = errorLogFields(error).error;

    logger.error('Calendar trigger execution failed', {
      triggerId: trigger.id,
      ...errorLogFields(error),
      durationMs,
    });

    return { success: false, durationMs, error: errorMessage };
  }
}

/**
 * Settle an occurrence that never reached the executor's claim: one terminal
 * workflow_runs row, so the discovery cron stops re-firing it. ON CONFLICT DO
 * NOTHING, as for the owner-left skip above.
 */
async function recordUnstartedRun(trigger: CalendarTrigger, status: 'cancelled' | 'error', error: string): Promise<void> {
  await db.insert(workflowRuns).values({
    workflowId: trigger.workflowId,
    sourceTable: 'calendarTriggers',
    sourceId: trigger.id,
    triggerAt: trigger.triggerAt,
    status,
    endedAt: new Date(),
    error,
  }).onConflictDoNothing();
}

async function buildTriggerPrompt(workflowPrompt: string, event: CalendarEvent): Promise<string> {
  const parts: string[] = [];

  // Event context
  parts.push('<scheduled-event>');
  parts.push(`Title: ${event.title}`);
  parts.push(`Scheduled for: ${event.startAt.toISOString()}`);
  if (event.description) parts.push(`Description: ${event.description}`);
  if (event.location) parts.push(`Location: ${event.location}`);

  // Attendees
  // Decrypt PII at the edge so the attendee list in the prompt is plaintext.
  const attendees = await decryptUserRows(await db
    .select({ name: users.name, email: users.email })
    .from(eventAttendees)
    .innerJoin(users, eq(eventAttendees.userId, users.id))
    .where(eq(eventAttendees.eventId, event.id)));

  if (attendees.length > 0) {
    parts.push(`Attendees: ${attendees.map(a => a.name || a.email).join(', ')}`);
  }
  parts.push('</scheduled-event>');

  // The workflow's stored prompt becomes the instruction line at the end
  parts.push(`\n${workflowPrompt}`);

  return parts.join('\n');
}
