import type { WebhookTrigger } from '@pagespace/db/schema/webhook-triggers';
import { db } from '@pagespace/db/db';
import { inArray } from '@pagespace/db/operators';
import { workflows } from '@pagespace/db/schema/workflows';
import {
  checkDistributedRateLimit,
  DISTRIBUTED_RATE_LIMITS,
  type RateLimitConfig,
} from '@pagespace/lib/security/distributed-rate-limit';
import { loggers } from '@pagespace/lib/logging/logger-config';
import { errorLogFields } from '@pagespace/lib/logging/error-cause';
import { resolveSteps } from '@/lib/workflows/core/step-plan';
import { selectTriggerBudgets, type TriggerBudgetPlan } from '@/lib/workflows/core/trigger-budget';
import { claimTriggerFired, setTriggerError } from './page-webhook-trigger-queries';
import { executePageWebhookTrigger } from './page-webhook-trigger-executor';

const logger = loggers.api.child({ module: 'fire-page-webhook-triggers' });

/**
 * Check one rate-limit bucket for a trigger fire; on denial, log + record
 * `rate_limited` on the trigger and report `true` so the caller can bail.
 */
async function denyIfRateLimited(
  key: string,
  config: RateLimitConfig,
  triggerId: string,
  logMessage: string,
  extraLogFields?: Record<string, unknown>,
): Promise<boolean> {
  const result = await checkDistributedRateLimit(key, config);
  if (result.allowed) return false;
  logger.warn(logMessage, { triggerId, ...extraLogFields });
  await setTriggerError(triggerId, 'rate_limited');
  return true;
}

/**
 * Fan out a verified page-webhook delivery to every enabled workflow trigger
 * bound to it — the page-anchored mirror of fireZoomWebhookTriggers.
 *
 * The trigger rows are pre-resolved by the caller: the intake route looks them
 * up once (it needs the count to decide the no-action 202) and shares the list
 * here, exactly as the Zoom route pre-resolves the connection. This runs inside
 * `after()`, so the sender already has its HTTP response — the AI latency here
 * never blocks the delivery.
 *
 * Never throws: per-trigger failures are isolated (Promise.allSettled) and
 * recorded via setTriggerError; a success stamps lastFiredAt via
 * claimTriggerFired — identical bookkeeping to Zoom's.
 */
export async function firePageWebhookTriggers(
  triggers: WebhookTrigger[],
  envelope: unknown,
): Promise<void> {
  if (triggers.length === 0) return;

  // Batch-resolve each trigger's workflow step mix so the budget branch below
  // draws from the right bucket: AI chains from the tight AI budget, all-tool
  // chains from the cheaper deterministic budget. A missing workflow row
  // falls back to the AI plan (tightest bucket) and fails naturally in the
  // executor.
  //
  // This query runs BEFORE the per-trigger Promise.allSettled, so it is not
  // covered by that isolation — a transient DB failure here must not reject
  // the whole function (this runs inside after(), and the whole point of
  // this function, per its own doc comment, is that it never throws). On
  // failure, every trigger falls back to the AI plan via the ?? below —
  // the same safe default an unmatched workflow row already gets.
  const workflowIds = [...new Set(triggers.map((t) => t.workflowId))];
  let workflowRows: Array<{
    id: string;
    steps: (typeof workflows.$inferSelect)['steps'];
    prompt: string;
    agentPageId: string | null;
  }> = [];
  try {
    workflowRows = await db
      .select({
        id: workflows.id,
        steps: workflows.steps,
        prompt: workflows.prompt,
        agentPageId: workflows.agentPageId,
      })
      .from(workflows)
      .where(inArray(workflows.id, workflowIds));
  } catch (e) {
    logger.error('Page webhook fan-out: batch workflow lookup failed, falling back to AI plan for every trigger', {
      ...errorLogFields(e),
    });
  }
  const budgetByWorkflowId = new Map<string, TriggerBudgetPlan>(
    workflowRows.map((row) => [row.id, selectTriggerBudgets(resolveSteps(row))])
  );
  const AI_PLAN: TriggerBudgetPlan = {
    aiBudget: true,
    creditHold: true,
    deterministicBudget: false,
    channelPostCount: 0,
  };

  await Promise.allSettled(
    triggers.map(async (trigger) => {
      try {
        const budgets = budgetByWorkflowId.get(trigger.workflowId) ?? AI_PLAN;

        // Per-WEBHOOK budget, drawn once per attempted run BEFORE the
        // per-trigger bucket. The per-trigger limit alone does not bound
        // aggregate spend — one webhook can bind up to 100 triggers, each with
        // its own 5/min bucket — so every run attempt (allowed or not further
        // down) consumes from the shared budget keyed by the webhook id. A
        // leaked webhook secret is thereby a bounded incident: at most the
        // budget's ceiling of runs per window across ALL bound triggers.
        // AI chains draw the tight AI budget; all-tool chains draw the
        // cheaper deterministic budget (no model is invoked).
        if (trigger.pageWebhookId) {
          const blocked = budgets.aiBudget
            ? await denyIfRateLimited(
                `page-webhook-ai-budget:${trigger.pageWebhookId}`,
                DISTRIBUTED_RATE_LIMITS.PAGE_WEBHOOK_AI_BUDGET,
                trigger.id,
                'Page webhook trigger: webhook AI budget exhausted',
                { pageWebhookId: trigger.pageWebhookId },
              )
            : await denyIfRateLimited(
                `page-webhook-deterministic-budget:${trigger.pageWebhookId}`,
                DISTRIBUTED_RATE_LIMITS.PAGE_WEBHOOK_DETERMINISTIC_BUDGET,
                trigger.id,
                'Page webhook trigger: webhook deterministic budget exhausted',
                { pageWebhookId: trigger.pageWebhookId },
              );
          if (blocked) return;

          // Chains that post channel messages also draw from the SAME shared
          // 30/min per-webhook channel bucket the dispatch-map handler uses —
          // one combined channel-post cap per webhook, however the post
          // happens. checkDistributedRateLimit has no weighted/batch form (it
          // always increments by exactly 1), and a chain can contain up to
          // MAX_WORKFLOW_STEPS send_channel_message steps that will each post
          // independently once the run executes — charging once per RUN
          // instead of once per POST would let a single trigger emit up to
          // 20x the bucket's actual admission for that fire. Charge one token
          // per matching step, up front, before any of them run.
          for (let i = 0; i < budgets.channelPostCount; i++) {
            const channelBlocked = await denyIfRateLimited(
              `page-webhook:${trigger.pageWebhookId}`,
              DISTRIBUTED_RATE_LIMITS.PAGE_WEBHOOK,
              trigger.id,
              'Page webhook trigger: channel-post limit exhausted',
              { pageWebhookId: trigger.pageWebhookId, channelPostIndex: i, channelPostCount: budgets.channelPostCount },
            );
            if (channelBlocked) return;
          }
        }

        // Per-trigger rate limit, TIGHTER than the channel-post path (an AI run
        // costs ~1000x a message insert). On top of executeWorkflow's
        // single-running claim, this bounds the run RATE for a runaway sender.
        const rateLimited = await denyIfRateLimited(
          `page-webhook-trigger:${trigger.id}`,
          DISTRIBUTED_RATE_LIMITS.PAGE_WEBHOOK_TRIGGER,
          trigger.id,
          'Page webhook trigger: rate limited',
        );
        if (rateLimited) return;

        const result = await executePageWebhookTrigger(trigger, envelope);
        if (result.success) {
          await claimTriggerFired(trigger.id);
        } else {
          await setTriggerError(trigger.id, result.error ?? 'Workflow execution failed');
        }
      } catch (e) {
        await setTriggerError(trigger.id, errorLogFields(e).error);
      }
    }),
  );
}
