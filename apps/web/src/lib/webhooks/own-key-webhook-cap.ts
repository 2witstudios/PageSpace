import { withBlockingAdvisoryLock } from '@pagespace/db/advisory-lock';
import { db, getAdvisoryLockPool } from '@pagespace/db/db';
import { and, eq, gte, or, sql } from '@pagespace/db/operators';
import { aiUsageLogs } from '@pagespace/db/schema/monitoring';
import { webhookTriggers } from '@pagespace/db/schema/webhook-triggers';
import { workflowRunSteps } from '@pagespace/db/schema/workflow-run-steps';
import { workflowRuns } from '@pagespace/db/schema/workflow-runs';
import { workflows } from '@pagespace/db/schema/workflows';
import { evaluateDailyCap } from '@pagespace/lib/billing/credit-core';
import { startOfUtcDay } from '@pagespace/lib/billing/credit-gate';
import { CREDIT_HOLD_ESTIMATE_CENTS, WEBHOOK_DAILY_EXPOSURE_CAP_CENTS } from '@pagespace/lib/billing/credit-pricing';
import { exactCentsFromDollars } from '@pagespace/lib/billing/money-model';
import { AI_PRICING } from '@pagespace/lib/monitoring/ai-monitoring';
import { countAiSteps, resolveSteps } from '@/lib/workflows/core/step-plan';
import { STUCK_RUN_ERROR } from '@/lib/workflows/core/stuck-run';

/**
 * The daily limit (WEBHOOK_DAILY_EXPOSURE_CAP_CENTS) for page webhook runs on the owner's own model key (ADR 0009).
 * The credit gate applies it to every other page webhook run, but a run on the owner's key takes no hold and never
 * reaches that gate. For page webhooks only: scheduled, manual, calendar and Zoom runs on the owner's key have no
 * daily limit, as none of them is started by a bearer secret handed to another system.
 */

/** How long a run waits for its turn to be counted. Each turn is a few queries and one insert. */
const TURN_WAIT_MS = 15_000;

/** The run's recorded AI calls: its creator's `workflow` usage rows for that workflow, written while it ran. */
const recordedCalls = (ownerId: string) => sql<number>`(
  select count(*)::int from ${aiUsageLogs}
  where ${aiUsageLogs.userId} = ${ownerId}
    and ${aiUsageLogs.source} = 'workflow'
    and ${aiUsageLogs.automationRef} = 'workflow:' || ${workflowRuns.workflowId}
    and ${aiUsageLogs.timestamp} >= ${workflowRuns.startedAt} at time zone 'UTC'
    and ${aiUsageLogs.timestamp} <= (coalesce(${workflowRuns.endedAt}, now()) + interval '2 seconds') at time zone 'UTC'
)`;

/** Cents the owner's key has spent since `dayStart`, and how many recorded calls have no usable cost. */
async function recordedToday(ownerId: string, dayStart: Date): Promise<{ cents: number; uncosted: number }> {
  const tokens = sql`coalesce(${aiUsageLogs.totalTokens}, 0)`;
  const rows = await db
    .select({
      model: aiUsageLogs.model,
      costUsd: sql<number>`coalesce(sum(${aiUsageLogs.cost}), 0)::float8`,
      // A zero from OpenRouter itself is a real price. Any other zero is an estimate that had no tokens or no price.
      zeroWithTokens: sql<number>`(count(*) filter (where coalesce(${aiUsageLogs.cost}, 0) = 0 and ${tokens} > 0
        and ${aiUsageLogs.metadata}->>'costSource' is distinct from 'openrouter'))::int`,
      // Inside a run, a row without tokens is a call that failed but may have been billed (recordFailedOwnKeyCall).
      zeroWithoutTokens: sql<number>`(count(*) filter (where coalesce(${aiUsageLogs.cost}, 0) = 0 and ${tokens} = 0
        and ${aiUsageLogs.metadata}->>'costSource' is distinct from 'openrouter'
        and ${aiUsageLogs.automationRef} is not null))::int`,
    })
    .from(aiUsageLogs)
    .where(and(eq(aiUsageLogs.userId, ownerId), eq(aiUsageLogs.keySource, 'user_key'), gte(aiUsageLogs.timestamp, dayStart)))
    .groupBy(aiUsageLogs.model);
  let cents = 0;
  let uncosted = 0;
  for (const row of rows) {
    cents += exactCentsFromDollars(Number(row.costUsd));
    uncosted += Number(row.zeroWithoutTokens) + (Object.hasOwn(AI_PRICING, row.model) ? 0 : Number(row.zeroWithTokens));
  }
  return { cents, uncosted };
}

/**
 * AI calls of the owner's page webhook runs that no usage row covers: runs still going, whenever they started, and runs
 * that ended today with a row missing. A run that failed recorded what it may have spent itself, so one without a row
 * was refused before the model and costs nothing. Only a run that was cut off (a restart) recorded nothing either way.
 */
async function unrecordedCalls(ownerId: string, dayStart: Date): Promise<number> {
  // Zoom runs share the source table; a run whose trigger is gone still counts.
  const zoom = sql`exists (select 1 from ${webhookTriggers} where ${webhookTriggers.id} = ${workflowRuns.sourceId} and ${webhookTriggers.pageWebhookId} is null)`;
  const ownRuns = and(eq(workflowRuns.sourceTable, 'webhookTriggers'), eq(workflows.createdBy, ownerId), sql`not ${zoom}`);
  const running = await db
    .select({ steps: workflows.steps, prompt: workflows.prompt, agentPageId: workflows.agentPageId, recorded: recordedCalls(ownerId) })
    .from(workflowRuns)
    .innerJoin(workflows, eq(workflows.id, workflowRuns.workflowId))
    .where(and(ownRuns, eq(workflowRuns.status, 'running')));
  // A chain records each step it starts; a workflow that is one prompt records none and is one call.
  const started = sql`(case when coalesce(jsonb_array_length(${workflows.steps}), 0) = 0 then 1 else (
    select count(*)::int from ${workflowRunSteps}
    where ${workflowRunSteps.runId} = ${workflowRuns.id} and ${workflowRunSteps.kind} = 'ai' and ${workflowRunSteps.status} <> 'skipped'
  ) end)`;
  const [ended] = await db
    .select({ calls: sql<number>`coalesce(sum(greatest(${started} - ${recordedCalls(ownerId)}, 0)), 0)::int` })
    .from(workflowRuns)
    .innerJoin(workflows, eq(workflows.id, workflowRuns.workflowId))
    .where(and(ownRuns, or(eq(workflowRuns.status, 'success'), eq(workflowRuns.error, STUCK_RUN_ERROR)), gte(workflowRuns.endedAt, dayStart)));
  return running.reduce((sum, run) => sum + Math.max(0, countAiSteps(resolveSteps(run)) - Number(run.recorded)), Number(ended?.calls ?? 0));
}

async function withinCap(ownerId: string, aiSteps: number): Promise<boolean> {
  const dayStart = startOfUtcDay(new Date());
  const [recorded, unrecorded] = [await recordedToday(ownerId, dayStart), await unrecordedCalls(ownerId, dayStart)];
  return evaluateDailyCap({
    dailyChargedCents: Math.floor(recorded.cents) + CREDIT_HOLD_ESTIMATE_CENTS * (recorded.uncosted + unrecorded),
    estCostCents: CREDIT_HOLD_ESTIMATE_CENTS * aiSteps,
    capCents: WEBHOOK_DAILY_EXPOSURE_CAP_CENTS,
  }).allowed;
}

/**
 * Start a run if the owner's day leaves room for it. `start` is given a callback to call once the run's row exists.
 * One owner's runs are counted in turn, and a turn lasts until that row is there, so the next run in a burst counts
 * this one. Rejects, starting nothing, when the day's cost cannot be read or no turn comes in time.
 */
export async function startWithinOwnKeyCap<T>(
  { ownerId, aiSteps }: { readonly ownerId: string; readonly aiSteps: number },
  start: (onClaimed: () => void) => Promise<T>,
): Promise<{ started: true; result: T } | { started: false }> {
  // 0 disables the limit, as in the credit gate.
  if (WEBHOOK_DAILY_EXPOSURE_CAP_CENTS <= 0) return { started: true, result: await start(() => {}) };

  const turn = await withBlockingAdvisoryLock(
    getAdvisoryLockPool(),
    `own-key-webhook-cap:${ownerId}`,
    async (signal): Promise<{ run: Promise<T> } | null> => {
      const allowed = await withinCap(ownerId, aiSteps);
      if (signal.aborted) throw new Error('The daily limit check lost its turn');
      if (!allowed) return null;
      let onClaimed = (): void => {};
      const claimed = new Promise<void>((resolve) => { onClaimed = resolve; });
      const run = start(onClaimed);
      // Not the run's end, unless it ended without a claim: the turn must not last as long as the model call.
      await Promise.race([claimed, run.then(() => {}, () => {})]);
      return { run };
    },
    { timeoutMs: TURN_WAIT_MS },
  );
  if (turn.outcome === 'connection_error') throw new Error('The daily limit could not be checked', { cause: turn.error });
  if (turn.outcome === 'lock_busy') throw new Error('The daily limit could not be checked in time');
  return turn.result ? { started: true, result: await turn.result.run } : { started: false };
}
