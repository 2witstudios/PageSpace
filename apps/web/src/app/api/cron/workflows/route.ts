import { NextResponse } from 'next/server';
import { db } from '@pagespace/db/db'
import { eq, and, isNull, lte, sql } from '@pagespace/db/operators'
import { workflows } from '@pagespace/db/schema/workflows';
import { workflowRuns } from '@pagespace/db/schema/workflow-runs';
import { validateSignedCronRequest } from '@/lib/auth/cron-auth';
import { executeWorkflow, type WorkflowExecutionInput, type WorkflowExecutionResult } from '@/lib/workflows/workflow-executor';
import { automationRunOwner } from '@pagespace/lib/permissions/automation-ownership';
import { workflowDriveIsLive } from '@pagespace/lib/services/trashed-drive-workflows';
import { creditAdmission } from '@/lib/workflows/workflow-credit-gate';
import { STUCK_RUN_ERROR } from '@/lib/workflows/core/stuck-run';
import { getNextRunDate } from '@/lib/workflows/cron-utils';
import { loggers } from '@pagespace/lib/logging/logger-config';
import { errorLogFields } from '@pagespace/lib/logging/error-cause';
import { audit } from '@pagespace/lib/audit/audit-log';

const STUCK_RUN_TIMEOUT_MS = 10 * 60 * 1000; // 10 minutes
const MAX_CONCURRENT_WORKFLOWS = 5;

export async function POST(req: Request) {
  const authError = validateSignedCronRequest(req);
  if (authError) return authError;

  try {
    const now = new Date();

    // 1. Reset stuck workflow_runs (running > 10 min). Operates on workflow_runs
    //    only — trigger / workflow tables no longer carry per-fire state, so the
    //    sweeper has one place to look across every workflow domain.
    const stuckCutoff = new Date(now.getTime() - STUCK_RUN_TIMEOUT_MS);
    await db
      .update(workflowRuns)
      .set({
        status: 'error',
        endedAt: now,
        error: STUCK_RUN_ERROR,
      })
      .where(and(
        eq(workflowRuns.status, 'running'),
        lte(workflowRuns.startedAt, stuckCutoff),
      ));

    // 2. Discover cron workflows that are due AND don't have an in-flight run.
    //    The NOT EXISTS subquery uses the running_claim partial unique index for
    //    a fast lookup — no scan of historical workflow_runs rows.
    const dueWorkflows = await db
      .select()
      .from(workflows)
      .where(and(
        eq(workflows.isEnabled, true),
        // [D-OW-36] An owner-left workflow is disabled when flagged; this keeps it out even if re-enabled by hand.
        isNull(workflows.ownerLeftAt),
        eq(workflows.triggerType, 'cron'),
        // Left alone while its drive is in the trash; restoring the drive moves nextRunAt past what it missed.
        workflowDriveIsLive(),
        lte(workflows.nextRunAt, now),
        sql`NOT EXISTS (
          SELECT 1 FROM ${workflowRuns}
          WHERE ${workflowRuns.workflowId} = ${workflows.id}
            AND ${workflowRuns.status} = 'running'
        )`,
      ));

    if (dueWorkflows.length === 0) {
      audit({ eventType: 'data.write', resourceType: 'cron_job', resourceId: 'workflows', details: { executed: 0, failed: 0 } });
      return NextResponse.json({ message: 'No workflows due', executed: 0 });
    }

    loggers.api.info(`Workflow cron: Found ${dueWorkflows.length} due workflows`);

    type WorkflowRow = typeof dueWorkflows[number];

    const toExecutionInput = (workflow: WorkflowRow, ownerId: string): WorkflowExecutionInput => ({
      workflowId: workflow.id,
      workflowName: workflow.name,
      driveId: workflow.driveId,
      createdBy: ownerId,
      agentPageId: workflow.agentPageId,
      prompt: workflow.prompt,
      steps: workflow.steps,
      contextPageIds: (workflow.contextPageIds as string[] | null) ?? [],
      instructionPageId: workflow.instructionPageId,
      timezone: workflow.timezone,
      source: { table: 'cron', id: null, triggerAt: workflow.nextRunAt },
    });

    // advanceNextRunAt throws on failure so the surrounding Promise.allSettled
    // turns the failure into a recorded error in the response, instead of
    // leaving a stale nextRunAt in the past — which would make the next
    // cron tick re-fire the same workflow.
    const advanceNextRunAt = async (workflow: WorkflowRow) => {
      if (!workflow.cronExpression) return;
      const nextRunAt = getNextRunDate(workflow.cronExpression, workflow.timezone);
      await db.update(workflows).set({ nextRunAt }).where(eq(workflows.id, workflow.id));
    };

    let executed = 0;
    let deferred = 0;
    let totalAttempted = 0;
    let skipped = 0;
    const errors: string[] = [];

    for (let i = 0; i < dueWorkflows.length; i += MAX_CONCURRENT_WORKFLOWS) {
      const batch = dueWorkflows.slice(i, i + MAX_CONCURRENT_WORKFLOWS);

      const batchResults = await Promise.allSettled(
        batch.map(async (workflow) => {
          // [D-OW-36] Nothing runs under a missing person: an account deleted since the row was read
          // leaves no creator. Skipped before any gate or hold; the schedule is not advanced.
          const owner = automationRunOwner(workflow);
          if (!owner.runs) {
            const result: WorkflowExecutionResult = { success: false, skipped: true, durationMs: 0, error: owner.error };
            return { workflow, result };
          }
          const input = toExecutionInput(workflow, owner.ownerId);

          // The atomic claim is the workflow_runs partial unique index inside
          // the executor. If a peer cron invocation already claimed this
          // workflow, claimConflict comes back true — we leave nextRunAt
          // alone so the running fire's natural completion governs the
          // next schedule advance.
          //
          // The credit gate runs inside that claim, on the owner the run bills,
          // before any model is built. A settled refusal comes back `skipped`
          // (the executor records it as a cancelled run with the reason) and
          // still advances the schedule, so an out-of-credits owner's workflow
          // is not re-fired and re-reported on every tick. A retryable one (a
          // transient refusal, or the gate itself threw) gave its claim back
          // and wrote no run: keep the past-due slot so the next tick fires it
          // again (bounded to 24h by the executor). 'scheduled': a server-
          // scheduled fire is not interactive fan-out, so the per-user daily
          // backstop is skipped.
          const result = await executeWorkflow(input, { admit: creditAdmission(input, 'scheduled') });
          if (!result.claimConflict && !result.retryable) {
            await advanceNextRunAt(workflow);
          }
          return { workflow, result };
        }),
      );

      for (let j = 0; j < batchResults.length; j++) {
        const settled = batchResults[j];
        if (settled.status === 'fulfilled') {
          const outcome = settled.value;
          if (outcome.result.claimConflict) continue;
          if (outcome.result.skipped) {
            loggers.api.info('Workflow cron: skipped', { workflowId: outcome.workflow.id, reason: outcome.result.error });
            skipped++;
            continue;
          }
          totalAttempted++;
          if (outcome.result.success) {
            executed++;
          } else if (outcome.result.retryable) {
            deferred++;
          } else {
            errors.push(`${outcome.workflow.name}: ${outcome.result.error}`);
          }
          if (outcome.result.finalizeError) {
            errors.push(`${outcome.workflow.name}: finalize failed: ${outcome.result.finalizeError}`);
          }
        } else {
          totalAttempted++;
          const workflow = batch[j];
          const errorMsg = errorLogFields(settled.reason).error;
          loggers.api.error(`Workflow cron: Failed for workflow ${workflow.id}`, errorLogFields(settled.reason));
          errors.push(`${workflow.name}: ${errorMsg}`);
          // Best-effort schedule advance after a fire-or-advance crash —
          // if this also fails we just log; the next sweep will catch any
          // workflow that ends up stuck.
          try {
            await advanceNextRunAt(workflow);
          } catch (advanceErr) {
            loggers.api.error(`Workflow cron: Failed to advance nextRunAt for ${workflow.id}`, errorLogFields(advanceErr));
          }
        }
      }
    }

    loggers.api.info(`Workflow cron: Complete. Executed ${executed}/${totalAttempted}, skipped ${skipped}`);

    audit({ eventType: 'data.write', resourceType: 'cron_job', resourceId: 'workflows', details: { executed, deferred, failed: errors.length, skipped } });

    return NextResponse.json({
      message: 'Workflow cron complete',
      executed,
      deferred,
      total: totalAttempted,
      skipped,
      errors: errors.length > 0 ? errors : undefined,
    });
  } catch (error) {
    loggers.api.error('Workflow cron error:', error as Error);
    return NextResponse.json({ error: 'Workflow cron job failed' }, { status: 500 });
  }
}
