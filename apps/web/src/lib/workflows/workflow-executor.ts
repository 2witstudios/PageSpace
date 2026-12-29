import { convertToModelMessages, generateText, stepCountIs, type LanguageModelUsage, type ToolSet } from 'ai';
import { byokRefusalMessage } from '@/lib/ai/core/plane-inference-fetch';
import { recordFailedOwnKeyCall } from '@/lib/ai/core/own-key-failed-call';
import { finishTool, FINISH_TOOL_NAME } from '@/lib/ai/tools/finish-tool';
import { finishWithReply, forceReplyStep } from '@/lib/ai/core/final-reply';
import { mergeToolSets } from '@/lib/ai/core/tool-utils';
import { createId } from '@paralleldrive/cuid2';
import { markManagedConversation } from '@/lib/ai/core/model-key-source';
import { createAIProvider, isProviderError, type ProviderRequest } from '@/lib/ai/core/provider-factory';
import { toolModelContext } from '@/lib/ai/core/tool-model-context';
import { MODEL_ENTITLEMENT_MESSAGES, modelEntitlement } from '@/lib/ai/core/model-entitlement';
import { pageSpaceTools } from '@/lib/ai/core/ai-tools';
import { addCallableToolsForTurn } from '@/lib/ai/core/callable-tool-surface';
import { automationRunUnreserved, automationSpend } from '@pagespace/lib/billing/spend-target';
import { automationRefFor } from '@pagespace/lib/billing/automation-attribution';
import { isBillingEnabled } from '@pagespace/lib/deployment-mode';
import { getAccountAuthority } from '@/lib/agent-accounts/account-authority-client';
import { filterToolsForEphemeralWorkspace, filterToolsForImageGen, filterToolsForSandboxEnablement, filterToolsForSandboxTier, filterToolsForLoginAccounts, SANDBOX_COMPUTE_TOOL_NAMES } from '@/lib/ai/core/tool-filtering';
import { resolveSandboxToolEligibility } from '@/lib/ai/core/sandbox-tool-eligibility';
import { spawnSession, createConversationInSession, endSession } from '@/lib/agent-workspaces/agent-workspaces-runtime';
import { buildTimestampSystemPrompt } from '@/lib/ai/core/timestamp-utils';
import { DEFAULT_PROVIDER, DEFAULT_MODEL } from '@/lib/ai/core/ai-providers-config';
import type { ToolExecutionContext } from '@/lib/ai/core/types';
import { agentRunSkillAccess } from '@/lib/commands/agent-skill-settings-loader';
import { messageRepository } from '@/lib/repositories/message-repository';
import { buildAssistantPersistencePayloadFromSteps } from '@/lib/ai/core/persistAssistantParts';
import { conversationRepository } from '@/lib/repositories/conversation-repository';
import { AIMonitoring } from '@pagespace/lib/monitoring/ai-monitoring';
import { db } from '@pagespace/db/db'
import { eq, and, inArray } from '@pagespace/db/operators'
import { users } from '@pagespace/db/schema/auth'
import { decryptField } from '@pagespace/lib/encryption/field-crypto'
import { pages, drives } from '@pagespace/db/schema/core'
import { isSheetType } from '@pagespace/lib/sheets/sheet';
import { readSheetDocument } from '@pagespace/lib/sheets/store';
import { PageType } from '@pagespace/lib/utils/enums';
import { taskItems, taskLists, taskAssignees, taskStatusConfigs } from '@pagespace/db/schema/tasks'
import { MESSAGE_SOURCE_WORKFLOW } from '@pagespace/db/schema/conversations'
import { workflowRuns } from '@pagespace/db/schema/workflow-runs'
import { workflowRunSteps } from '@pagespace/db/schema/workflow-run-steps'
import type { WorkflowStep, WorkflowToolStep } from '@pagespace/db/schema/workflows'
import { canUserViewPage, getBatchPagePermissions } from '@pagespace/lib/permissions/permissions';
import { loggers } from '@pagespace/lib/logging/logger-config';
import { errorLogFields } from '@pagespace/lib/logging/error-cause';
import { redactDbError } from '@pagespace/lib/logging/db-error-redaction';
import { MAX_WORKFLOW_STEPS, hasAiStep, resolveSteps, stepAgentPageIds } from './core/step-plan';
import { resolveStepArgs } from './core/resolve-step-args';
import { applyImplicitStepArgs } from './core/implicit-step-args';
import { fencedData, frameWebhookPayloadPrompt } from '@/lib/webhooks/webhook-payload-framing';
import { DETERMINISTIC_TOOL_ALLOWLIST, getDeterministicTools } from '@/lib/ai/core/deterministic-tools';
import type { z } from 'zod';
import { capStepToolPayloads } from '@/lib/ai/core/cap-step-tool-payloads';
import { createThinkingGuard } from '@/lib/ai/core/thinking-guard';
import { getDrivePolicies } from '@pagespace/lib/organizations/policy-reader';
import { agentsAutonomousDecision } from '@pagespace/lib/organizations/org-action-decisions';
import { readWorkflowOwnership } from '@pagespace/lib/organizations/automation-ownership';
import { AGENT_DRIVE_TRASHED_REASON, AUTOMATION_UNRESERVED_ERROR, claimedRunOwner, DRIVE_TRASHED_TRIGGER_REASON, TASK_UNREADABLE_REASON } from '@pagespace/lib/permissions/automation-ownership';
import { agentsInTrashedDrives } from '@pagespace/lib/services/trashed-drive-workflows';
import { type AccessActor, automationActor, inDrives } from '@pagespace/lib/permissions/access-actor';
import type { GateReason } from '@pagespace/lib/billing/credit-core';
import {
  classifyGateRefusal,
  type DeniedGateReason,
  type GateRefusalKind,
} from '@pagespace/lib/billing/classify-gate-refusal';
import { shouldRetryRefusal } from './core/refusal-retry';

export type WorkflowRunSource =
  | { table: 'cron'; id: null; triggerAt: Date | null }
  | { table: 'manual'; id: null; triggerAt: null }
  | { table: 'taskTriggers'; id: string; triggerAt: Date | null }
  | { table: 'calendarTriggers'; id: string; triggerAt: Date }
  | { table: 'webhookTriggers'; id: string; triggerAt: Date | null };

export interface WorkflowExecutionResult {
  success: boolean;
  responseText?: string;
  toolCallCount?: number;
  durationMs: number;
  error?: string;
  usage?: { inputTokens?: number; outputTokens?: number };
  conversationId?: string;
  /** ID of the workflow_runs row written for this fire, when one was claimed. */
  runId?: string;
  /** True iff the partial unique index rejected the claim (another in-flight run). */
  claimConflict?: boolean;
  /**
   * True iff the claimed run was refused by the caller's `admit` hook (e.g. the
   * credit gate) and that refusal is settled (terminal, or past the source's
   * retry window): no model ran, and the run row was finalized as 'cancelled'
   * with `error` as the reason. A skip, not a failure. Never set together with
   * `retryable`.
   */
  skipped?: boolean;
  /**
   * Set when execution itself completed but the end-of-run UPDATE on
   * workflow_runs failed. The row is left in 'running' state and the
   * stuck-run sweeper will mark it as 'error' after the timeout. Callers
   * should surface this so persisted state divergence is observable.
   */
  finalizeError?: string;
  /**
   * The ONE field a scheduled caller branches on. True when the run never
   * started (a transient credit refusal, or the admission itself threw) inside
   * the source's 24h retry window: the claim row was given back, so NO
   * workflow_runs row remains and the source (calendar occurrence, task
   * trigger, cron slot) must stay eligible for its next tick. Absent/false
   * means the outcome is settled on the claimed row (`runId`) or recorded by
   * the caller.
   */
  retryable?: boolean;
  /**
   * Set when the credit gate refused the run before anything executed; carries
   * the reason for user-facing mapping (the manual run route's 402/429, an
   * unclaimed agent's requires_funding + claim_url). A gate that THREW sets no
   * refusal. Scheduling decisions use `retryable`.
   */
  refusal?: { reason: DeniedGateReason; kind: GateRefusalKind };
}

/**
 * Minimum execution-relevant shape consumed by executeWorkflow().
 *
 * Decoupled from the workflows table row so callers (cron pollers,
 * task-trigger fires, calendar-trigger fires, manual /run) can compose
 * input from their own source of truth without forging fake rows.
 *
 * `taskContext` and `eventContext` are optional, mutually exclusive
 * augmentations injected by the trigger-fire path so executeWorkflow
 * doesn't need to know which kind of trigger it serves.
 */
/**
 * The actor a run reads and writes as (D-OW-34, D-OW-45, D-OW-62). A manual Run is a person pressing a button in an
 * authenticated request: it runs as THAT credential (`actingActor`), so the org sign-in policy applies to it as to any
 * request. A scheduled or triggered run has no one signing in: it runs as the workflow's creator, an automation
 * CONFINED to the workflow's own drive (plus its agent's home drive, part of the same configuration), so an
 * automation is never a way to read a drive its creator could open only by signing in.
 */
function workflowActor(
  input: Pick<WorkflowExecutionInput, 'createdBy' | 'source' | 'driveId' | 'actingActor'>,
  agentDriveId?: string | null,
): AccessActor {
  if (input.actingActor) return input.actingActor;
  const drives = agentDriveId && agentDriveId !== input.driveId ? [input.driveId, agentDriveId] : [input.driveId];
  return automationActor(input.createdBy, `workflow:${input.source.table}`, inDrives(...drives));
}

export interface WorkflowExecutionInput {
  /**
   * The person who pressed Run, as their request's credential (D-OW-62): a manual run reads and writes as them, under
   * their org's sign-in policy. Absent for scheduled and triggered runs, which run as the confined creator automation.
   */
  actingActor?: AccessActor;
  workflowId: string;
  /** The run's id, from a source that may fire twice for one event: a run already on record under it is never repeated. */
  runId?: string;
  workflowName: string;
  driveId: string;
  createdBy: string;
  /** Null only for step-based workflows whose ai steps carry their own agent. */
  agentPageId: string | null;
  prompt: string;
  /**
   * Explicit step chain. Null/absent = legacy single-AI-prompt workflow —
   * executed exactly as before, with no workflow_run_steps rows.
   */
  steps?: WorkflowStep[] | null;
  contextPageIds: string[];
  instructionPageId: string | null;
  timezone: string;
  /** Identifies the originating trigger so workflow_runs can be joined back to it. */
  source: WorkflowRunSource;
  taskContext?: { taskItemId: string; triggerType: 'due_date' | 'completion' };
  /**
   * promptOverride replaces the prompt of legacy runs / ai steps (the webhook
   * path builds it with the F2 nonce-fenced payload framing). `payload` is
   * the raw parsed trigger payload consumed by deterministic steps' $payload
   * references; absent for cron/manual runs (refs then strict-fail).
   * `calendarEventId` is the event whose trigger fired: the run's tools may read and update it.
   */
  eventContext?: { promptOverride?: string; payload?: unknown; calendarEventId?: string };
}

/**
 * Where a run's AI usage is charged: the spend target its gate resolved and the wallet the
 * gate reserved on (WAL-5). Threaded to settlement and to the run's own tools, so a tool
 * that gates or bills inside the run lands on the same wallet (SPEND-6, SPEND-7).
 */
export type RunCreditSpend = NonNullable<ToolExecutionContext['creditSpend']> & {
  /**
   * The gate admitted the run on its creator's own model key (ADR 0009), so it reserved no wallet. Each model call is
   * still checked once its provider is built: one that would run on PageSpace's key is refused, as nothing pays for it.
   */
  onOwnKey?: true;
};

/**
 * A caller's go/no-go for a claimed run. `release` runs once the run settles, and is awaited
 * before the run reports completion, so a credit hold never outlives the result.
 * A credit refusal names its gate `reason`, so the executor can tell a
 * transient refusal (give the claim back, retry next tick) from a settled one.
 */
export type RunAdmission =
  | { admitted: true; release: () => void | Promise<void>; creditSpend?: RunCreditSpend }
  | { admitted: false; error: string; reason?: GateReason };

/** A gate reason that denied a run (the gate's allow reasons excluded). */
function isDeniedReason(reason: GateReason): reason is DeniedGateReason {
  return reason !== 'ok' && reason !== 'unlimited';
}

/** A claimed, admitted run's input plus the wallet it spends. Internal to this module. */
type ClaimedRunInput = WorkflowExecutionInput & { creditSpend: RunCreditSpend };

export interface ExecuteWorkflowOptions {
  /**
   * Consulted AFTER the running claim is won and BEFORE any model is built —
   * the seam for the credit gate. Inside the claim on purpose: an overlapping
   * fire of the same workflow loses the claim first and never reaches it, so
   * only the fire that holds the claim can be refused and record the refusal
   * (a gate run before the claim could be denied by a peer's hold and write a
   * false cancellation beside the peer's real run).
   */
  admit?: () => Promise<RunAdmission>;
  /**
   * For a caller that gated BEFORE the claim (the calendar, zoom and page-webhook trigger
   * executors): the wallet its gate reserved on. An admission's own creditSpend wins.
   * Absent both, the run names its drive (SPEND-6) and no wallet: while wallets are live a
   * run that would call a model is then refused (automationRunUnreserved), never settled
   * on a person.
   */
  creditSpend?: RunCreditSpend;
}

export async function executeWorkflow(
  input: WorkflowExecutionInput,
  options: ExecuteWorkflowOptions = {},
): Promise<WorkflowExecutionResult> {
  const startTime = Date.now();

  // 0. Atomic claim via workflow_runs partial unique index. The
  //    workflow_runs_running_claim_idx ensures only one row with
  //    status='running' exists per workflowId; ON CONFLICT DO NOTHING
  //    means a concurrent caller losing the race gets zero rows back.
  const [runRow] = await db
    .insert(workflowRuns)
    .values({
      ...(input.runId ? { id: input.runId } : {}),
      workflowId: input.workflowId,
      sourceTable: input.source.table,
      sourceId: input.source.id,
      triggerAt: input.source.triggerAt,
      status: 'running',
    })
    .onConflictDoNothing()
    .returning({ id: workflowRuns.id });

  if (!runRow) {
    return {
      success: false,
      durationMs: Date.now() - startTime,
      error: 'Workflow already running',
      claimConflict: true,
    };
  }

  const runId = runRow.id;
  let result: WorkflowExecutionResult;
  let release: (() => void | Promise<void>) | undefined;

  try {
    // [D-OW-36] Nothing runs under a missing person. Read fresh inside the claim, before the policy, the admission
    // and any hold: a workflow whose creator left the org (flagged owner-left) or deleted their account (no
    // creator) is skipped, manual Runs included, and the run row is finalized as cancelled with the reason. The
    // fresh read also closes the race with a departure that committed after a poller selected the row.
    // And the run proceeds only as the owner read now: a run composed from a poller's stale row whose workflow
    // was reassigned since is skipped owner_changed, never run as the old creator (review #2831 P2-2). A
    // calendar trigger runs as its scheduler, which its executor re-read before gating.
    const ownership = await readWorkflowOwnership(input.workflowId);
    const owner = ownership
      ? claimedRunOwner(ownership, input.source.table === 'calendarTriggers' ? null : input.createdBy)
      : null;
    // Nothing runs in a drive that is in the trash, a manual Run included. This is the one place every run passes, and
    // the same fresh read, so a drive trashed after the run was scheduled is seen too. An agent whose own drive is in
    // the trash does not run from another drive either: one such agent refuses the whole run, before its first step.
    const steps = resolveSteps({ steps: input.steps ?? null, prompt: input.prompt, agentPageId: input.agentPageId });
    const refusedBecause = owner && !owner.runs ? owner.error
      : ownership?.driveTrashed ? DRIVE_TRASHED_TRIGGER_REASON
      : (await agentsInTrashedDrives(stepAgentPageIds(steps, input.agentPageId))).size > 0 ? AGENT_DRIVE_TRASHED_REASON
      : null;
    // POL-9: an org can turn agents' autonomous runs off. A run with no person asking (every source but a manual
    // run) in an org drive is skipped before any credit is reserved or any model is built; the run row is finalized
    // as cancelled with the policy's message. Read now, every run: no cache, no restart.
    const autonomy = refusedBecause !== null
      ? { ok: false as const, message: refusedBecause }
      : input.source.table === 'manual' ? { ok: true as const } : agentsAutonomousDecision((await getDrivePolicies(input.driveId))?.policies ?? null);
    let admission: RunAdmission | undefined;
    if (autonomy.ok && options.admit) {
      try {
        admission = await options.admit();
      } catch (error) {
        // The gate itself failed (e.g. its database read). Treated like a
        // transient refusal: a rescheduled source inside the 24h window keeps
        // no row and retries next tick; anything else fails the run.
        const failed: WorkflowExecutionResult = {
          success: false,
          durationMs: Date.now() - startTime,
          error: errorLogFields(error).error,
        };
        if (shouldRetryRefusal({ kind: 'transient', source: input.source, now: new Date() })) {
          return await abandonClaim(runId, failed);
        }
        return await settleRun(runId, failed);
      }
    }
    if (!autonomy.ok) {
      result = { success: false, skipped: true, durationMs: Date.now() - startTime, error: autonomy.message };
    } else if (admission && !admission.admitted) {
      const refusal = admission.reason && isDeniedReason(admission.reason)
        ? { reason: admission.reason, kind: classifyGateRefusal(admission.reason) }
        : undefined;
      const refused: WorkflowExecutionResult = {
        success: false,
        durationMs: Date.now() - startTime,
        error: admission.error,
        ...(refusal ? { refusal } : {}),
      };
      // A transient refusal inside the retry window gives the claim back: the
      // calendar cron only re-discovers occurrences with NO workflow_runs row,
      // and a cron/task source must not settle, so keeping the claimed row
      // would turn a busy minute into a lost run. Every other refusal is
      // finalized as a cancelled run carrying the reason (a skip, not a failure).
      if (refusal && shouldRetryRefusal({ kind: refusal.kind, source: input.source, now: new Date() })) {
        return await abandonClaim(runId, refused);
      }
      result = { ...refused, skipped: true };
    } else {
      release = admission?.release;
      const creditSpend: RunCreditSpend = admission?.creditSpend ?? options.creditSpend ?? { spend: automationSpend(input.driveId) };
      const runsModel = hasAiStep(steps);
      if (runsModel && !creditSpend.onOwnKey && automationRunUnreserved({
        billingEnabled: isBillingEnabled(),
        target: creditSpend.spend,
        walletId: creditSpend.walletId,
      })) {
        // SPEND-6, fail closed: with no reserved drive wallet this run's usage would settle
        // on the recorded person's personal root (consumeCredits' fallback). Skip instead.
        result = { success: false, skipped: true, durationMs: Date.now() - startTime, error: AUTOMATION_UNRESERVED_ERROR };
      } else {
        // SPEND-10: a run no person is present for is listed as this workflow on the drive's spend.
        const automationRef = automationRefFor(creditSpend.spend, input.workflowId);
        result = await runClaimed({ ...input, creditSpend: automationRef ? { ...creditSpend, automationRef } : creditSpend }, runId, startTime);
      }
    }
  } catch (error) {
    const errorMessage = errorLogFields(error).error;
    result = {
      success: false,
      durationMs: Date.now() - startTime,
      error: errorMessage,
    };
  } finally {
    await release?.();
  }

  return settleRun(runId, result);
}

/** Finalize the claimed row with the run's outcome and attach its id. */
async function settleRun(runId: string, result: WorkflowExecutionResult): Promise<WorkflowExecutionResult> {
  const finalizeError = await finalizeRun(runId, result);
  return finalizeError
    ? { ...result, runId, finalizeError }
    : { ...result, runId };
}

/**
 * Give a claimed-but-unstarted run back (a transient refusal, or an admission
 * that threw, inside the source's retry window): delete the claim row so NO
 * workflow_runs row remains and the scheduled source fires again next tick
 * (`retryable`). Nothing ran on it — no model, no conversation — so the row
 * carries no history. If the delete fails the row is finalized instead, so the
 * claim never sits 'running' until the stuck-run sweep; the run then settles
 * as not retryable.
 */
async function abandonClaim(runId: string, result: WorkflowExecutionResult): Promise<WorkflowExecutionResult> {
  try {
    await db.delete(workflowRuns).where(eq(workflowRuns.id, runId));
    return { ...result, retryable: true };
  } catch (err) {
    loggers.api.error('Failed to release workflow_run claim for retry', { runId, ...redactDbError(err) });
    return settleRun(runId, result);
  }
}

/** The body of a claimed, admitted run. Throws propagate to executeWorkflow. */
async function runClaimed(
  input: ClaimedRunInput,
  runId: string,
  startTime: number,
): Promise<WorkflowExecutionResult> {
  const explicitSteps = input.steps && input.steps.length > 0 ? input.steps : null;
  if (explicitSteps) return runStepChain(input, explicitSteps, runId, startTime);
  if (input.agentPageId) {
    // Legacy single-AI-prompt path, byte-for-byte pre-steps behavior.
    return runExecution(input, startTime, {
      prompt: input.eventContext?.promptOverride ?? input.prompt,
      agentPageId: input.agentPageId,
    });
  }
  return {
    success: false,
    durationMs: Date.now() - startTime,
    error: 'workflow has no steps and no agentPageId',
  };
}

/**
 * Update the workflow_runs row with the end-of-run state. Returns the error
 * message string if the UPDATE failed (caller surfaces it on the result so
 * persisted-state divergence is observable); returns null on success. The
 * row is left in 'running' if this fails — the stuck-run sweeper marks it
 * 'error' after STUCK_RUN_TIMEOUT_MS.
 */
async function finalizeRun(runId: string, result: WorkflowExecutionResult): Promise<string | null> {
  // Only the id: the error can hold page titles and query values, which stay on the run's row and out of the logs.
  if (!result.success && !result.skipped) loggers.api.error('Workflow run failed', { runId });
  try {
    await db
      .update(workflowRuns)
      .set({
        status: result.success ? 'success' : result.skipped ? 'cancelled' : 'error',
        endedAt: new Date(),
        durationMs: result.durationMs,
        error: result.error ?? null,
        conversationId: result.conversationId ?? null,
      })
      .where(eq(workflowRuns.id, runId));
    return null;
  } catch (err) {
    // The failed query's message repeats the run's error, so neither the logs nor the caller gets it.
    const cause = redactDbError(err);
    loggers.api.error('Failed to finalize workflow_run', { runId, ...cause });
    return [cause.errorName, cause.code].filter(Boolean).join(' ');
  }
}

/**
 * Execute an explicit step chain: sequential, fail-fast, per-step
 * workflow_run_steps audit rows. Deterministic (tool) steps invoke the
 * allowlisted registry tool directly — no LLM, no AI billing. AI steps reuse
 * the legacy execution body with the step's own prompt/agent.
 */
async function runStepChain(
  input: ClaimedRunInput,
  steps: WorkflowStep[],
  runId: string,
  startTime: number
): Promise<WorkflowExecutionResult> {
  if (steps.length > MAX_WORKFLOW_STEPS) {
    return {
      success: false,
      durationMs: Date.now() - startTime,
      error: `workflow has ${steps.length} steps (max ${MAX_WORKFLOW_STEPS})`,
    };
  }

  const summaries: string[] = [];
  let toolCallCount = 0;
  let usage: { inputTokens?: number; outputTokens?: number } | undefined;
  let conversationId: string | undefined;

  for (let i = 0; i < steps.length; i++) {
    const step = steps[i];
    const stepStart = Date.now();
    const [stepRow] = await db
      .insert(workflowRunSteps)
      .values({
        runId,
        position: i,
        kind: step.kind,
        toolName: step.kind === 'tool' ? step.toolName : null,
        status: 'running',
      })
      .returning({ id: workflowRunSteps.id });

    let stepError: string | null = null;

    if (step.kind === 'tool') {
      const result = await runToolStep(step, i, input);
      if (result.ok) {
        toolCallCount += 1;
        summaries.push(`[step ${i + 1}: ${step.toolName}] ok`);
      } else {
        stepError = result.error;
      }
    } else {
      const effectiveAgentPageId = step.agentPageId ?? input.agentPageId;
      if (!effectiveAgentPageId) {
        stepError = 'ai step has no agentPageId (step or workflow)';
      } else {
        // Webhook-triggered chains carry the raw payload; ai steps receive it
        // F2-framed (prompt first, nonce-fenced envelope last, marked
        // untrusted) — same containment as the legacy promptOverride path.
        const payload = input.eventContext?.payload;
        const aiResult = await runExecution(input, stepStart, {
          prompt:
            payload !== undefined
              ? frameWebhookPayloadPrompt(step.prompt, payload)
              : step.prompt,
          agentPageId: effectiveAgentPageId,
        });
        if (aiResult.success) {
          if (aiResult.responseText) summaries.push(aiResult.responseText);
          toolCallCount += aiResult.toolCallCount ?? 0;
          conversationId = conversationId ?? aiResult.conversationId;
          if (aiResult.usage) {
            usage = {
              inputTokens: (usage?.inputTokens ?? 0) + (aiResult.usage.inputTokens ?? 0),
              outputTokens: (usage?.outputTokens ?? 0) + (aiResult.usage.outputTokens ?? 0),
            };
          }
        } else {
          stepError = aiResult.error ?? 'ai step failed';
        }
      }
    }

    await db
      .update(workflowRunSteps)
      .set({
        status: stepError === null ? 'success' : 'error',
        error: stepError,
        durationMs: Date.now() - stepStart,
        endedAt: new Date(),
      })
      .where(eq(workflowRunSteps.id, stepRow.id));

    if (stepError !== null) {
      // Fail-fast: record the remaining steps as skipped, fail the run.
      if (i + 1 < steps.length) {
        await db.insert(workflowRunSteps).values(
          steps.slice(i + 1).map((rest, offset) => ({
            runId,
            position: i + 1 + offset,
            kind: rest.kind,
            toolName: rest.kind === 'tool' ? rest.toolName : null,
            status: 'skipped' as const,
            endedAt: new Date(),
          }))
        );
      }
      return {
        success: false,
        durationMs: Date.now() - startTime,
        error: `step ${i + 1} (${step.kind === 'tool' ? step.toolName : 'ai'}): ${stepError}`,
        toolCallCount,
        usage,
        conversationId,
      };
    }
  }

  return {
    success: true,
    responseText: summaries.join('\n'),
    toolCallCount,
    durationMs: Date.now() - startTime,
    usage,
    conversationId,
  };
}

type ToolStepResult = { ok: true } | { ok: false; error: string };

/**
 * Direct tool invocation (execute-tool.ts pattern): allowlist re-check →
 * $payload resolution → zod safeParse → execute as workflow.createdBy. The
 * tool's own internal permission checks (canActorEditPage etc.) are the
 * authorization backstop. No locationContext is provided, so tools requiring
 * a pageId must receive it explicitly in args — default-page resolution is
 * deliberately unavailable to deterministic steps.
 */
async function runToolStep(
  step: WorkflowToolStep,
  index: number,
  input: ClaimedRunInput
): Promise<ToolStepResult> {
  if (!(DETERMINISTIC_TOOL_ALLOWLIST as readonly string[]).includes(step.toolName)) {
    return { ok: false, error: `tool "${step.toolName}" is not deterministically invocable` };
  }
  const tool = getDeterministicTools()[step.toolName];
  if (!tool || typeof tool.execute !== 'function') {
    return { ok: false, error: `tool "${step.toolName}" is unavailable in the registry` };
  }

  const resolved = resolveStepArgs(step.args, input.eventContext?.payload);
  if (!resolved.ok) return resolved;
  const effectiveArgs = applyImplicitStepArgs(step.toolName, resolved.args, input.driveId);

  const schema = tool.inputSchema as z.ZodType | undefined;
  if (!schema || typeof schema.safeParse !== 'function') {
    return { ok: false, error: `tool "${step.toolName}" has no input schema` };
  }
  const parsed = schema.safeParse(effectiveArgs);
  if (!parsed.success) {
    return {
      ok: false,
      error: `resolved args do not match the "${step.toolName}" input schema`,
    };
  }

  const stepActor = workflowActor(input);
  const executionContext: ToolExecutionContext = {
    userId: stepActor.userId,
    accessActor: stepActor,
    timezone: input.timezone,
    creditSpend: input.creditSpend,
  };

  try {
    const execute = tool.execute as (
      args: unknown,
      options: { toolCallId: string; messages: never[]; experimental_context: ToolExecutionContext }
    ) => Promise<unknown>;
    const result = await execute(parsed.data, {
      toolCallId: `wf-step-${index}`,
      messages: [],
      experimental_context: executionContext,
    });
    const failed =
      typeof result === 'object' &&
      result !== null &&
      'success' in result &&
      (result as { success: unknown }).success === false;
    if (failed) {
      const message =
        'error' in (result as Record<string, unknown>)
          ? errorLogFields((result as Record<string, unknown>).error).error
          : 'tool reported failure';
      return { ok: false, error: message };
    }
    return { ok: true };
  } catch (error) {
    return { ok: false, error: errorLogFields(error).error };
  }
}

/**
 * Release a run-scoped workflow session, with one bounded retry for transient
 * faults. Durable safety does NOT depend on this succeeding: `endSession`
 * (`endAgentSession`) stamps `teardownRequestedAt` BEFORE it kills, so a
 * failed or half-finished teardown is reclaimed by the
 * `reconcile-orphaned-sprites` cron on its next tick — this helper's job is
 * to make the common case immediate and the residual case loudly observable
 * (error-level, not a swallowed warn), never to be a second reaper.
 */
async function releaseWorkflowSession(workspaceId: string, workflowId: string): Promise<void> {
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      // `endSession` reports most failures as a RESOLVED `{ ok: false }`
      // (teardown_failed keeps the Sprite live and billing), not a throw —
      // both shapes get the same bounded retry + error-level residual log
      // (codex round 10: the old unconditional return treated a resolved
      // failure as success and skipped both).
      const result = await endSession(workspaceId);
      if (result && result.ok === false) {
        if (attempt === 2) {
          loggers.api.error(
            'Workflow executor: run-scoped session teardown failed after retry — the orphan-Sprite reconcile cron will reclaim it',
            undefined,
            { workspaceId, workflowId, reason: result.reason, detail: result.detail },
          );
        }
        continue;
      }
      return;
    } catch (error) {
      if (attempt === 2) {
        loggers.api.error(
          'Workflow executor: run-scoped session teardown failed after retry — the orphan-Sprite reconcile cron will reclaim it',
          error instanceof Error ? error : undefined,
          { workspaceId, workflowId },
        );
      }
    }
  }
}

async function runExecution(
  input: ClaimedRunInput,
  startTime: number,
  exec: { prompt: string; agentPageId: string }
): Promise<WorkflowExecutionResult> {
  // The run-scoped agent session backing this execution's sandbox tools, if
  // one was minted (see step 6c). Declared outside the try so the `finally`
  // can release its compute on EVERY exit, success or thrown.
  let workflowSessionId: string | null = null;
  // Set from the model call until its usage is recorded.
  let recordFailedCall: ((error: unknown) => Promise<void>) | null = null;
  try {
    // 1. Load agent page
    const [agent] = await db
      .select()
      .from(pages)
      .where(eq(pages.id, exec.agentPageId));

    // A run uses only an agent its own actor can view, whoever saved it; any other answers as a missing one.
    if (!agent || !(await canUserViewPage(workflowActor(input, agent.driveId), agent.id))) {
      return { success: false, durationMs: Date.now() - startTime, error: 'Agent page not found' };
    }
    if (agent.type !== 'AI_CHAT') {
      return { success: false, durationMs: Date.now() - startTime, error: 'Agent page is not an AI_CHAT type' };
    }
    if (agent.isTrashed) {
      return { success: false, durationMs: Date.now() - startTime, error: 'Agent page is in trash' };
    }

    // 2. Load drive
    const [drive] = await db
      .select()
      .from(drives)
      .where(eq(drives.id, input.driveId));

    if (!drive) {
      return { success: false, durationMs: Date.now() - startTime, error: 'Drive not found' };
    }

    // 3. Build system prompt
    const systemPrompt = agent.systemPrompt || 'You are a helpful AI assistant.';
    let enhancedSystemPrompt = systemPrompt;

    if (agent.includeDrivePrompt && drive.drivePrompt) {
      enhancedSystemPrompt += `\n\n${drive.drivePrompt}`;
    }

    enhancedSystemPrompt += `\n\n${buildTimestampSystemPrompt(input.timezone)}`;

    enhancedSystemPrompt += `\n\nCONTEXT AWARENESS:\n`;
    enhancedSystemPrompt += `- Current Drive: ${drive.name} (${drive.slug})\n`;
    enhancedSystemPrompt += `- Drive ID: ${drive.id}\n`;
    enhancedSystemPrompt += `\nYou are operating within this drive. Use this drive ID (${drive.id}) as the default when using tools like list_pages, create_page, etc. unless explicitly told otherwise.`;
    enhancedSystemPrompt += `\n\nThis is an automated workflow execution. Execute the requested task thoroughly and completely.`;

    // 4. Build user message — the caller resolved override/step prompt already
    let userMessage = exec.prompt;

    // Only pages the run's own actor can view are read into its prompt, whoever saved them. A check that fails ends the
    // run: going on without the page would look like a run that finished as asked.
    const configuredPageIds = input.contextPageIds ?? [];
    const pageAccess = await getBatchPagePermissions(workflowActor(input), configuredPageIds, undefined, { throwOnError: true });
    const contextPageIds = configuredPageIds.filter((id) => pageAccess.get(id)?.canView);
    let loadedContextPages = 0;
    if (contextPageIds.length > 0) {
      const validContextPages = await db
        .select({ id: pages.id, type: pages.type, title: pages.title, content: pages.content })
        .from(pages)
        .where(
          and(
            inArray(pages.id, contextPageIds),
            eq(pages.driveId, input.driveId),
            eq(pages.isTrashed, false)
          )
        );

      if (validContextPages.length > 0) {
        userMessage += '\n\n--- Reference Documents ---';
        for (const page of validContextPages) {
          // A sheet's content is generated from its rows; `pages.content` is
          // empty for a materialised one, so injecting the column would hand
          // the model "(empty)" for a spreadsheet full of data.
          const body = isSheetType(page.type as PageType)
            ? (await readSheetDocument(page.id)) ?? page.content
            : page.content;
          userMessage += `\n\n## ${page.title}\n${body || '(empty)'}`;
        }
      }
      loadedContextPages = validContextPages.length;
    }
    if (loadedContextPages < new Set(configuredPageIds).size) userMessage += `\n\n${CONTEXT_PAGE_UNAVAILABLE}`;

    // 4b. The task's title, dates and assignees go into the prompt, so its page is held to the same rule as a context page.
    if (input.taskContext && !(await canReadTask(workflowActor(input), input.taskContext.taskItemId))) {
      return { success: false, durationMs: Date.now() - startTime, error: TASK_UNREADABLE_REASON };
    }

    // 4c. Load instruction page content if present
    if (input.instructionPageId) {
      const instructions = await loadInstructionPage(input.instructionPageId, workflowActor(input));
      if (instructions === null) {
        userMessage += `\n\n${INSTRUCTION_PAGE_UNAVAILABLE}`;
      } else if (instructions) {
        userMessage += '\n\n--- Detailed Instructions ---\n' + instructions;
      }
    }

    // 4d. The task that started this run comes last, after everything the agent is asked to do.
    if (input.taskContext) {
      const taskContext = await buildTaskContext(workflowActor(input), input.taskContext.taskItemId, input.taskContext.triggerType);
      if (taskContext) userMessage += `\n\n${taskContext}`;
    }

    // 5. Resolve AI provider using workflow creator's keys
    const selectedProvider = agent.aiProvider || DEFAULT_PROVIDER;
    const selectedModel = agent.aiModel || DEFAULT_MODEL;

    const providerRequest: ProviderRequest = {
      selectedProvider,
      selectedModel,
    };

    // BYOK (ADR 0009): a key may only ever be the FUNDER's. The factory decides on the creator's key only when the
    // creator is also who the run is billed to (an org drive's run is managed regardless); a manual Run pressed by
    // someone else stays managed.
    const billedUserId = input.creditSpend.userId ?? input.createdBy;
    const providerResult = await createAIProvider(input.createdBy, providerRequest, {
      driveId: input.driveId,
      ...(billedUserId === input.createdBy ? {} : { keySource: { source: 'managed' } as const }),
    });

    if (isProviderError(providerResult)) {
      return { success: false, durationMs: Date.now() - startTime, error: `AI provider error: ${providerResult.error}` };
    }

    // SPEND-6, fail closed: a run admitted on its creator's key reserved no wallet. Should this call run on PageSpace's
    // key after all (the key was removed since the gate), its usage would settle on the creator's own credits.
    if (providerResult.keySource !== 'user_key' && automationRunUnreserved({
      billingEnabled: isBillingEnabled(),
      target: input.creditSpend.spend,
      walletId: input.creditSpend.walletId,
    })) {
      return { success: false, durationMs: Date.now() - startTime, error: AUTOMATION_UNRESERVED_ERROR };
    }

    // The pro-model gate, for the tier of whoever funds this run (WAL-8, POL-8): the drive wallet's root owner for an
    // automation, the presser's own for a manual Run that spends their credits. Keyed on the model that will run.
    const entitlement = await modelEntitlement({
      userId: input.creditSpend.userId ?? input.createdBy,
      provider: providerResult.provider,
      model: providerResult.modelName,
      spend: input.creditSpend.spend,
      ownKey: providerResult.keySource === 'user_key',
    });
    if (!entitlement.allowed) {
      return { success: false, durationMs: Date.now() - startTime, error: MODEL_ENTITLEMENT_MESSAGES[entitlement.reason] };
    }

    // 6. Filter tools based on agent's enabled tools
    const enabledTools = (agent.enabledTools as string[] | null) ?? [];
    // Image generation is in an ADMIN-ONLY rollout and is exposed solely through the
    // chat/global routes' explicit toggle — never through scheduled workflows.
    const workflowTools = filterToolsForImageGen(pageSpaceTools, false);
    let availableTools: ToolSet = enabledTools.length > 0
      ? Object.fromEntries(
          Object.entries(workflowTools).filter(([toolName]) =>
            enabledTools.includes(toolName)
          )
        ) as ToolSet
      : {};

    // 6b. The per-agent sandbox switch AND payer-tier eligibility — same gate
    // interactive chat applies (chat/route.ts Step 3b). `enabledTools` alone
    // cannot re-grant the sandbox families: an agent with sandboxEnabled off,
    // or whose drive's payer isn't sandbox-eligible, must not get bash/git
    // tools just because a workflow happens to list them. The real security
    // boundary is still canRunCode (kill-switch + tier + drive role),
    // re-checked at call time; this is agent configuration + UX, matching
    // Step 3b's own reasoning.
    const workflowSandboxEnabled = Boolean(agent.sandboxEnabled);
    const workflowSandboxTierEligible = workflowSandboxEnabled
      ? await resolveSandboxToolEligibility(agent.driveId ?? null, workflowActor(input))
      : false;
    availableTools = filterToolsForSandboxEnablement(availableTools, workflowSandboxEnabled) as ToolSet;
    // Tier strips only COMPUTE tools — the chat-only session family stays
    // (sessions/chat are free on every plan).
    availableTools = filterToolsForSandboxTier(availableTools, workflowSandboxTierEligible) as ToolSet;
    // A workflow runs unattended, and typing a website login's password needs a person's stepped-up approval
    // (slice 4), so that is never possible here. What IS possible (slice 4c): reusing the saved sign-in of the
    // person who started the run, when they allowed scheduled runs on this agent to reuse it. browser_login is
    // offered only then; the authority and the plane decide again at the restore.
    const schedulableSignIn = await (getAccountAuthority()?.hasSchedulableSavedSession({ actor: workflowActor(input, agent.driveId), agentPageId: agent.id }) ?? Promise.resolve(false)).catch(() => false);
    availableTools = filterToolsForLoginAccounts(availableTools, schedulableSignIn) as ToolSet;

    // Workflows execute the same page agent used in chat, so they should also
    // inherit integration grants such as GitHub/Notion tools.
    try {
      const { resolvePageAgentIntegrationTools } = await import('@/lib/ai/core/integration-tool-resolver');
      const integrationTools = await resolvePageAgentIntegrationTools({
        agentId: agent.id,
        actor: workflowActor(input),
        driveId: input.driveId,
        currentTools: availableTools,
        // The workflow's drive is where it works; an Imago agent draws that
        // drive's integrations only when it is Home or granted.
        contextDriveId: input.driveId,
      });

      if (Object.keys(integrationTools).length > 0) {
        availableTools = mergeToolSets(availableTools, integrationTools);
        loggers.api.info('Workflow executor: merged integration tools', {
          workflowId: input.workflowId,
          agentId: agent.id,
          integrationToolCount: Object.keys(integrationTools).length,
          totalTools: Object.keys(availableTools).length,
        });
      }
    } catch (error) {
      loggers.api.error('Workflow executor: failed to resolve integration tools', error as Error, {
        workflowId: input.workflowId,
        agentId: agent.id,
      });
    }

    // 6c. Session-backed execution (review #2326, three rounds). The session
    // runtime resolves a conversation's BOUND SESSION and refuses session-less
    // callers — a plain page conversation has no bound session, so EVERY
    // session-backed tool the gates above admitted (bash/file/git compute AND
    // the chat-only session family, which free-tier and kill-switch-off runs
    // keep) would answer `no_session` and never execute.
    //
    // spawn_session/send_session are stripped from EVERY workflow run. This
    // used to rest on two reasons (codex rounds 7, 8 and 11); only ONE is still
    // true, and it is the structural one. Dispatch no longer relays a live
    // browser request's cookie — it signs its own hop — so a cron/task/calendar/
    // webhook fire could now dispatch perfectly well. What still stops it: a run
    // executes against a RUN-SCOPED session that the `finally` below ends the
    // moment the run finishes, so a fire-and-forget worker dispatched without
    // `wait: true` would outlive its own workspace, losing its Sprite mid-call
    // or re-provisioning after cleanup already ran. A workflow run is a single
    // bounded turn; it delegates by finishing, not by leaving detached workers
    // behind. Lifting this means teaching `releaseWorkflowSession` to skip
    // teardown while the workspace still holds workers other than the run's own.
    //
    // A session is minted only when a surviving COMPUTE tool can act in a
    // fresh run-scoped workspace. When none survived, the chat-side
    // leftovers (list/read/kill_session, which could only ever report an
    // empty just-born workspace) are stripped instead of spending a session
    // row + owner cap slot on them. When compute did survive: mint the same
    // thing an interactive spawn would — a REAL session in the agent's
    // drive plus a REAL conversation bound to it (the run's messages then
    // land in that conversation, inspectable like any other), released in
    // `finally` when the run ends. A spawn refusal (owner at their session
    // cap, transient fault) degrades to running WITHOUT the session-backed
    // families rather than failing the workflow — the same posture as an
    // agent with the sandbox toggled off.
    let conversationId: string | null = null;
    availableTools = filterToolsForEphemeralWorkspace(availableTools, false) as ToolSet;
    const sessionBackedToolsActive =
      workflowSandboxEnabled &&
      Object.keys(availableTools).some((name) => SANDBOX_COMPUTE_TOOL_NAMES.has(name));
    if (!sessionBackedToolsActive) {
      availableTools = filterToolsForSandboxEnablement(availableTools, false) as ToolSet;
    }
    if (sessionBackedToolsActive) {
      const spawned = await spawnSession({
        actor: workflowActor(input),
        driveId: agent.driveId ?? input.driveId,
        name: `Workflow: ${input.workflowName}`.slice(0, 100),
      });
      if (spawned.ok) {
        const boundConversationId = createId();
        try {
          await createConversationInSession({
            conversationId: boundConversationId,
            actor: workflowActor(input),
            agentPageId: agent.id,
            workspaceId: spawned.session.id,
            title: `Workflow: ${input.workflowName}`.slice(0, 100),
          });
          conversationId = boundConversationId;
          workflowSessionId = spawned.session.id;
        } catch (error) {
          await releaseWorkflowSession(spawned.session.id, input.workflowId);
          // No session ⇒ the WHOLE session-backed surface is unusable, the
          // chat-only family included — the enablement filter (not the tier
          // filter, which deliberately preserves chat-only session tools)
          // strips all three families.
          availableTools = filterToolsForSandboxEnablement(availableTools, false) as ToolSet;
          loggers.api.warn('Workflow executor: session conversation bind failed — running without session-backed tools', {
            workflowId: input.workflowId,
            workspaceId: spawned.session.id,
            ...errorLogFields(error),
          });
        }
      } else {
        availableTools = filterToolsForSandboxEnablement(availableTools, false) as ToolSet;
        loggers.api.warn('Workflow executor: session spawn refused — running without session-backed tools', {
          workflowId: input.workflowId,
          reason: spawned.reason,
        });
      }
    }

    // 6c'. Saved callable tools (tool__<name>) the workflow's agent lists in
    // its allowlist — a scheduled run is exactly where a script saved as a tool
    // beats a runbook re-typed into a fresh sandbox. Only when bash survived
    // every gate above, since a callable tool runs through it.
    availableTools = await addCallableToolsForTurn({
      tools: availableTools,
      allowlist: enabledTools,
      actor: workflowActor(input),
      driveId: agent.driveId ?? input.driveId,
    });

    // 6d. Every run persists into a REAL conversation (#2686). `messages.
    // conversationId` is a hard FK, so a run that bound no session (sandbox
    // off, spawn refused, bind failed) gets a plain page conversation on the
    // agent — the same row an interactive chat would have — minted BEFORE the
    // model runs, because tools read `conversationId` from the execution
    // context. Without it the run did its tool work and then failed saving its
    // own transcript.
    if (conversationId === null) {
      const plainConversationId = createId();
      const created = await conversationRepository.createConversation(
        plainConversationId,
        input.createdBy,
        agent.id,
        { title: `Workflow: ${input.workflowName}`.slice(0, 100) },
      );
      if (created !== 'created') {
        throw new Error(`Workflow run conversation could not be created: ${created}`);
      }
      conversationId = plainConversationId;
    }
    // BYOK (ADR 0009 I10): a run on PageSpace's key marks its conversation before the model runs (the factory ran
    // before the conversation existed), so continuing it in chat never moves it to the person's own key.
    if (providerResult.keySource !== 'user_key') await markManagedConversation(conversationId);

    // 7. Build execution context
    const agentActor = workflowActor(input, agent.driveId);
    const executionContext: ToolExecutionContext = {
      userId: agentActor.userId,
      accessActor: agentActor,
      timezone: input.timezone,
      creditSpend: input.creditSpend,
      // POL-8: the tools are judged by the model this run resolved (an agent with no model runs the default).
      ...toolModelContext(providerResult),
      conversationId,
      triggeredByEventId: input.eventContext?.calendarEventId,
      // The run's agent identity, exactly as the chat route passes it: the
      // session tools' `callerAgentPageId` reads `chatSource.agentPageId` so
      // an agent-less `spawn_session` inherits THIS agent (not the Global
      // Assistant), and channel messages attribute to the agent (codex
      // round 10).
      chatSource: {
        type: 'page' as const,
        agentPageId: agent.id,
        agentTitle: agent.title ?? undefined,
      },
      // Whoever this run acts as: the person who pressed Run, else the workflow's creator.
      skillAccess: await agentRunSkillAccess(agent, { userId: agentActor.userId, toolNames: Object.keys(availableTools) }),
      locationContext: {
        currentPage: {
          id: agent.id,
          title: agent.title,
          type: agent.type,
          path: `/${agent.title}`,
        },
        currentDrive: {
          id: drive.id,
          name: drive.name,
          slug: drive.slug,
        },
      },
    };

    const messages = [{ role: 'user' as const, content: userMessage }];

    // 7b. Save the user prompt BEFORE the model runs. The conversation row
    // above is already committed, and both history lists only show a
    // conversation with an active message — a run whose generation throws
    // would otherwise leave an empty conversation its owner can neither see
    // nor delete. With the prompt saved, a failed run is a visible, deletable
    // conversation holding what was asked.
    await messageRepository.savePageMessage({
      messageId: createId(),
      pageId: agent.id,
      conversationId,
      userId: input.createdBy,
      role: 'user',
      content: userMessage,
      source: MESSAGE_SOURCE_WORKFLOW,
    });

    // 8. Call generateText
    const usageOf = {
      keySource: providerResult.keySource,
      conversationId,
      // Counted as the consumer the run's gate bound: a manual Run's presser, else the creator (review #2817 P2-3).
      userId: input.creditSpend.userId ?? input.createdBy,
      provider: providerResult.provider,
      model: providerResult.modelName,
      source: 'workflow' as const,
      pageId: agent.id,
      driveId: input.driveId,
      // WAL-5 / SPEND-6: settle on the wallet the run's gate reserved on — the drive wallet,
      // never a person's — not the payer's personal root.
      walletId: input.creditSpend.walletId,
      automationRef: input.creditSpend.automationRef,
    };
    const rounds: LanguageModelUsage[] = [];
    const onStepFinish = ({ usage }: { usage: LanguageModelUsage }) => {
      rounds.push(usage);
    };
    let answered = false;
    recordFailedCall = (error) => recordFailedOwnKeyCall({ call: usageOf, rounds, failed: answered ? null : { error } });
    const thinkingGuard = createThinkingGuard();
    const result = Object.keys(availableTools).length > 0
      ? await generateText({
          model: providerResult.model,
          system: enhancedSystemPrompt,
          messages: await convertToModelMessages(messages.map(m => ({
            role: m.role as 'user' | 'assistant',
            content: m.content,
            parts: [{ type: 'text' as const, text: m.content }],
          }))),
          tools: { ...availableTools, ...finishTool },
          toolChoice: 'auto',
          maxRetries: 3,
          onStepFinish,
          experimental_context: executionContext,
          stopWhen: [finishWithReply(FINISH_TOOL_NAME), stepCountIs(100)],
          // Per-step cap: history is prepared once, but this loop runs many model
          // calls, so one run's oversized tool payloads would otherwise accumulate
          // for its whole duration (#2461 — see cap-step-tool-payloads.ts).
          prepareStep: ({ messages: stepMessages, steps, model: stepModel }) => ({
            messages: thinkingGuard(capStepToolPayloads(stepMessages), stepModel),
            // After a silent finish call, force one text-only reply step (see final-reply.ts).
            ...forceReplyStep(steps, FINISH_TOOL_NAME),
          }),
        })
      : await generateText({
          model: providerResult.model,
          system: enhancedSystemPrompt,
          messages: await convertToModelMessages(messages.map(m => ({
            role: m.role as 'user' | 'assistant',
            content: m.content,
            parts: [{ type: 'text' as const, text: m.content }],
          }))),
          maxRetries: 3,
          onStepFinish,
          experimental_context: executionContext,
          stopWhen: stepCountIs(100),
        });

    answered = true;

    // Collect text from all steps — result.text only returns the final step,
    // which may be empty if the model's last action was calling the finish tool
    const responseText = result.steps?.map(s => s.text).filter(Boolean).join('') || '';
    const toolCallCount = result.steps?.reduce(
      (count, step) => count + (step.toolCalls?.length || 0),
      0
    ) || 0;

    // 9. Save the AI response into the run's conversation — with its tool
    // calls and results, so the run's record (conversations.read, the UI, the
    // next turn's history) shows what the agent DID, not only what it said.
    const assistantMessageId = createId();
    const persisted = buildAssistantPersistencePayloadFromSteps(assistantMessageId, result.steps);
    await messageRepository.savePageMessage({
      messageId: assistantMessageId,
      pageId: agent.id,
      conversationId,
      userId: null,
      role: 'assistant',
      content: responseText,
      toolCalls: persisted.toolCalls,
      toolResults: persisted.toolResults,
      uiMessage: persisted.uiMessage,
      mentionNotify: {
        driveId: input.driveId,
        triggeredByUserId: input.createdBy,
        mentionerName: agent.title,
      },
    });

    // 10. Track usage. AWAITED per trackAIUsage's contract: the usage log (and
    // the billing settle it drives) must be durable before this run reports
    // completion — callers release credit-gate holds as soon as we return, and
    // the webhook path's daily-ceiling accounting reads aiUsageLogs, so a
    // detached write here would open a window where neither the hold nor the
    // landed cost is visible to the next gate check.
    // A step is a tool loop (up to 100 model rounds); settle its AGGREGATE usage
    // so caps and accounting cover every round-trip, not just the last one
    // (HIST-03, #2736) — the same contract the consult route settles on.
    const usage = result.totalUsage;
    recordFailedCall = null;
    await AIMonitoring.trackUsage({
      ...usageOf,
      inputTokens: usage?.inputTokens,
      outputTokens: usage?.outputTokens,
      totalTokens: usage ? ((usage.inputTokens ?? 0) + (usage.outputTokens ?? 0)) : undefined,
      success: true,
    });

    const durationMs = Date.now() - startTime;

    loggers.api.info('Workflow executed successfully', {
      workflowId: input.workflowId,
      workflowName: input.workflowName,
      agentId: agent.id,
      agentTitle: agent.title,
      responseLength: responseText.length,
      toolCallCount,
      durationMs,
    });

    return {
      success: true,
      responseText,
      toolCallCount,
      durationMs,
      usage: usage ? { inputTokens: usage.inputTokens, outputTokens: usage.outputTokens } : undefined,
      conversationId,
    };

  } catch (error) {
    await recordFailedCall?.(error);
    const durationMs = Date.now() - startTime;
    const refusal = byokRefusalMessage(error);
    const errorMessage = refusal ? `AI provider error: ${refusal}` : errorLogFields(error).error;

    loggers.api.error('Workflow execution failed', {
      workflowId: input.workflowId,
      ...redactDbError(error),
      durationMs,
    });

    return {
      success: false,
      durationMs,
      error: errorMessage,
    };
  } finally {
    // Release the run-scoped session's compute on every exit. `endSession`
    // tears the Sprite down (billing stops); the bound conversation and its
    // messages persist as the run's inspectable record. Retried once, with
    // the orphan-Sprite reconcile cron as the durable backstop (see
    // `releaseWorkflowSession`).
    if (workflowSessionId) {
      await releaseWorkflowSession(workflowSessionId, input.workflowId);
    }
  }
}

/** Whether the actor can view the task's page. A check that fails throws, which ends the run. */
async function canReadTask(actor: AccessActor, taskItemId: string): Promise<boolean> {
  const [task] = await db.select({ pageId: taskItems.pageId }).from(taskItems).where(eq(taskItems.id, taskItemId));
  return Boolean(task?.pageId) && canUserViewPage(actor, task.pageId, { throwOnError: true });
}

/** What the agent is told about the task that started it. People wrote its texts, so they are fenced as data. */
async function buildTaskContext(actor: AccessActor, taskItemId: string, triggerType: 'due_date' | 'completion'): Promise<string | null> {
  const task = await db.query.taskItems.findFirst({
    where: eq(taskItems.id, taskItemId),
    with: {
      page: {
        columns: { title: true, parentId: true },
      },
    },
  });

  if (!task) return null;

  const taskListPageId = task.page?.parentId;
  const taskList = taskListPageId
    ? await db.query.taskLists.findFirst({
        where: eq(taskLists.pageId, taskListPageId),
        columns: { id: true, title: true },
      })
    : undefined;
  const statusConfig = taskList && await db.query.taskStatusConfigs.findFirst({
    where: and(
      eq(taskStatusConfigs.taskListId, taskList.id),
      eq(taskStatusConfigs.slug, task.status),
    ),
    columns: { group: true, name: true },
  });
  // A task can be shared without its list.
  const listReadable = taskList && taskListPageId ? await canUserViewPage(actor, taskListPageId, { throwOnError: true }) : false;

  // Assignees (avoid email PII — use names/titles only)
  const assignees = await db
    .select({
      userName: users.name,
      agentTitle: pages.title,
    })
    .from(taskAssignees)
    .leftJoin(users, eq(taskAssignees.userId, users.id))
    .leftJoin(pages, eq(taskAssignees.agentPageId, pages.id))
    .where(eq(taskAssignees.taskId, taskItemId));
  // Decrypt PII at the edge (GDPR #965) so assignee names in the prompt are plaintext.
  const names = await Promise.all(
    assignees.map(async a => (await decryptField(a.userName)) || a.agentTitle || 'Unknown assignee'),
  );

  const happened = triggerType === 'due_date' ? "A task's due date has arrived." : 'A task was just completed.';
  return `${happened}${fencedData('task-context', 'the task, in the words of the people who wrote it', {
    title: task.page?.title ?? '',
    status: task.status,
    ...(statusConfig ? { statusLabel: `${statusConfig.name} (${statusConfig.group})` } : {}),
    priority: task.priority,
    ...(task.dueDate ? { dueDate: task.dueDate.toISOString() } : {}),
    ...(task.completedAt ? { completedAt: task.completedAt.toISOString() } : {}),
    ...(listReadable ? { taskList: taskList?.title } : {}),
    ...(names.length > 0 ? { assignees: names } : {}),
  })}`;
}

/** Said in a run's prompt, and so in its saved conversation, when a page it was given is gone or its actor can't view it. */
const CONTEXT_PAGE_UNAVAILABLE = 'Note: a context page was unavailable and was left out of this run.';
const INSTRUCTION_PAGE_UNAVAILABLE = 'Note: the instruction page was unavailable and was left out of this run.';

/** The instruction page's text ('' when it is empty), or null when it is gone or the actor can't view it. */
async function loadInstructionPage(pageId: string, actor: AccessActor): Promise<string | null> {
  const [instrPage] = await db
    .select({ title: pages.title, content: pages.content, isTrashed: pages.isTrashed })
    .from(pages)
    .where(eq(pages.id, pageId));

  if (!instrPage || instrPage.isTrashed || !(await canUserViewPage(actor, pageId, { throwOnError: true }))) return null;
  return instrPage.content ? `## ${instrPage.title}\n${instrPage.content}` : '';
}
