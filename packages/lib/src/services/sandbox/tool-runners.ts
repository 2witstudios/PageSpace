/**
 * Tool execution orchestration for `bash` / `writeFile` / `readFile` (IO,
 * dependency-injected).
 *
 * These runners are the body of each AI SDK tool's `execute`. The thin tool
 * wrapper (apps/web) reads the chat context, binds the real deps, and calls one
 * of these. Everything security-critical happens INLINE here, in order:
 *
 *   1. kill-switch re-check (defence in depth on top of the lifecycle's authz);
 *   2. inline command/path policy BEFORE any VM work — a blocked command never
 *      provisions a sandbox, and a blocked command is audited as an anomaly;
 *   3. quota — reserve a per-tier concurrency slot (the only cost ceiling here);
 *   4. `acquireMachineSandbox` (authz + lifecycle, re-authz on resume) and
 *      reconnect to the executable handle;
 *   5. run / write / read against the injected sandbox client;
 *   6. truncate untrusted output to the policy cap;
 *   7. audit every executed run (and every blocked command); and
 *   8. release the concurrency slot in `finally`, always.
 *
 * All IO — the sandbox acquire/reconnect, the quota ops, the audit writer, the
 * clock, the kill-switch read, the env builder — is injected, so the whole
 * orchestration is unit-tested with fakes and never touches the real sandbox
 * driver or the database. Pure policy (`evaluateCommandPolicy`,
 * `resolveSandboxPath`, `truncateToBytes`) is called directly.
 */

import { envInt, type EnvSource } from '../../billing/env-parse';
import { SANDBOX_NO_CREDITS_MESSAGE, sandboxTierIneligibleMessage } from '../../billing/sandbox-eligibility';
import type { SubscriptionTier } from '../subscription-utils';
import type { CodeExecutionSlotRequest } from './quota';
import type { SessionEnvironment } from './environment-directory';
import {
  SANDBOX_TIMEOUT_MS,
  SANDBOX_MAX_TIMEOUT_MS,
  SANDBOX_MAX_OUTPUT_BYTES,
  DEFAULT_READ_LINES,
  MAX_LINE_BYTES,
} from './execution-policy';
import { evaluateCommandPolicy } from './command-policy';
import { truncateToBytes, selectLineWindow, LINE_ELISION_MARKER } from './output-limit';
import { resolveSandboxPath, SANDBOX_ROOT } from './sandbox-paths';
import { classifySandboxFile, formatFileSize, imageLimitRefusal, type ModelImageMediaType, type TextEncoding } from './file-content';
import { applyEdit } from './edit-file';
import { computeFileDiff, countFileChanges, type CompactLineDiff, type LineChangeCounts } from '../../utils/compact-line-diff';
import { holdsSecrets } from './secret-file';
import { buildSandboxEnv } from './sandbox-env';
import {
  shouldCheckpoint,
  checkpointComment,
  coalesceCheckpointAttempt,
  type CheckpointState,
} from './checkpoint-policy';
import { getValidatedEnv } from '../../config/env-validation';
import type { ExecutableSandbox, SandboxRunResult } from './sandbox-client/types';
import { LocalEnvUnsupportedError } from './sandbox-host';
import { LocalEnvGrantDeniedError, LocalEnvServerDeniedError } from './sandbox-client/local-env-sandbox-host';
import { DESKTOP_PERMISSION_DENIED, DESKTOP_PERMISSION_GUIDANCE } from '../../env-bridge/desktop-pairing';
import type { ExecDenyReason } from '../../env-bridge/decide-execution';
import { wasDisconnectedBeforeStart, SandboxCommandTimeoutError, SandboxOutputLimitError } from './sandbox-client/operation-errors';
import { findSentinel } from './sandbox-client/stdout-sentinel';
import type { CodeExecutionAuditInput, CodeExecutionAnomaly } from './audit';
import { relayLaunch } from '../../agent-accounts/script-relay/guest-stub';
import { runRelaySession, type RelaySessionResult } from '../../agent-accounts/script-relay/run-relay-session';
import { summarizeRelayRun, type RelayRunSummary } from '../../agent-accounts/script-relay/summarize-relay-run';
import type { RelayRequest } from '../../agent-accounts/script-relay/decide-relay-request';
import type { HttpRequestToolResult } from '../../agent-accounts/to-http-request-tool-result';
import type { UsageTrackingOutcome } from '../../monitoring/ai-monitoring';
import { ORG_COMPUTE_REFUSAL_MESSAGES, TOO_MANY_RUNS_MESSAGE, computeRefusalOf, type ComputeCharge, type OrgComputeGateRefusal } from '../../billing/compute-charge';

/** Largest file body a single `writeFile` may submit, in bytes. */
export const MAX_WRITE_BYTES = 1024 * 1024;

/** The longest a write waits to read what it replaces (for the card's diff) before going ahead without it. */
export const OVERWRITE_READ_TIMEOUT_MS = 1_000;

/** Exit codes the helper scripts below answer with. */
const EXIT_IS_DIRECTORY = 21;
const EXIT_NOT_FOUND = 44;
const EXIT_EMPTY = 45;
const EXIT_TOO_LARGE = 46;

/**
 * Shell: print the size of the file named by positional arg `ref` ("$1"), on
 * GNU (`stat -c %s`) and BSD/macOS (`stat -f %z`) alike. `-L` follows a symlink
 * to the file it names, which is what a read returns.
 */
function sizeProbe(ref: string): string {
  return `{ stat -L -c %s -- "${ref}" 2>/dev/null || stat -L -f %z -- "${ref}"; }`;
}

/** Everything the runners need about the actor + AI attribution for a turn. */
/**
 * The RESOLVED target of one code-execution call (leaf C/D).
 *
 * Every execution tool takes a mandatory, opaque `environmentId` and the server
 * resolves it — existence, access and visibility — into this. It is the
 * SERVER's record of where the call goes, never the model's input echoed back:
 * `label` in particular is read from the row, so a result that names where it
 * ran cannot be steered by what the model said.
 */
export interface SandboxEnvironmentTarget {
  /** The opaque id the call named, as resolved. */
  readonly id: string;
  /**
   * `conversation` = this conversation's own sandbox, addressed by the
   * conversation's own id; `environment` = a persistent environment
   * (`drive_envs.id`).
   */
  readonly kind: 'conversation' | 'environment';
  /** The label as the SERVER holds it — what a result names. Never echoed from the model's input. */
  readonly label: string;
  /** The owning drive; `null` for a global-assistant conversation's own sandbox. */
  readonly driveId: string | null;
  /**
   * What runs it. Absent for the conversation's own sandbox, which is not a
   * persistent environment at all.
   *
   * Carried because the SESSION SHAPE follows it: a cloud env's session is
   * bound to that env's drive, a local machine's is driveless. The resolver
   * already knows the substrate, so the router does not have to read the row a
   * second time to find out.
   */
  readonly substrate?: 'sprite' | 'local';
  /** Server-resolved placement for an unbound assistant thread. Null pins Home. */
  readonly preferredEnvironmentId?: string | null;
}

export interface SandboxActorContext {
  userId: string;
  tenantId: string;
  /** Absent for global (non-drive) contexts. */
  driveId?: string;
  /**
   * The drive's owner (or, for a driveless global context, the acting user —
   * global sessions are owner-only, so actor and owner coincide there). Feeds
   * the call-time gate's tier-eligibility check, which resolves the PAYER's
   * tier, not the actor's — see `resolveSandboxPayerTier`. Absent only when a
   * session genuinely doesn't exist yet at gate-time (falls back to `userId`,
   * which denies more strictly, never grants incorrectly).
   */
  ownerId?: string;
  conversationId: string;
  requestOrigin?: 'user' | 'agent';
  agentPageId?: string;
  actorEmail: string;
  actorDisplayName?: string;
  aiProvider?: string;
  aiModel?: string;
  /**
   * The PAYER's subscription tier (drive owner, or the acting user for a
   * driveless global context) — NOT the actor's own. Consumed by the quota
   * eligibility check and the concurrency ceiling; the slot itself is still
   * counted per acting user (`userId`), so per-actor accounting stays separate
   * from payer-based entitlement (review #2326).
   */
  tier: SubscriptionTier;
  /**
   * The payer's Home env, when the run is in it: the one machine a Free payer may
   * use (`services/drive-envs/home-env.ts`). Set from the env's row, never from
   * input. Whoever re-targets a context must set it for the NEW target.
   */
  homeEnvId?: string;
  /**
   * Stable id for the CURRENT agent turn (one streamText run) — the same value
   * for every tool call within that run, a fresh value for the next one.
   * Threads into the pre-batch checkpoint's throttle (`deps.checkpoint`, Sprites
   * Platform Alignment 5-2): at most one checkpoint per turnId. Undefined → no
   * reliable turn boundary to key the throttle on, so checkpointing is skipped
   * for that call rather than guessed at.
   */
  turnId?: string;
  /**
   * The resolved target. The tool factory sets it before calling a runner.
   */
  environment?: SandboxEnvironmentTarget;
  /**
   * Persistent-environment reach. Web sets `'global'` only for an authenticated
   * owner of a persisted Classic or built-in Imago conversation.
   */
  conversationKind?: 'global' | 'page';
  /** The persisted binding, even if a descriptive environment lookup fails. */
  boundEnvironmentId?: string;
  hasSession?: boolean;
  /**
   * The persistent environment this conversation's SESSION is bound to, if
   * any — what the conversation's own address actually runs on. Read once by
   * the chat-context resolver from the bound session's `envId`, so the
   * directory and every result can say WHERE the own sandbox is (for a local
   * env: the person's own computer) instead of calling it a cloud sandbox.
   * Descriptive only: routing goes through the session row, never this.
   */
  sessionEnvironment?: SessionEnvironment;
  /**
   * SPEND-10: the automation (its stored reference, automation-attribution) this turn runs for when no person is present, so compute
   * its tools meter (a browser session) is listed under that automation, not its creator.
   */
  automationRef?: string;
}

export interface SandboxQuotaDeps {
  /** Reserve an in-process concurrency slot; false when the tier ceiling is hit. */
  acquireSlot: (args: CodeExecutionSlotRequest) => boolean;
  releaseSlot: (args: { userId: string }) => void;
}

/**
 * Metering seam for a machine run's active-runtime cost (Terminal Epic 3).
 * Optional — omitting it disables metering (no hold, no charge), mirroring
 * every other optional seam in this file (`screenOutput`, `notifyShellActivity`).
 *
 * The hold->settle protocol mirrors the realtime voice recipe
 * (apps/realtime/src/voice/call-metering.ts): `gate` places a flat-estimate
 * hold BEFORE the machine is acquired (the real active-window duration isn't known
 * until the run ends); `trackUsage` settles the hold to the real cost and hands off
 * its release to the credit pipeline on a SUCCESSFUL run only; `releaseHold` is the
 * safety net for every other exit (denial, thrown error, timeout) so a failed run
 * never strands a hold against the payer's spendable balance.
 */
export interface SandboxBillingDeps {
  /**
   * Resolves who pays for THIS run (Terminal Epic 3 owner-pays) — from the
   * ACQUIRED SESSION's own `driveId`/`ownerId` (drive owner when it has one,
   * else the session's own owner), never the caller's surface drive or agent
   * page. The one seam payer resolution goes through; see `sandbox-payer.ts`'s
   * `resolveSessionPayer` — the same rule `storageBillingTarget` applies for
   * storage attribution. An org drive's payer is the org: the charge is its POOL
   * wallet (WAL-9), recorded under `actorId` — THE PERSON WHO CAUSES the run (the user whose
   * chat turn or command runs, the attacher of a terminal), never the session's owner, so the
   * per-member cap binds whoever is actually spending (WAL-2). A drive session is shared with
   * the drive's members: charging its owner would let a member at their cap keep running in a
   * drive-mate's session. Required, so no caller can silently default to the owner.
   */
  resolveCharge: (input: { driveId: string | null; ownerId: string; actorId: string }) => Promise<ComputeCharge | null>;
  /**
   * Places a flat-estimate hold on the charge's wallet before the machine run begins.
   * `orgRefusal` names why an org pool refused (missing, paused, empty).
   */
  gate: (input: { charge: ComputeCharge }) => Promise<{
    allowed: boolean;
    holdId?: string;
    reason?: string;
    orgRefusal?: OrgComputeGateRefusal;
  }>;
  /**
   * Settles the hold to the real active-window cost. Called for a run that
   * finished, or one that was cut off after it started. `pageId` is the AI-tool-runner path's calling-surface
   * agent page; `driveId` is the realtime shell bridge's session-level
   * attribution (a session is drive-scoped, not page-anchored) — a caller
   * sets whichever one its own model has, never both.
   *
   * REPORTS ITS OUTCOME: resolving is not the same as settling.
   * `UsageTrackingOutcome.persisted` says whether the usage row landed, and the
   * realtime shell's heartbeat keeps its billing window OPEN when it did not.
   * A one-shot run (this file) has no window to keep, so it only disposes of the
   * hold correctly and lets the seam's own ERROR log stand.
   */
  trackUsage: (input: {
    /** The charge the hold was placed for — settled against the same wallet. */
    charge: ComputeCharge;
    holdId?: string;
    activeSeconds: number;
    /** The referenced agent page, for the per-agent usage-breakdown grouping — purely descriptive, never the payer source. */
    pageId?: string;
    /** The session's own drive — first-class attribution so the usage breakdown can group terminal spend by drive without JSON forensics. Undefined for a global-assistant session. */
    driveId?: string;
    /** The `agent_workspaces.id` this run belongs to — first-class attribution, mirroring `driveId`. */
    workspaceId?: string;
  }) => Promise<UsageTrackingOutcome>;
  /** Releases a hold without billing. Called on every exit that never reaches `trackUsage`. */
  releaseHold: (holdId: string) => Promise<void>;
}

/**
 * A single bash command + its output, for streaming into the referenced
 * Terminal's live PTY/output feed (Terminal Epic 1 T1.5 activity visibility) —
 * so a human watching a Terminal page sees the agent's work as it happens.
 */
export interface ShellActivityNotification {
  /**
   * The session whose sandbox the agent acted on — `agent_workspaces.id`, NOT
   * the conversation id (post-unconflation the two are different namespaces:
   * one session hosts many conversations).
   *
   * This replaces the old `(tenantId, driveId, pageId)` machine tuple, which
   * had no successor and, worse, could not address a global-assistant session
   * at all: those have a null agent page, so the tuple's `pageId` gate silently
   * excluded them from the feed. Every session has this id.
   */
  workspaceId: string;
  command: string;
  output: string;
  exitCode: number;
  /** Human-facing label for who ran this (actor display name or email). */
  agentLabel: string;
}

/**
 * Pre-batch checkpoint seam (Sprites Platform Alignment 5-2): before an agent
 * bash batch runs, optionally snapshot the sandbox's writable filesystem so a
 * destructive command (the canonical worry: an agent `rm -rf`ing /workspace —
 * see `sprites.ts`'s `spawnWithSelfHealingCwd` doc) is a restore, not a
 * bricked machine. Restore itself stays a manual/admin action — this seam only
 * ever CREATES checkpoints, never restores one.
 *
 * `getState`/`recordCheckpoint` are the bookkeeping the pure `shouldCheckpoint`
 * policy (`checkpoint-policy.ts`) needs to enforce "at most once per turn" +
 * the rapid-batch throttle; production wires them to an in-process Map keyed
 * by sandboxId (mirrors `quota.ts`'s `sessionActivityByKey` — no persistence,
 * no reaper). `createCheckpoint` is the actual SDK call against a live,
 * already-awake sandbox handle.
 */
export interface SandboxCheckpointDeps {
  /** The feature flag, re-checked fresh per batch. */
  isEnabled: () => boolean;
  /** Read the last-checkpoint bookkeeping for `sandboxId` (empty state if never recorded). */
  getState: (sandboxId: string) => CheckpointState;
  /** Persist that `sandboxId` was just checkpointed, per the pure policy's decision. */
  recordCheckpoint: (sandboxId: string, state: CheckpointState) => void;
  /** Create the checkpoint itself against a live sandbox handle, tagged with `comment`. */
  createCheckpoint: (input: { sandbox: ExecutableSandbox; comment: string }) => Promise<void>;
}

/** `acquireSandbox`'s request: everything the session-anchored acquire implementation needs to ensure the caller's agent-session sandbox. */
export interface AcquireSandboxRequest {
  tenantId: string;
  conversationKind?: SandboxActorContext['conversationKind'];
  /** Absent for global (non-drive) contexts. */
  driveId?: string;
  userId: string;
  requestOrigin?: 'user' | 'agent';
  agentPageId?: string;
  /**
   * The conversation this run belongs to — NOT the agent-session id
   * (contract.ts invariant 1: a session hosts MANY conversations, and the two
   * are different id namespaces post-unconflation). The session-anchored
   * `acquireSandbox` implementation resolves this conversation's session row
   * (`conversations.workspaceId`) and folds the Sprite key off THAT row's own
   * id, never off this one.
   */
  conversationId?: string;
  /**
   * The resolved target for this call. Absent is a FAULT, not a default: an
   * implementation must refuse rather than pick the conversation's own sandbox
   * (leaf C — omission is never a silent fallback).
   */
  environment?: SandboxEnvironmentTarget;
}

export type SandboxAcquireResult =
  | {
      ok: true;
      sandboxId: string;
      resumed: boolean;
      /**
       * The SESSION the sandbox belongs to (`agent_workspaces.id`) — required,
       * because every post-run hook (storage measurement, shell-activity
       * notification) is keyed by it. The conversation id is NOT a substitute:
       * post-unconflation they are different namespaces, and keying the hooks
       * on the conversation silently no-oped measurement (underbilling) and
       * mis-addressed activity (codex review, P1).
       */
      workspaceId: string;
      pageId?: string;
    }
  | {
      ok: false;
      reason: SandboxToolDenialReason;
      cause?: unknown;
    };

export interface SandboxRunDeps {
  isEnabled: () => boolean;
  /** Ensures the caller's agent-session sandbox is provisioned and live (lifecycle deps already injected). */
  acquireSandbox: (input: AcquireSandboxRequest) => Promise<SandboxAcquireResult>;
  /** Reconnect to the executable handle for an acquired sandbox id. */
  /**
   * Re-open the machine `acquireSandbox` just addressed.
   *
   * `principal` is WHO the reconnected handle acts as, and it is a parameter
   * rather than something the implementation infers because a second
   * substrate needs it: a LOCAL environment (the user's own computer) signs
   * the acting identity into every request it sends, and its owner's local
   * approval prompt names that identity. A Sprite implementation ignores it —
   * a Sprite is addressed by name and was authorized at the gate.
   */
  reconnect: (sandboxId: string, principal: SandboxReconnectPrincipal) => Promise<ExecutableSandbox | null>;
  quota: SandboxQuotaDeps;
  buildEnv: () => Record<string, string>;
  audit: (input: CodeExecutionAuditInput) => Promise<void>;
  /**
   * Optional injection-detection seam (DEFENSE-IN-DEPTH, fail-open). Applied to
   * untrusted tool output (bash stdout, file content) BEFORE it returns to the
   * model. Composed in the app shell from `screenToolOutput` + a real classifier;
   * it annotates flagged content and NEVER blocks. Omitted → output passes through
   * unchanged (seam disabled).
   */
  screenOutput?: (text: string) => Promise<string>;
  /**
   * Optional activity-visibility seam (Terminal Epic 1 T1.5): streams a
   * successful bash run's command + output into the referenced Terminal's
   * live feed. Best-effort — a failure here must never affect the tool
   * result, and omitting it simply disables the feed (no Terminal epic
   * consumer wired yet, or the machine has no live watcher).
   */
  notifyShellActivity?: (input: ShellActivityNotification) => Promise<void>;
  /**
   * Optional metering seam (Terminal Epic 3): meters this run's active-runtime
   * cost against the machine's payer. Omitted -> unmetered (no hold, no charge).
   */
  billing?: SandboxBillingDeps;
  /**
   * Cheap resolve of the CALLER's session identity for billing attribution — a
   * read of the session row only (`agent_workspaces.driveId`/`ownerId`/`id`), no
   * sandbox provisioning. Called BEFORE the gate whenever `billing` is set, so
   * a credit-exhausted payer is denied without ever waking a hibernating
   * sandbox — the same fail-fast property the old (surface-derived, ctx-only)
   * payer resolution had, now backed by a real (if cheap) session read instead
   * of trusting client-influenceable context. Required whenever `billing` is
   * set; never called otherwise.
   *
   * Three outcomes:
   * - A session: gate against its payer as usual. `ownComputer` says it runs on a person's
   *   own computer, where no machine of ours works: nothing is held or charged.
   * - `null` = the conversation will NEVER have a session on its own (a
   *   legacy pre-session thread, or one whose type never auto-provisions):
   *   nothing to gate against, so `withMachineBilling` falls through
   *   unmetered and lets `run()` surface the ordinary `no_session` denial.
   * - `{ deny }` = an implementation that auto-provisions a session (a
   *   Global Assistant conversation) attempted to and failed for a reason
   *   that is NOT safely "this will just deny again" — e.g. the owner's
   *   session cap was hit by a CONCURRENT call's spawn. Returning `null`
   *   here would be unsafe: `run()`'s own resolution moments later can
   *   still succeed if a racing sibling's claim lands in the interim
   *   (executing against the sibling's session), while this call already
   *   gave up on billing it — an unmetered execution. `{ deny }` fails the
   *   whole call closed instead of gambling that the second, independent
   *   resolution will agree with the first (review finding — P1, PR #2314,
   *   second pass, chatgpt-codex-connector).
   */
  resolveBillingSession?: (ctx: SandboxActorContext) => Promise<
    | { workspaceId: string; driveId: string | null; ownerId: string; ownComputer?: boolean }
    /** `cause` is logged, never shown to the agent: what actually went wrong underneath `deny`. */
    | { deny: SandboxToolDenialReason; cause?: unknown }
    | null
  >;
  /**
   * Optional opportunistic storage-measurement seam (Sprites Platform Alignment
   * 6-1): while this sprite is ALREADY awake for this real op, capture its used
   * storage bytes (throttled, best-effort) so the storage reconcile can bill
   * MEASURED usage without ever waking a paused sprite. Best-effort — a failure
   * must never affect the tool result; omitting it disables measurement.
   */
  measureStorage?: (input: { sandbox: ExecutableSandbox; workspaceId: string }) => Promise<void>;
  /**
   * Optional pre-batch checkpoint seam (Sprites Platform Alignment 5-2). Omitted
   * → no checkpointing (the seam is fully optional, matching every other
   * optional seam in this file). See `SandboxCheckpointDeps`.
   */
  checkpoint?: SandboxCheckpointDeps;
  now: () => Date;
  logger?: {
    warn?: (message: string, metadata?: Record<string, unknown>) => void;
    error: (message: string, error?: Error | Record<string, unknown>, metadata?: Record<string, unknown>) => void;
  };
}

function safeLogError(
  logger: SandboxRunDeps['logger'],
  ...args: Parameters<NonNullable<SandboxRunDeps['logger']>['error']>
): void {
  try { logger?.error(...args); } catch { /* Logging must not alter tool control flow. */ }
}

const safeAcquisitionCauses = new Set([
  'missing_environment', 'missing_conversation_id', 'spawn_failed', 'session_limit_reached',
  'no_session', 'sandbox_vanished', 'persist_failed', 'local_refused', 'denied', 'provider_retryable',
  'not_connected', 'revoked', 'conflict', 'rate_limited', 'unavailable', 'claim_failed', 'acquire_threw',
]);

function describeCause(cause: unknown): string {
  return typeof cause === 'string' && safeAcquisitionCauses.has(cause) ? cause : 'unclassified';
}

export function safeLogWarn(
  logger: SandboxRunDeps['logger'],
  message: string,
  metadata?: Record<string, unknown>,
): void {
  try { logger?.warn?.(message, metadata); } catch { /* Logging must not alter tool control flow. */ }
}

// Acquisition reasons that represent expected policy/authz outcomes (warn-level)
// vs infra failures that are genuinely unexpected (error-level).
// Refusals that are the system working as intended — logged at warn, because an
// error-level line for every free-tier user hitting their own plan ceiling is
// noise that trains the on-call to ignore this logger.
const AUTHZ_DENY_REASONS = new Set([
  'no_drive_access', 'insufficient_role', 'no_agent_access', 'org_policy', 'tier_ineligible', 'no_credits', 'org_wallet_unavailable', 'org_wallet_paused', 'org_wallet_empty', 'org_lapsed', 'org_member_cap_reached', 'kill_switch_off', 'no_machine',
  'session_runtime_exceeded', 'session_limit_reached',
  // A legacy conversation that predates sessions has no working context to run
  // in — an expected refusal (not an infra fault), so it belongs here rather
  // than paging on-call for every pre-session thread an agent tool touches.
  'no_session',
]);


/**
 * Who a reconnected sandbox acts as — the acting user, the session that owns
 * the machine, and the conversation the request came through. Assembled from
 * facts the runner already holds; see `SandboxRunDeps.reconnect`.
 */
export interface SandboxReconnectPrincipal {
  assistant?: true;
  userId: string;
  workspaceId: string;
  conversationId: string;
}

export type SandboxToolDenialReason =
  | 'kill_switch_off'
  | 'tier_ineligible'
  /** The payer is out of credits: the machine is not started. */
  | 'no_credits'
  /** WAL-9: the drive's org pays, and its pool wallet is missing, paused, or cannot cover the run. Nothing started. */
  | 'org_wallet_unavailable'
  | 'org_wallet_paused'
  | 'org_wallet_empty'
  /** SEAT-9: the drive's org is lapsed — its pool spends nothing until an Owner or Admin reactivates billing. Nothing started. */
  | 'org_lapsed'
  /** WAL-2: the member has used their allowance of the org pool (AI and compute share it). Nothing started. */
  | 'org_member_cap_reached'
  /** WAL-9: the session's drive cannot be resolved, so nobody can be billed for the run. Nothing started. */
  | 'payer_unresolved'
  | 'no_drive_access'
  | 'insufficient_role'
  | 'no_agent_access'
  /** POL-10: the drive's org has turned cloud sandboxes off. Nothing started. */
  | 'org_policy'
  | 'no_machine'
  | 'session_runtime_exceeded'
  | 'credit_exhausted'
  | 'concurrency_limit'
  | 'session_limit_reached'
  | 'empty_command'
  | 'command_too_large'
  | 'blocked_metadata_access'
  | 'github_over_bash'
  | 'path_escape'
  | 'content_too_large'
  | 'binary_content'
  /** A copy whose source is a zero-byte file: copying it would empty the destination. */
  | 'empty_source'
  /** A copy whose target path is an existing directory. */
  | 'target_is_directory'
  /** The server's in-flight budget for large copies is used up. Nothing was copied. */
  | 'copy_budget_exhausted'
  /** The copy did not finish inside its time budget. Nothing was written under the target name. */
  | 'copy_deadline_exceeded'
  | 'edit_no_match'
  | 'edit_not_unique'
  | 'no_session'
  | 'provision_failed'
  | 'connection_before_start'
  | 'execution_uncertain'
  | 'execution_timeout'
  | 'output_limit'
  | 'execution_failed'
  | 'not_found'
  /**
   * The substrate cannot take a filesystem checkpoint, and the checkpoint
   * policy says this batch needs one (invariant 12). A REFUSAL, not a
   * fallback: proceeding would run a destructive agent batch on the user's own
   * machine with no restore point, which is exactly the silent safety
   * degradation the advertised `checkpoint: false` exists to stop.
   */
  | 'checkpoint_unsupported'
  /**
   * The user's own computer holds no live bridge connection. Kept DISTINCT
   * from `local_bind_denied` on purpose: this one the requester fixes
   * themselves in seconds (`pagespace env connect`), that one only the
   * machine's owner can fix, elsewhere. An agent told merely "could not
   * provision" debugs the wrong layer.
   */
  | 'local_not_connected'
  /** The machine owner's bind policy denies this actor. See `local_not_connected` for why the two are separate reasons. */
  | 'local_bind_denied'
  /**
   * PageSpace refused to SIGN the grant (GA wave 1): the op is not in the
   * env's `serverPolicy`, or the env is revoked, paused or the feature is off.
   * A third word because a third party owns the fix — neither `pagespace env
   * connect` on the machine nor the machine's local policy file changes it;
   * only the machine's owner, on the environment's settings page.
   */
  | 'local_server_denied'
  /**
   * The MACHINE froze this request under a challenge and is waiting for its
   * owner's click in the chat (GA wave 2, Tier B). Not a refusal to retry
   * around: the agent must call `request_env_approval` with the challenge
   * id and stop. `challengeId` rides the failure so the model has it.
   */
  | 'local_approval_required'
  /**
   * The machine refused under its CLI policy file or its Desktop consent.
   * The message points to the permission controls on the paired computer.
   */
  | 'local_machine_denied'
  | 'account_relay_unavailable'
  | 'account_relay_protocol'
  | 'error';

/**
 * The environment a code-execution result actually happened in (leaf E).
 *
 * With a mandatory id the remaining failure mode is copying a REAL id for the
 * WRONG environment — a call that succeeds, somewhere nobody meant. Naming the
 * target on every result puts it in the model's context each turn and makes a
 * wrong one visible to the person immediately, rather than only to whoever
 * opens the audit log afterwards.
 *
 * **Both fields come from the SERVER's record**, via the resolved
 * `SandboxEnvironmentTarget` — never echoed from the tool's input. If they were
 * echoed, a mis-addressed call would confirm the address the model already
 * believed, which is the opposite of what this is for.
 *
 * It RECORDS nothing new: `drive_env_grant_audit` already carries `envId` for
 * every grant, and `id` here is that same environment id. This surfaces what is
 * recorded.
 */
export interface SandboxResultEnvironment {
  /** The environment id — the same id `drive_env_grant_audit.envId` carries. */
  readonly id: string;
  /** The human label, for speaking to the person. Read from the row. */
  readonly label: string;
}

/**
 * Stamp the environment onto a tool result — success or refusal alike, which is
 * the point of doing it in ONE place at the tool boundary rather than at each
 * of the several dozen sites that build a result. A refusal that does not name
 * the environment reads as a broken tool; one that does reads as a wrong
 * target, which is the thing the person can actually act on.
 */
export function nameEnvironmentOnResult<T extends object>(
  target: SandboxEnvironmentTarget,
  result: T,
): T & { environment: SandboxResultEnvironment } {
  return { ...result, environment: { id: target.id, label: target.label } };
}

/** A failure that carries the daemon's challenge id (only `local_approval_required` does). */
export type SandboxToolFailure = {
  success: false;
  error: string;
  reason: SandboxToolDenialReason;
  challengeId?: string;
  envId?: string;
  /** A relayed run (ADR 0012) that failed still reports the account requests it made. */
  accounts?: RelayRunSummary;
  /** A `readFile` refused as binary: what the bytes are, and how many. */
  fileType?: string;
  sizeBytes?: number;
};

/** The account relay for one `bash` run (ADR 0012): the declared accounts and the authority the requests go to. */
export interface BashAccountRelay {
  readonly accountIds: readonly string[];
  /** Authorizes and sends one script request exactly as the `http_request` tool would, for this run's caller. */
  readonly forward: (request: RelayRequest) => Promise<HttpRequestToolResult>;
}

export type BashToolResult =
  | { success: true; stdout: string; stderr: string; exitCode: number; truncated: boolean; accounts?: RelayRunSummary }
  | SandboxToolFailure;

/** What a write or edit changed, for the person's card. */
interface FileChange {
  /** Whether the file is new. Absent when what was there before is not known. */
  created?: boolean;
  /** What changed in a text file that was already there. Never shown to the model. */
  diff?: CompactLineDiff;
  /** In place of `diff` when the file holds secrets: how much changed, none of what it said. */
  changes?: LineChangeCounts;
}

export type WriteFileToolResult =
  | ({ success: true; path: string; bytesWritten: number } & FileChange)
  | SandboxToolFailure;

/**
 * An image `readFile` found by its bytes. `imageBase64` is there only when the
 * caller's model can be shown it and it is within the limits; the tool layer
 * sends it as an image part, never as text. Otherwise `message` says why not.
 */
export type SandboxImageResult = {
  success: true;
  type: 'sandbox_image';
  path: string;
  mediaType: ModelImageMediaType;
  width: number;
  height: number;
  sizeBytes: number;
  message: string;
} & ({ imageBase64: string; imageOmitted?: never } | { imageOmitted: true; imageBase64?: never });

/** Whether the caller's model can be shown an image. Its reason is told to the model. */
export type ImageDelivery = { show: true } | { show: false; why: string };

export type ReadFileToolResult =
  | SandboxImageResult
  | {
      success: true;
      /** Text has no `type`; an image is `sandbox_image`. */
      type?: undefined;
      path: string;
      content: string;
      /**
       * True when `content` is NOT the whole file — either the line window
       * ended before the last line, or the byte backstop cut it. Always
       * accompanied by `notice`, because a boolean in a JSON blob is not a
       * thing a model reliably acts on.
       */
      truncated: boolean;
      /** 1-based line numbers of the window actually returned. */
      firstLine: number;
      lastLine: number;
      /** Total lines in the file, so the caller can see what it is missing. */
      totalLines: number;
      /** Size of the WHOLE file on disk, not of `content`. */
      originalBytes: number;
      /** Present iff `truncated`: says what is missing and how to get it. */
      notice?: string;
      /** Present when the file was decoded from UTF-16; absent for UTF-8. */
      encoding?: Exclude<TextEncoding, 'utf-8'>;
      encodingNote?: string;
    }
  | SandboxToolFailure;

/**
 * `readSandboxFileForCopy`'s result. Deliberately NOT ReadFileToolResult: there
 * is no `truncated`, no window and no notice, because this read either returns
 * the file whole or fails. A partial success is not representable on purpose.
 */
export type ReadFileForCopyResult =
  | { success: true; path: string; content: string; bytes: number }
  | { success: false; error: string; reason: SandboxToolDenialReason };

export type EditFileToolResult =
  | ({ success: true; path: string; replacements: number } & Pick<FileChange, 'diff' | 'changes'>)
  | { success: false; error: string; reason: SandboxToolDenialReason };

export const DENIAL_MESSAGES: Record<SandboxToolDenialReason, string> = {
  kill_switch_off: 'Code execution is disabled.',
  get tier_ineligible() { return sandboxTierIneligibleMessage('Running code requires a Pro plan or above.'); },
  no_credits: SANDBOX_NO_CREDITS_MESSAGE,
  org_wallet_unavailable: ORG_COMPUTE_REFUSAL_MESSAGES.org_wallet_unavailable,
  org_wallet_paused: ORG_COMPUTE_REFUSAL_MESSAGES.org_wallet_paused,
  org_wallet_empty: ORG_COMPUTE_REFUSAL_MESSAGES.org_wallet_empty,
  org_lapsed: ORG_COMPUTE_REFUSAL_MESSAGES.org_lapsed,
  org_member_cap_reached: ORG_COMPUTE_REFUSAL_MESSAGES.org_member_cap_reached,
  payer_unresolved: "This session's drive could not be found, so there is no one to bill for the run and nothing was started.",
  no_drive_access: 'You do not have access to run code in this drive.',
  insufficient_role: 'Running code requires edit access to this drive.',
  no_agent_access: 'This agent is not permitted to run code in this drive.',
  org_policy: "This organization doesn't allow cloud sandboxes.",
  no_machine: 'No machine is configured for this run.',
  session_runtime_exceeded:
    "This session's sandbox has been running continuously for too long. Wait for it to go idle, or switch to a different session.",
  credit_exhausted: 'Insufficient credits to run this machine.',
  concurrency_limit: TOO_MANY_RUNS_MESSAGE,
  // A different limit from `concurrency_limit`, and the distinction is the
  // whole point: that one clears on its own when a sibling run finishes, this
  // one does not clear until somebody ENDS a session. Telling an agent to
  // "wait and retry" for this one is telling it to spin forever.
  session_limit_reached:
    'The owner is at their plan limit for live agent sessions. Retrying will not help — an existing session has to be ended first.',
  empty_command: 'No command was provided.',
  command_too_large: 'The command is too large.',
  blocked_metadata_access: 'This command is blocked by policy.',
  github_over_bash:
    'The bash sandbox has no GitHub credentials. Use the dedicated git_*/gh_* tools for GitHub operations (e.g. git_clone, git_push, gh_pr_create) — they carry your connected GitHub auth.',
  path_escape: 'The path is invalid or escapes the sandbox root.',
  content_too_large: 'The file content is too large.',
  binary_content:
    'This file is not valid UTF-8 text, so it cannot be copied into a page as text — decoding it would silently replace the undecodable bytes. '
    + 'To put the file itself in the drive, copy it to a new FILE page (copy_content with to.kind "new_file_page"); to move it inside the sandbox, copy it to another sandbox file or use bash (cp/mv).',
  empty_source: 'The source file is empty, so nothing was copied — copying it would empty the destination rather than fill it.',
  target_is_directory:
    'The destination path is an existing directory, so nothing was copied there. Name the file itself (e.g. "exhibits/scan.pdf").',
  copy_budget_exhausted:
    'The server is already moving as many large files as it safely can, so nothing was copied. Wait a moment and retry.',
  copy_deadline_exceeded:
    'The copy did not finish in time and was stopped; nothing was written under the destination name. Retry, or copy a smaller file.',
  edit_no_match:
    'The oldString was not found in the file. Read the file and copy the exact text to replace. '
    + 'If you read a windowed page of a long file, the text you are targeting may be in a part you have not read yet.',
  edit_not_unique:
    'The oldString is not unique in the file. Add more surrounding context to pin the one you mean. '
    + 'The duplicate may be OUTSIDE the lines you read — readFile returns a window, but this match runs over the whole file, '
    + 'so read the rest before assuming replaceAll is safe: it would rewrite every occurrence, including ones you have not seen.',
  no_session:
    'This conversation has no session (workspace), so there is no sandbox to run in — it predates sessions. Start a new conversation to get one.',
  provision_failed: 'The selected environment could not start. Check its status and retry on the same machine when it is available.',
  connection_before_start: 'The connection failed before the operation started. Check whether the selected environment is online before retrying.',
  execution_uncertain: 'The operation did not return a result and may have run. Check the selected environment before deciding whether to repeat it.',
  execution_timeout: 'The operation exceeded its time limit and may have made changes. Check the selected environment before retrying.',
  output_limit: 'The operation exceeded the output limit and may have made changes. Check the selected environment before running another command.',
  execution_failed: 'Command execution failed or timed out.',
  not_found: 'File not found.',
  checkpoint_unsupported:
    'This environment cannot take a filesystem checkpoint, and a checkpoint is required before running commands here. '
    + 'Nothing was run — a destructive batch with no restore point is refused rather than attempted.',
  local_not_connected:
    'The local environment this session is bound to has no connected machine. '
    + 'Run `pagespace env connect` on that computer, then retry.',
  local_bind_denied:
    "The machine owner's policy does not allow you to run code on this local environment. "
    + 'Retrying will not help — the environment owner has to change its bind policy.',
  local_server_denied:
    'PageSpace refused to sign this request: the operation is not enabled in this local environment\'s server policy '
    + '(or the environment is revoked or paused). Retrying will not help — the machine\'s owner enables it on the environment\'s settings page.',
  local_approval_required:
    'This request needs the machine owner\'s approval in the chat before it runs. The machine has frozen the exact request under a challenge. '
    + 'Call request_env_approval with this challengeId and envId and STOP; when the owner answers, the outcome (and the command\'s output, if it ran) is returned as that tool\'s result. '
    + 'Do not retry the command and do not rephrase it — the owner approves exactly what was frozen.',
  local_machine_denied:
    "The person's own computer refused this request under its policy file (~/.pagespace/env-policy.json on that machine). "
    + 'Retrying will not help — tell the person what was refused and how to fix it.',
  account_relay_unavailable:
    'Scripts cannot use accounts in this environment (it needs python3 and a cloud sandbox), so nothing ran. Run it without accounts, or make the calls with http_request.',
  account_relay_protocol: 'The script broke the account relay protocol, so the run was stopped. Requests it already made are listed in accounts.',
  error: 'Code execution could not be completed.',
};

/**
 * The daemon deny words (`decideExecution`'s `ExecDenyReason`) that only the
 * machine's policy file can change. The rest are not policy refusals:
 * `server_denied` is the server's allow-set (the settings page),
 * `op_not_advertised` is a daemon too old for the op, `op_mismatch`/`malformed`
 * are a broken request, and `approval_*` belong to the approval flow.
 */
type MachinePolicyDenyReason = Extract<
  ExecDenyReason,
  'no_policy' | 'policy_deny' | 'principal_not_allowed' | 'machine_denied' | 'cwd_denied' | 'path_denied'
>;

/**
 * What to tell the person when their computer refused under its policy, keyed
 * by the deny word. Each names the field of the policy file that has to change,
 * because "it failed" sends them hunting in the wrong layer.
 */
const MACHINE_DENIAL_FIXES: Readonly<Record<MachinePolicyDenyReason, string>> = {
  no_policy:
    'That computer has no usable policy file (missing, unreadable, or rejected). Run `pagespace env policy` on it to see why, or re-run `pagespace env enroll`, then restart `pagespace env connect`.',
  policy_deny:
    'The policy file\'s "mode" is "deny", so it refuses everything. Change "mode" to "ask" or "allowlist" and restart `pagespace env connect`.',
  principal_not_allowed:
    'The policy file does not list this user in "principals". Run `pagespace env policy` on that computer to see it, then add the user id to "principals" (or re-run `pagespace env enroll`, which replaces a policy that does not name its owner) and restart `pagespace env connect`.',
  machine_denied:
    'The policy file does not pre-approve this kind of operation and its "mode" is not "ask". Add the operation to "ops", or set "mode" to "ask", and restart `pagespace env connect`.',
  cwd_denied:
    'The working directory is outside the folders the policy allows ("roots"). Use a relative path inside the allowed folder, or add the folder to "roots" and restart `pagespace env connect`.',
  path_denied:
    'The path is outside the folders the policy allows ("roots"). Use a relative path inside the allowed folder, or add the folder to "roots" and restart `pagespace env connect`.',
};

function isMachinePolicyDenyReason(reason: string): reason is MachinePolicyDenyReason {
  return Object.prototype.hasOwnProperty.call(MACHINE_DENIAL_FIXES, reason);
}

/**
 * The agent's answer when the MACHINE refused under its policy: the generic
 * sentence, the daemon's word, and the fix for that word. `null` for a word
 * the policy file does not decide (`too_many_files:…`, a write error,
 * `server_denied`, `approval_expired`, …).
 */
export function machineDenialMessage(reason: string): string | null {
  if (reason === DESKTOP_PERMISSION_DENIED) {
    return `The permissions saved in PageSpace Desktop blocked this operation. Machine reason: ${reason}. ${DESKTOP_PERMISSION_GUIDANCE} Ask the owner to review the permission before retrying.`;
  }
  if (!isMachinePolicyDenyReason(reason)) return null;
  return `${DENIAL_MESSAGES.local_machine_denied} Machine reason: ${reason}. ${MACHINE_DENIAL_FIXES[reason]}`;
}

/** The reason prefix the daemon answers with while a request waits for the owner's click (`ask_pending:<challengeId>`). */
export const ASK_PENDING_PREFIX = 'ask_pending:';

/** The challenge id inside a daemon's `ask_pending:<id>` refusal, or null for any other refusal. */
export function pendingChallengeIdOf(reason: string): string | null {
  if (!reason.startsWith(ASK_PENDING_PREFIX)) return null;
  const id = reason.slice(ASK_PENDING_PREFIX.length);
  return id.length > 0 ? id : null;
}

/**
 * How a LOCAL env's server-side refusal reaches the AGENT.
 *
 * Two of the six verdicts get a word of their own, and the split is the whole
 * point: `not_connected` is fixed by the requester in seconds
 * (`pagespace env connect` on their machine), while `bind_policy` can only be
 * fixed by the environment's OWNER, elsewhere, and retrying never helps. An
 * agent handed the same sentence for both debugs the wrong layer — and so does
 * the human reading its transcript.
 *
 * Everything else maps to `null`, meaning "keep the caller's generic
 * provisioning fault with its detail": `flag_disabled` and `substrate_unsupported`
 * are deployment facts the requester can do nothing about, `revoked` and
 * `not_local` describe a row rather than an action, and `code_exec_denied`
 * already carries `can-run-code`'s own cause.
 *
 * Lives here, next to `DENIAL_MESSAGES`, so the vocabulary and the copy cannot
 * drift apart, and so every entry point that surfaces a local refusal asks one
 * function.
 */
export function localRefusalToToolDenial(refusal: string | undefined): SandboxToolDenialReason | null {
  if (refusal === 'not_connected') return 'local_not_connected';
  if (refusal === 'bind_policy') return 'local_bind_denied';
  if (refusal === 'server_denied' || refusal === 'no_server_ops') return 'local_server_denied';
  return null;
}

function fail(
  reason: SandboxToolDenialReason,
): SandboxToolFailure {
  return { success: false, error: DENIAL_MESSAGES[reason], reason };
}

/**
 * How a LOCAL env's refusal that reached the runner as a thrown error becomes
 * the agent's answer. Three refusals, three fixes: the SERVER refused to sign
 * (`local_server_denied`, fixed on the settings page); the MACHINE is waiting
 * for its owner's click (`local_approval_required`, fixed by the owner in the
 * chat — the challenge id rides along so the agent can ask); the MACHINE
 * refused under its policy file (`local_machine_denied`, fixed in that file,
 * with the daemon's word and the field to change). Anything else is the generic
 * execution failure, with the machine's word appended when there is one.
 */
function localFailureFor(error: unknown): SandboxToolFailure {
  if (error instanceof LocalEnvServerDeniedError) return fail('local_server_denied');
  if (error instanceof LocalEnvGrantDeniedError) {
    const challengeId = pendingChallengeIdOf(error.reason);
    if (challengeId !== null) {
      return { success: false, reason: 'local_approval_required', error: `${DENIAL_MESSAGES.local_approval_required} challengeId: ${challengeId}`, challengeId, envId: error.envId };
    }
    // The daemon re-checks the server's allow-set too; that refusal is fixed on the settings page, same as the server's own.
    if (error.reason === 'server_denied') return fail('local_server_denied');
    const message = machineDenialMessage(error.reason);
    if (message !== null) return { success: false, reason: 'local_machine_denied', error: message };
    return { success: false, reason: 'execution_failed', error: `${DENIAL_MESSAGES.execution_failed} The computer reported: ${error.reason}` };
  }
  if (error instanceof SandboxCommandTimeoutError) return fail('execution_timeout');
  if (error instanceof SandboxOutputLimitError) return fail('output_limit');
  if (wasDisconnectedBeforeStart(error)) return fail('connection_before_start');
  return fail('execution_uncertain');
}

/** Whether a command had started and was stopped at its time or output limit, so its machine time is owed. */
export function wasCutOffWhileRunning(error: unknown): boolean {
  return error instanceof SandboxOutputLimitError || (error instanceof SandboxCommandTimeoutError && error.started);
}

/** The one mapping from a thrown command failure to the agent's answer, shared by the bash and git runners. */
export function reportOperationFailure(
  error: unknown,
  ctx: SandboxActorContext,
  deps: SandboxRunDeps,
  session: { sandbox: ExecutableSandbox; workspaceId: string },
): SandboxToolFailure {
  const failure = localFailureFor(error);
  if (failure.reason !== 'local_approval_required') {
    safeLogWarn(deps.logger, 'Sandbox operation failed', {
      reason: failure.reason,
      conversationId: ctx.conversationId,
      turnId: ctx.turnId,
      environmentId: ctx.environment?.id,
      workspaceId: session.workspaceId,
      sandboxId: session.sandbox.sandboxId,
    });
  }
  return failure;
}

function acquireRequest(ctx: SandboxActorContext): AcquireSandboxRequest {
  return {
    tenantId: ctx.tenantId,
    ...(ctx.conversationKind === 'global' && { conversationKind: ctx.conversationKind }),
    driveId: ctx.driveId,
    userId: ctx.userId,
    requestOrigin: ctx.requestOrigin,
    agentPageId: ctx.agentPageId,
    conversationId: ctx.conversationId,
    environment: ctx.environment,
  };
}

// Audit is forensic and fire-and-forget: a failing audit sink must never break
// the run (or the denial) it records.
async function safeAudit(
  deps: SandboxRunDeps,
  ctx: SandboxActorContext,
  fields: {
    profile?: string;
    code: string;
    exitCode: number | null;
    durationMs: number;
    anomaly?: CodeExecutionAnomaly;
  },
): Promise<void> {
  try {
    await deps.audit({
      userId: ctx.userId,
      actorEmail: ctx.actorEmail,
      actorDisplayName: ctx.actorDisplayName,
      driveId: ctx.driveId ?? null,
      conversationId: ctx.conversationId,
      requestOrigin: ctx.requestOrigin,
      agentPageId: ctx.agentPageId,
      aiProvider: ctx.aiProvider,
      aiModel: ctx.aiModel,
      timestamp: deps.now(),
      ...fields,
    });
  } catch {
    // Intentionally swallowed.
  }
}

// Best-effort, fire-and-forget: a failing/missing activity feed must never
// affect the bash tool's result — it is a visibility nicety, not a safety gate.
async function safeNotifyShellActivity(
  deps: SandboxRunDeps,
  input: ShellActivityNotification,
): Promise<void> {
  if (!deps.notifyShellActivity) return;
  try {
    await deps.notifyShellActivity(input);
  } catch {
    // Intentionally swallowed.
  }
}

// Map a denial from the lifecycle acquire onto the tool-facing reason set.
/**
 * Narrow a generic acquisition failure to the specific thing that went wrong,
 * when the acquirer said. A plan-ceiling refusal arrives as `provision_failed`
 * with the ceiling named in `cause`; without this it reached the agent as
 * "Could not provision a sandbox for this run" — indistinguishable from a
 * provider outage, and so retried on a limit that no amount of retrying moves.
 */
export function reasonFromAcquire(result: Extract<SandboxAcquireResult, { ok: false }>): SandboxToolDenialReason {
  if (result.reason === 'provision_failed' && result.cause === 'session_limit_reached') {
    return 'session_limit_reached';
  }
  return result.reason;
}

const anomalyForExit = (exitCode: number): CodeExecutionAnomaly | undefined => {
  if (exitCode === 0) return undefined;
  // 128 + SIGKILL(9): the sandbox SIGKILLs on the timeout cap.
  return exitCode === 137 ? 'timeout' : 'nonzero_exit';
};

export type MeteredResult<S> =
  | ({ success: true } & S)
  | { success: false; error: string; reason: SandboxToolDenialReason };

/**
 * Wraps a machine op with active-runtime metering (Terminal Epic 3). Places a
 * flat-estimate hold for the payer BEFORE `run` (which acquires the machine and
 * executes the op), then settles the hold to the real active-window cost
 * (wall-clock from just before `run` to just after it resolves) when the result
 * is SUCCESSFUL, or when `run` called `cutOff` because the command had started
 * and was stopped at its time or output limit: the machine worked until then.
 * Any other exit — a denial, a run that never started, a lost connection —
 * releases the hold without billing (mirrors the voice STT recipe's
 * `holdHandedOff` safety net). Skipped entirely (no hold, no charge) when `deps.billing` is
 * unset — an unmetered deployment behaves exactly as before this seam existed.
 *
 * Exported so every sandbox tool-op runner (bash, write, read, edit, git/gh)
 * shares this ONE metering path rather than a per-runner copy — git/gh's own
 * runner going years without billing wired in was exactly a duplicated-acquire
 * path silently drifting from this one (review finding, PR #2314 follow-up,
 * issue #2315).
 */
export async function withMachineBilling<S>(
  ctx: SandboxActorContext,
  deps: SandboxRunDeps,
  run: (cutOff: () => void) => Promise<MeteredResult<S>>,
): Promise<MeteredResult<S>> {
  let wasCutOff = false;
  const cutOff = () => {
    wasCutOff = true;
  };
  const billing = deps.billing;
  if (!billing) return run(cutOff);

  // Resolve the CALLER's session for billing attribution — a cheap session-row
  // read (no sandbox provisioning), so a credit-exhausted payer is denied
  // before any sandbox work happens: the same fail-fast property the old
  // surface-derived resolution had, now backed by the SESSION's own
  // driveId/ownerId instead of the caller's (client-influenceable) surface
  // drive/agent page — a session hosts MANY conversations, and its drive can
  // differ from the one the caller happens to be chatting from.
  //
  // See the three-outcome contract on `resolveBillingSession` above: `null`
  // is only safe when nothing could ever auto-provision here; `{ deny }`
  // fails the call closed rather than falling through to `run()`, whose own
  // independent resolution might still succeed against a session a
  // concurrent sibling call bound in the interim.
  const billingSession = deps.resolveBillingSession ? await deps.resolveBillingSession(ctx) : null;
  if (billingSession && 'deny' in billingSession) {
    safeLogError(deps.logger, 'Sandbox billing session could not be resolved', {
      reason: billingSession.deny,
      ...(billingSession.cause !== undefined ? { cause: describeCause(billingSession.cause) } : {}),
      userId: ctx.userId,
      driveId: ctx.driveId,
      conversationId: ctx.conversationId,
      turnId: ctx.turnId,
      environmentId: ctx.environment?.id,
    });
    return fail(billingSession.deny);
  }
  if (!billingSession || billingSession.ownComputer) return run(cutOff);

  const charge = await billing.resolveCharge({
    driveId: billingSession.driveId,
    ownerId: billingSession.ownerId,
    // The person whose turn runs this tool, not the session's owner: a drive session is shared.
    actorId: ctx.userId,
  });
  // WAL-9: a session whose drive cannot be resolved has no payer — refused, never billed to a person.
  if (charge === null) return fail('payer_unresolved');
  // WAL-9: an org drive's run is held on the org pool. A missing, paused or empty pool
  // refuses here, before any machine is touched, and names the org state — it never
  // falls back to holding on a person's wallet.
  const gate = await billing.gate({ charge });
  if (!gate.allowed) {
    return fail(computeRefusalOf(gate));
  }

  const holdId = gate.holdId;
  const startedAt = deps.now().getTime();
  let handedOff = false;
  try {
    const result = await run(cutOff);
    if (result.success || wasCutOff) {
      const activeSeconds = Math.max(0, (deps.now().getTime() - startedAt) / 1000);
      const settle = await billing.trackUsage({
        charge,
        holdId,
        activeSeconds,
        // Purely descriptive (which agent page this run was for) — never the
        // payer source, which is resolved from the session above.
        pageId: ctx.agentPageId,
        driveId: billingSession.driveId ?? undefined,
        workspaceId: billingSession.workspaceId,
      });
      // The hand-off is what the settle ACHIEVED, not what it was asked to do. A
      // settle that persisted owns the reservation from here (the credit pipeline
      // deletes it inside the decrement, or the backfill cron settles the row and
      // the hold expires on its TTL). A settle that did not persist wrote nothing
      // and owns nothing, so the `finally` below returns the reservation instead of
      // leaving it to suppress the payer's spendable balance for its whole TTL.
      // Idempotent either way: releasing an already-deleted hold deletes zero rows.
      //
      // A one-shot run has no window to reopen — there is no next tick for a
      // finished command — so the lost charge is reported by the seam's own ERROR
      // log and not retried here.
      handedOff = settle.persisted;
    }
    return result;
  } finally {
    if (holdId && !handedOff) void billing.releaseHold(holdId).catch(() => {});
  }
}

/**
 * Shared preamble: enforce quota and acquire a live, authorized executable
 * sandbox. Returns the handle plus a `release` thunk the caller MUST invoke in
 * `finally`, or a denial (with the slot already released). The kill-switch and
 * any op-specific policy (command / path) are checked by the caller BEFORE this,
 * so a policy-blocked op never reaches quota or provisioning.
 *
 * Exported for the same reason as `withMachineBilling`: every sandbox-op
 * runner acquires through this ONE path, never a local copy.
 */
export async function openSession(
  ctx: SandboxActorContext,
  deps: SandboxRunDeps,
): Promise<
  | { ok: true; sandbox: ExecutableSandbox; workspaceId: string; release: () => void; pageId?: string }
  | { ok: false; reason: SandboxToolDenialReason }
> {
  if (!deps.quota.acquireSlot({ userId: ctx.userId, tier: ctx.tier, homeEnv: ctx.homeEnvId !== undefined })) {
    safeLogWarn(deps.logger, 'Sandbox access denied', { reason: 'concurrency_limit', conversationId: ctx.conversationId, turnId: ctx.turnId });
    return { ok: false, reason: 'concurrency_limit' };
  }

  const correlation = {
    conversationId: ctx.conversationId,
    turnId: ctx.turnId,
    environmentId: ctx.environment?.id,
  };
  const acquired = await deps.acquireSandbox(acquireRequest(ctx)).catch(() => ({
    ok: false as const,
    reason: 'provision_failed' as const,
    cause: 'acquire_threw',
  }));
  if (!acquired.ok) {
    deps.quota.releaseSlot({ userId: ctx.userId });
    const context = {
      ...correlation,
      reason: acquired.reason,
      ...(acquired.cause !== undefined ? { cause: describeCause(acquired.cause) } : {}),
      driveId: ctx.driveId,
      requestOrigin: ctx.requestOrigin,
    };
    if (AUTHZ_DENY_REASONS.has(acquired.reason)) {
      safeLogWarn(deps.logger, 'Sandbox access denied', context);
    } else {
      safeLogError(deps.logger, 'Sandbox acquisition failed', context);
    }
    return { ok: false, reason: reasonFromAcquire(acquired) };
  }

  let sandbox: ExecutableSandbox | null;
  try {
    sandbox = await deps.reconnect(acquired.sandboxId, {
      ...(ctx.conversationKind === 'global' && { assistant: true }),
      userId: ctx.userId,
      workspaceId: acquired.workspaceId,
      conversationId: ctx.conversationId,
    });
  } catch {
    sandbox = null;
  }
  if (!sandbox) {
    deps.quota.releaseSlot({ userId: ctx.userId });
    safeLogError(deps.logger, 'Sandbox connection failed before execution', {
      ...correlation, reason: 'connection_before_start', sandboxId: acquired.sandboxId, workspaceId: acquired.workspaceId,
    });
    return { ok: false, reason: 'connection_before_start' };
  }
  return {
    ok: true,
    sandbox,
    workspaceId: acquired.workspaceId,
    release: () => {
      deps.quota.releaseSlot({ userId: ctx.userId });
      // Opportunistic, throttled, best-effort storage measurement. Fired from
      // `release` — which the runners call in `finally` AFTER the op — so it
      // observes any bytes the op just wrote (measuring in openSession, before
      // the op, would persist the pre-write footprint and let the throttle
      // suppress the post-write one) and runs sequentially after the op rather
      // than contending with it. Never blocks or fails the op.
      // Keyed by the SESSION id the acquire resolved — the sandbox whose
      // bytes these are belongs to the session (not the agent page, and not
      // the conversation: both are different namespaces, and each has
      // silently excluded a class of sessions from measurement before).
      if (deps.measureStorage) {
        const workspaceId = acquired.workspaceId;
        void deps.measureStorage({ sandbox, workspaceId }).catch((error) => {
          safeLogWarn(deps.logger, 'Opportunistic storage measurement failed', {
            workspaceId,
            error: error instanceof Error ? error.message : String(error),
          });
        });
      }
    },
    pageId: acquired.pageId,
  };
}

/**
 * Wall-clock cap on the checkpoint SDK call, so a stalled checkpoint can never
 * violate `maybeCheckpointBeforeBatch`'s fail-open guarantee below (P2 review
 * finding, PR #2025: without this, an `await` on a hung checkpoint stream
 * never reaches the `catch`, so the bash command never starts and the
 * quota/billing slot stays held until the outer request times out — the
 * opposite of "never block agent work on checkpoint availability"). Generous
 * relative to the platform's documented ~300ms COW checkpoint time, but far
 * short of a bash command's own timeout (`SANDBOX_TIMEOUT_MS`, 120s) so a
 * hang can't eat meaningfully into the user's command budget. This bounds the
 * PROMISE from the caller's perspective regardless of what `deps.checkpoint`
 * happens to be wired to; the production Sprites driver (`sprites.ts`)
 * additionally bounds and cleans up the underlying stream itself.
 */
export const CHECKPOINT_TIMEOUT_MS = 10_000;

function withCheckpointTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Checkpoint timed out after ${ms}ms`)), ms);
    p.then(
      (value) => { clearTimeout(timer); resolve(value); },
      (error) => { clearTimeout(timer); reject(error); },
    );
  });
}

/**
 * Best-effort, fail-open pre-batch checkpoint: if `deps.checkpoint` is wired,
 * the flag is on, and the pure `shouldCheckpoint` policy says this turn hasn't
 * been checkpointed yet, snapshot the sandbox's filesystem BEFORE the bash
 * batch executes (never after — the whole point is a state to restore TO).
 *
 * A missing `ctx.turnId` skips checkpointing outright rather than guessing at
 * a turn boundary. Any failure (state read, a timeout, the checkpoint SDK
 * call itself) is logged and swallowed — this must never block or fail the
 * caller's batch on checkpoint availability (bounded by
 * `CHECKPOINT_TIMEOUT_MS` above). On success the bookkeeping is recorded so a
 * later batch in the SAME turn does not re-checkpoint; on failure nothing is
 * recorded, so a later batch in the same turn gets another attempt.
 *
 * The actual attempt is wrapped in `coalesceCheckpointAttempt` so concurrent
 * tool calls in one turn (the AI SDK can execute several bash calls from one
 * agent step in parallel) share a single checkpoint instead of each
 * independently passing the synchronous `shouldCheckpoint` check and racing
 * to create their own — see that function's doc for why this closes the race
 * regardless of exact timing between callers.
 */
/**
 * Whether the destructive batch may proceed. `ok: false` means NOTHING ran and
 * the caller must refuse with the named reason — never swallow it.
 */
type CheckpointGateVerdict = { ok: true } | { ok: false; reason: 'checkpoint_unsupported' };

async function maybeCheckpointBeforeBatch({
  ctx,
  deps,
  sandbox,
}: {
  ctx: SandboxActorContext;
  deps: SandboxRunDeps;
  sandbox: ExecutableSandbox;
}): Promise<CheckpointGateVerdict> {
  const checkpoint = deps.checkpoint;
  if (!checkpoint || !ctx.turnId) return { ok: true };
  const turnId = ctx.turnId;

  try {
    const state = checkpoint.getState(sandbox.sandboxId);
    if (
      !shouldCheckpoint({
        flagEnabled: checkpoint.isEnabled(),
        turnId,
        lastCheckpointTurnId: state.lastCheckpointTurnId,
      })
    ) {
      return { ok: true };
    }
    // INVARIANT 12, and the one place fail-open flips to fail-closed. Above
    // this line the policy has just said this batch NEEDS a restore point; a
    // substrate that advertises it cannot make one is therefore refused, not
    // silently run unprotected. The check sits AFTER `shouldCheckpoint` on
    // purpose: when the policy wants no checkpoint at all (flag off, or one
    // already taken this turn) there is nothing to be unprotected about, and
    // refusing there would lock a local environment out of every batch for a
    // reason unrelated to safety.
    if (sandbox.capabilities?.checkpoint === false) {
      safeLogWarn(deps.logger, 'Pre-agent checkpoint unsupported on this substrate — refusing the batch', {
        sandboxId: sandbox.sandboxId,
        turnId,
      });
      return { ok: false, reason: 'checkpoint_unsupported' };
    }
    await coalesceCheckpointAttempt(sandbox.sandboxId, async () => {
      await withCheckpointTimeout(
        checkpoint.createCheckpoint({ sandbox, comment: checkpointComment(turnId) }),
        CHECKPOINT_TIMEOUT_MS,
      );
      checkpoint.recordCheckpoint(sandbox.sandboxId, { lastCheckpointAt: deps.now(), lastCheckpointTurnId: turnId });
    });
  } catch (error) {
    // The SECOND net, independent of the advertised capability: a substrate
    // whose `createCheckpoint` says "unsupported" is refused even if it never
    // declared a capability at all. Every OTHER failure keeps the documented
    // fail-open behavior — a Sprite whose checkpoint call errored or timed out
    // is still a sandbox with a restore path, and blocking agent work on
    // checkpoint availability is what the timeout above exists to prevent.
    if (error instanceof LocalEnvUnsupportedError) {
      safeLogWarn(deps.logger, 'Pre-agent checkpoint unsupported on this substrate — refusing the batch', {
        sandboxId: sandbox.sandboxId,
        turnId,
        error: error.message,
      });
      return { ok: false, reason: 'checkpoint_unsupported' };
    }
    safeLogWarn(deps.logger, 'Pre-agent checkpoint failed (proceeding without one)', {
      sandboxId: sandbox.sandboxId,
      turnId,
      error: error instanceof Error ? error.message : String(error),
    });
  }
  return { ok: true };
}

export async function runBashInSandbox({
  command,
  cwd,
  timeoutMs,
  ctx,
  deps,
  relay,
}: {
  command: string;
  cwd?: string;
  /** Opt-in override for long-running commands (e.g. `bun install`), clamped to `SANDBOX_MAX_TIMEOUT_MS`. Defaults to `SANDBOX_TIMEOUT_MS`. */
  timeoutMs?: number;
  ctx: SandboxActorContext;
  deps: SandboxRunDeps;
  /** Run under the account relay (ADR 0012). The caller has already admitted it (`decideRelayAdmission`). */
  relay?: BashAccountRelay;
}): Promise<BashToolResult> {
  if (!deps.isEnabled()) return fail('kill_switch_off');

  const commandPolicy = evaluateCommandPolicy({ command });
  if (!commandPolicy.ok) {
    await safeAudit(deps, ctx, {
      code: command,
      exitCode: null,
      durationMs: 0,
      anomaly: 'blocked_command',
    });
    return fail(commandPolicy.reason);
  }

  // A provided working directory must also stay inside the sandbox root. A blocked
  // cwd escape is audited as an anomaly — like writeFile/readFile path escapes —
  // so an attempted sandbox break on the bash path is never silently dropped.
  let resolvedCwd: string = SANDBOX_ROOT;
  if (cwd !== undefined) {
    const candidate = resolveSandboxPath(cwd);
    if (!candidate) {
      await safeAudit(deps, ctx, {
        code: `bash cwd ${cwd}`,
        exitCode: null,
        durationMs: 0,
        anomaly: 'blocked_command',
      });
      return fail('path_escape');
    }
    resolvedCwd = candidate;
  }

  return withMachineBilling<{
    stdout: string;
    stderr: string;
    exitCode: number;
    truncated: boolean;
  }>(ctx, deps, async (cutOff) => {
  const session = await openSession(ctx, deps);
  if (!session.ok) return fail(session.reason);

  try {
    // INSIDE the try, so the `finally` below releases the code-execution slot
    // on this refusal exactly as it does on every other exit. Returning between
    // `openSession` and this block would leak the slot for the life of the
    // process — invisibly, since nothing downstream fails: the semaphore just
    // fills up and eventually stops code execution for that user on EVERY
    // substrate, not only the local one that was refused.
    const checkpointed = await maybeCheckpointBeforeBatch({ ctx, deps, sandbox: session.sandbox });
    if (!checkpointed.ok) return fail(checkpointed.reason);

    const effectiveTimeoutMs = Math.min(Math.max(timeoutMs ?? SANDBOX_TIMEOUT_MS, 1), SANDBOX_MAX_TIMEOUT_MS);
    if (relay !== undefined) {
      return await runRelayedBash({ command, cwd: resolvedCwd, timeoutMs: effectiveTimeoutMs, ctx, deps, session, relay, cutOff });
    }

    const startedAt = deps.now();
    let run: SandboxRunResult;
    try {
      run = await session.sandbox.runCommand({
        cmd: 'sh',
        args: ['-c', command],
        cwd: resolvedCwd,
        env: deps.buildEnv(),
        timeoutMs: effectiveTimeoutMs,
        maxBytes: SANDBOX_MAX_OUTPUT_BYTES,
      });
    } catch (error) {
      if (wasCutOffWhileRunning(error)) cutOff();
      const durationMs = deps.now().getTime() - startedAt.getTime();
      await safeAudit(deps, ctx, {
        code: command,
        exitCode: null,
        durationMs,
        anomaly: 'timeout',
      });
      // The server refused to SIGN (GA wave 1): typed all the way to the
      // agent, because "PageSpace's policy for this machine excludes this"
      // and "the command died" have different owners and different fixes.
      return reportOperationFailure(error, ctx, deps, session);
    }

    const durationMs = deps.now().getTime() - startedAt.getTime();
    // Injection seam (fail-open): screen untrusted stdout AND stderr BEFORE
    // truncation so the annotation marker lands at the head and survives the byte
    // cap. stderr is screened too — injected instructions can be written there just
    // as easily as stdout. The screen owns its own fail-open behavior; never blocks.
    const screenedStdout = deps.screenOutput ? await deps.screenOutput(run.stdout) : run.stdout;
    const screenedStderr = deps.screenOutput ? await deps.screenOutput(run.stderr) : run.stderr;
    const stdout = truncateToBytes({ text: screenedStdout, maxBytes: SANDBOX_MAX_OUTPUT_BYTES });
    const stderr = truncateToBytes({ text: screenedStderr, maxBytes: SANDBOX_MAX_OUTPUT_BYTES });
    await safeAudit(deps, ctx, {
      code: command,
      exitCode: run.exitCode,
      durationMs,
      anomaly: anomalyForExit(run.exitCode),
    });
    // Keyed by the SESSION id the acquire resolved: the sandbox this ran in
    // belongs to the session — not the agent page, and not the conversation
    // (a different id namespace; addressing the feed by it pointed every
    // notification at a session that does not exist).
    {
      // Fire-and-forget: this is a visibility nicety over a network hop to
      // another service, not a safety gate. Awaiting it would tie every
      // successful bash call's latency to the activity feed's availability (up
      // to its own request timeout) for no benefit — the tool result below does
      // not depend on it. safeNotifyShellActivity already swallows its own
      // errors, so this can never surface as an unhandled rejection.
      void safeNotifyShellActivity(deps, {
        workspaceId: session.workspaceId,
        command,
        output: [stdout.text, stderr.text].filter((text) => text.length > 0).join('\n'),
        exitCode: run.exitCode,
        // No display name is set for a plain email fallback — a raw email
        // address is PII and this feed is visible to everyone watching a shell
        // of this session, not just the acting user.
        agentLabel: ctx.actorDisplayName ?? 'AI agent',
      });
    }
    return {
      success: true,
      stdout: stdout.text,
      stderr: stderr.text,
      exitCode: run.exitCode,
      truncated: stdout.truncated || stderr.truncated,
    };
  } finally {
    session.release();
  }
  });
}

/**
 * The relayed half of `runBashInSandbox` (ADR 0012): the command runs under the
 * guest stub on the sandbox's duplex exec, and every request the script makes
 * is answered by `relay.forward`. Output is screened and capped exactly like
 * the batch path; the result adds a body-free summary of the requests, on
 * failure too, because a request the plane already sent is a fact the agent
 * must not lose. A substrate without a duplex exec refuses; nothing weaker is
 * tried.
 */
async function runRelayedBash({
  command,
  cwd,
  timeoutMs,
  ctx,
  deps,
  session,
  relay,
  cutOff,
}: {
  command: string;
  cwd: string;
  timeoutMs: number;
  ctx: SandboxActorContext;
  deps: SandboxRunDeps;
  session: { sandbox: ExecutableSandbox; workspaceId: string };
  relay: BashAccountRelay;
  /** Called when the run started and was stopped at its time limit (see `withMachineBilling`). */
  cutOff: () => void;
}): Promise<BashToolResult> {
  if (session.sandbox.openDuplexExec === undefined) return fail('account_relay_unavailable');
  const launch = relayLaunch(command);
  const startedAt = deps.now();
  let relayed: RelaySessionResult;
  let started: boolean;
  try {
    const exec = session.sandbox.openDuplexExec({ cmd: launch.cmd, args: launch.args, cwd, env: deps.buildEnv(), timeoutMs });
    relayed = await runRelaySession({ exec, declaredAccountIds: relay.accountIds, forward: relay.forward, timeoutMs, maxOutputBytes: SANDBOX_MAX_OUTPUT_BYTES });
    // A driver that cannot tell is judged by the guest, which speaks only once the script is under way.
    started = exec.started?.() ?? !relayed.relayNeverStarted;
  } catch (error) {
    await safeAudit(deps, ctx, { profile: 'account-relay', code: command, exitCode: null, durationMs: deps.now().getTime() - startedAt.getTime(), anomaly: 'timeout' });
    return reportOperationFailure(error, ctx, deps, session);
  }
  const durationMs = deps.now().getTime() - startedAt.getTime();
  const accounts = summarizeRelayRun(relayed.requests);
  const auditCode = `${command}\n# account relay: ${JSON.stringify(accounts.byAccount)}`;
  if (relayed.outcome !== 'exited' || relayed.exitCode === null) {
    if (relayed.outcome === 'timeout' && started) cutOff();
    const reason: SandboxToolDenialReason =
      relayed.outcome === 'timeout' ? 'execution_timeout' : relayed.outcome === 'protocol_violation' ? 'account_relay_protocol' : 'execution_uncertain';
    await safeAudit(deps, ctx, { profile: 'account-relay', code: auditCode, exitCode: null, durationMs, anomaly: 'timeout' });
    return { ...fail(reason), accounts };
  }
  if (relayed.relayNeverStarted) {
    await safeAudit(deps, ctx, { profile: 'account-relay', code: auditCode, exitCode: relayed.exitCode, durationMs, anomaly: anomalyForExit(relayed.exitCode) });
    return { ...fail('account_relay_unavailable'), accounts };
  }
  const screenedStdout = deps.screenOutput ? await deps.screenOutput(relayed.stdout) : relayed.stdout;
  const screenedStderr = deps.screenOutput ? await deps.screenOutput(relayed.stderr) : relayed.stderr;
  const stdout = truncateToBytes({ text: screenedStdout, maxBytes: SANDBOX_MAX_OUTPUT_BYTES });
  const stderr = truncateToBytes({ text: screenedStderr, maxBytes: SANDBOX_MAX_OUTPUT_BYTES });
  await safeAudit(deps, ctx, { profile: 'account-relay', code: auditCode, exitCode: relayed.exitCode, durationMs, anomaly: anomalyForExit(relayed.exitCode) });
  void safeNotifyShellActivity(deps, {
    workspaceId: session.workspaceId,
    command,
    output: [stdout.text, stderr.text].filter((text) => text.length > 0).join('\n'),
    exitCode: relayed.exitCode,
    agentLabel: ctx.actorDisplayName ?? 'AI agent',
  });
  return {
    success: true,
    stdout: stdout.text,
    stderr: stderr.text,
    exitCode: relayed.exitCode,
    truncated: relayed.truncated || stdout.truncated || stderr.truncated,
    accounts,
  };
}

/** Shell: print file "$1" as base64, unless it is missing or over "$2" bytes. A folder it may not look into is an error, not a missing file. */
const READ_SMALL_FILE =
  `d=$(dirname -- "$1"); [ ! -d "$d" ] || [ -x "$d" ] || exit 1; [ -e "$1" ] || exit ${EXIT_NOT_FOUND}; [ -f "$1" ] || exit 1; ` +
  `size=$(${sizeProbe('$1')}) || exit 1; [ "$size" -le "$2" ] || exit ${EXIT_TOO_LARGE}; base64 < "$1"`;

/**
 * Whether these are files on a person's own computer. What is around a change
 * there is theirs, so it is never kept for the others in the conversation.
 * Only a local environment's handle says it cannot stream.
 */
const isConnectedComputer = (sandbox: ExecutableSandbox): boolean => sandbox.capabilities?.stream === false;

/** What a person's card may keep of a change: the diff, or for a file that holds secrets only its counts. */
function describeChange(path: string, before: string, after: string): Pick<FileChange, 'diff' | 'changes'> {
  return holdsSecrets(path, before, after) ? { changes: countFileChanges(before, after) } : { diff: computeFileDiff(before, after) };
}

/**
 * What a write is about to replace, so its card can show the change. It must
 * be read before the write, so it is bounded: OVERWRITE_READ_TIMEOUT_MS in all,
 * and never more than MAX_WRITE_BYTES in memory, whatever the file's size. Any
 * failure only leaves the card without a diff. Never asked of a connected
 * computer, where a read is a request of its own that its owner may be prompted
 * to approve.
 */
async function describeOverwrite(sandbox: ExecutableSandbox, resolved: string, content: string): Promise<FileChange> {
  if (isConnectedComputer(sandbox)) return {};
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const read = runCopyHelper(sandbox, READ_SMALL_FILE, [resolved, String(MAX_WRITE_BYTES)], OVERWRITE_READ_TIMEOUT_MS, MAX_WRITE_BYTES * 2);
    const tooSlow = new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), OVERWRITE_READ_TIMEOUT_MS); });
    const previous = await Promise.race([read, tooSlow]);
    if (previous === null) return {};
    if (previous.exitCode === EXIT_NOT_FOUND) return { created: true };
    if (previous.exitCode === EXIT_TOO_LARGE) return { created: false };
    if (previous.exitCode !== 0) return {};
    const file = classifySandboxFile(Buffer.from(previous.stdout, 'base64'));
    if (file.kind !== 'text') return { created: false };
    return { created: false, ...describeChange(resolved, file.text, content) };
  } catch {
    return {};
  } finally {
    clearTimeout(timer);
  }
}

export async function writeSandboxFile({
  path,
  content,
  forCard = false,
  ctx,
  deps,
}: {
  path: string;
  content: string;
  /** The result is drawn as a card: also describe what the write changed. */
  forCard?: boolean;
  ctx: SandboxActorContext;
  deps: SandboxRunDeps;
}): Promise<WriteFileToolResult> {
  if (!deps.isEnabled()) return fail('kill_switch_off');

  const resolved = resolveSandboxPath(path);
  if (!resolved) {
    await safeAudit(deps, ctx, {
      code: `writeFile ${path}`,
      exitCode: null,
      durationMs: 0,
      anomaly: 'blocked_command',
    });
    return fail('path_escape');
  }
  const bytes = Buffer.byteLength(content, 'utf8');
  if (bytes > MAX_WRITE_BYTES) return fail('content_too_large');

  return withMachineBilling<Omit<Extract<WriteFileToolResult, { success: true }>, 'success'>>(ctx, deps, async () => {
  const session = await openSession(ctx, deps);
  if (!session.ok) return fail(session.reason);

  try {
    const change = forCard ? await describeOverwrite(session.sandbox, resolved, content) : {};
    const startedAt = deps.now();
    try {
      await session.sandbox.writeFiles([{ path: resolved, content }]);
    } catch (error) {
      const durationMs = deps.now().getTime() - startedAt.getTime();
      await safeAudit(deps, ctx, {
        code: `writeFile ${path}`,
        exitCode: null,
        durationMs,
        anomaly: 'nonzero_exit',
      });
      return reportOperationFailure(error, ctx, deps, session);
    }
    const durationMs = deps.now().getTime() - startedAt.getTime();
    await safeAudit(deps, ctx, {
      code: `writeFile ${path} (${bytes} bytes)`,
      exitCode: 0,
      durationMs,
    });
    return { success: true, path, bytesWritten: bytes, ...change };
  } finally {
    session.release();
  }
  });
}

/**
 * Thousands separators without `toLocaleString()`, which depends on the process
 * locale — the notice text is asserted in tests and read by a model, so it must
 * not vary with the environment.
 */
function withThousands(n: number): string {
  return n.toString().replace(/\B(?=(\d{3})+(?!\d))/g, ',');
}

/**
 * The sentence a partial read MUST carry.
 *
 * `truncated: true` alone was the whole signal before, and it is not one a model
 * acts on: it is a boolean in a JSON blob next to the content it contradicts.
 * The notice rides INSIDE the payload for the same reason `shell-io.ts` frames
 * its cold/unreachable answers there — so truncation cannot be mistaken for the
 * file simply ending, and so the caller is told the exact next call.
 *
 * The editFile clause is the load-bearing one. `applyEdit` counts occurrences
 * across the ENTIRE file while this read shows a window, so an anchor that looks
 * unique here can collide with a line the caller never saw; without this warning
 * the natural recovery from `edit_not_unique` is `replaceAll: true`, which edits
 * the invisible region.
 */
export function buildReadTruncationNotice({
  path,
  window,
}: {
  path: string;
  window: {
    firstLine: number;
    lastLine: number;
    totalLines: number;
    bytesCapped: boolean;
    lineElided: boolean;
  };
}): string {
  const { firstLine, lastLine, totalLines, bytesCapped, lineElided } = window;
  const total = withThousands(totalLines);

  // Appended to EVERY variant: whichever way a read came back partial, the next
  // thing the caller usually does is an edit.
  const editWarning =
    ' Note that editFile matches oldString against the ENTIRE file, including lines not shown here —' +
    ' if an edit reports "not unique", the duplicate may be outside this window,' +
    ' so read more rather than reaching for replaceAll.';
  const elisionNote = lineElided
    ? ` Lines longer than ${withThousands(MAX_LINE_BYTES)} bytes are shown clipped, marked "${LINE_ELISION_MARKER.trim()}" —` +
      ' their full text is not here, so do not build an editFile anchor from a clipped line.'
    : '';

  // Overshot the file entirely — say where it actually ends, and do NOT also
  // claim "this is not the whole file"; nothing was returned to be partial.
  if (lastLine < firstLine) {
    return (
      `[No lines returned: offset ${firstLine} is past the end of ${path}, which has ${total} line${totalLines === 1 ? '' : 's'}.` +
      ` Re-read with a smaller offset.${editWarning}]`
    );
  }

  const shown = `Showing lines ${firstLine}-${lastLine} of ${total}`;
  const remaining = totalLines - lastLine;

  if (remaining > 0) {
    // `lastLine` is where the returned content genuinely ends — the byte budget
    // is applied per line during selection, never to the joined text after —
    // so this offset resumes exactly where this window stopped, with no gap.
    const why = bytesCapped
      ? ' This window was cut short by the output size limit rather than by the line count, so it is shorter than requested.'
      : '';
    return (
      `[${shown}. This is NOT the whole file — ${withThousands(remaining)} line${remaining === 1 ? '' : 's'} below this window` +
      ` ${remaining === 1 ? 'is' : 'are'} not shown. Continue with readFile({ path: "${path}", offset: ${lastLine + 1} }).` +
      `${why}${elisionNote}${editWarning}]`
    );
  }

  // Every line present and the window started at the top. What made this
  // partial is either per-line clipping, or — new case — the size limit
  // trimming the very tail of the file (e.g. dropping the restored trailing
  // newline so the response does not exceed the budget by one byte). Neither
  // implies the other, so both get their own clause rather than the
  // lineElided wording covering a cap it did not cause.
  if (firstLine === 1) {
    const capNote = bytesCapped
      ? ' The output size limit trimmed the very end of the file (e.g. its trailing newline) to stay within budget.'
      : '';
    return lineElided
      ? `[${shown} — every line of the file is here, but at least one was too long to show in full.${capNote}${elisionNote}${editWarning}]`
      : `[${shown} — every line of the file is here.${capNote}${editWarning}]`;
  }

  // Reached the last line, but started past line 1: the tail is complete, the
  // head is missing. Saying "NOT the whole file" here would be misleading about
  // which end is absent.
  return (
    `[${shown} — this window reaches the end of the file, but lines 1-${firstLine - 1} are not shown.` +
    `${elisionNote}${editWarning}]`
  );
}

const UTF16_NOTE =
  'This file is UTF-16 and was decoded for you. editFile works on UTF-8 only: convert the file to UTF-8 first (for example with iconv).';

export async function readSandboxFile({
  path,
  offset,
  limit,
  images = { show: false, why: 'Images cannot be shown here.' },
  ctx,
  deps,
}: {
  path: string;
  /** 1-based first line to return. Omit for the start of the file. */
  offset?: number;
  /** How many lines to return. Omit for DEFAULT_READ_LINES. */
  limit?: number;
  /** Whether the caller's model can be shown an image file. Omit for no. */
  images?: ImageDelivery;
  ctx: SandboxActorContext;
  deps: SandboxRunDeps;
}): Promise<ReadFileToolResult> {
  if (!deps.isEnabled()) return fail('kill_switch_off');

  const resolved = resolveSandboxPath(path);
  if (!resolved) {
    await safeAudit(deps, ctx, {
      code: `readFile ${path}`,
      exitCode: null,
      durationMs: 0,
      anomaly: 'blocked_command',
    });
    return fail('path_escape');
  }

  return withMachineBilling<Extract<ReadFileToolResult, { success: true }>>(ctx, deps, async () => {
  const session = await openSession(ctx, deps);
  if (!session.ok) return fail(session.reason);

  try {
    const startedAt = deps.now();
    let buffer: Buffer | null;
    try {
      // NOTE (host-memory bound): the driver's fs read materializes the whole
      // file before we apply `truncateToBytes`, so the file's size — bounded by
      // the per-sprite storage cap, not by `maxOutputBytes` — is what reaches host
      // memory here. A true read-side host-memory cap needs a bounded/streamed
      // read at the SDK boundary (the `@fly/sprites` RC fs API exposes neither
      // stat nor a ranged/streamed read); enforcing it is tracked as an
      // enablement-gate hardening item before the feature is flagged on.
      buffer = await session.sandbox.readFileToBuffer({ path: resolved });
    } catch (error) {
      const durationMs = deps.now().getTime() - startedAt.getTime();
      await safeAudit(deps, ctx, {
        code: `readFile ${path}`,
        exitCode: null,
        durationMs,
        anomaly: 'nonzero_exit',
      });
      return reportOperationFailure(error, ctx, deps, session);
    }
    const durationMs = deps.now().getTime() - startedAt.getTime();
    if (buffer === null) {
      await safeAudit(deps, ctx, {
        code: `readFile ${path}`,
        exitCode: 1,
        durationMs,
        anomaly: 'nonzero_exit',
      });
      return fail('not_found');
    }
    const file = classifySandboxFile(buffer);
    const sizeBytes = buffer.byteLength;
    if (file.kind === 'binary') {
      await safeAudit(deps, ctx, { code: `readFile ${path} (binary)`, exitCode: 1, durationMs });
      return {
        success: false,
        reason: 'binary_content',
        error: `${path} is not text: ${file.fileType}, ${formatFileSize(sizeBytes)}. Its content was not returned. ${file.advice}`,
        fileType: file.fileType,
        sizeBytes,
      };
    }
    if (file.kind === 'image') {
      await safeAudit(deps, ctx, { code: `readFile ${path} (image)`, exitCode: 0, durationMs });
      const refusal = imageLimitRefusal(file, sizeBytes) ?? (images.show ? null : images.why);
      const what = `${path} is an image (${file.mediaType}, ${file.width}x${file.height} px, ${formatFileSize(sizeBytes)}).`;
      const image = {
        success: true, type: 'sandbox_image', path, mediaType: file.mediaType, width: file.width, height: file.height, sizeBytes,
      } as const;
      return refusal === null
        ? { ...image, message: what, imageBase64: buffer.toString('base64') }
        : { ...image, message: `${what} It was not shown: ${refusal}`, imageOmitted: true };
    }
    // Injection seam (fail-open): screen untrusted file content before truncation.
    const screenedContent = deps.screenOutput ? await deps.screenOutput(file.text) : file.text;
    const originalBytes = file.encoding === 'utf-8' ? Buffer.byteLength(screenedContent, 'utf8') : sizeBytes;

    // Both caps are applied INSIDE the windowing, so `window.lastLine` always
    // describes the line the returned content actually ends on. Capping the
    // joined text afterwards instead would cut mid-window while lastLine still
    // named the requested end, and the notice would then send the caller to an
    // offset well past the content, silently skipping everything in between.
    const window = selectLineWindow({
      text: screenedContent,
      offset,
      limit: limit ?? DEFAULT_READ_LINES,
      maxBytes: SANDBOX_MAX_OUTPUT_BYTES,
      maxLineBytes: MAX_LINE_BYTES,
    });
    const text = window.text;
    // `bytesCapped` alone (windowed/lineElided both false) is a real, if rare,
    // case: a full-file read whose content exactly fills maxBytes drops the
    // restored trailing newline to stay inside the cap (`selectLineWindow`),
    // which returns `reachesEnd: true` — so `windowed` reads false even though
    // one byte of the file was left out. Missing it here meant the response
    // reported `truncated: false` and skipped the notice for a read that was,
    // in fact, incomplete.
    const truncated = window.windowed || window.lineElided || window.bytesCapped;
    await safeAudit(deps, ctx, {
      code: `readFile ${path}`,
      exitCode: 0,
      durationMs,
    });
    return {
      success: true,
      path,
      content: text,
      truncated,
      firstLine: window.firstLine,
      lastLine: window.lastLine,
      totalLines: window.totalLines,
      originalBytes,
      ...(truncated
        ? { notice: buildReadTruncationNotice({ path, window }) }
        : {}),
      ...(file.encoding !== 'utf-8' ? { encoding: file.encoding, encodingNote: UTF16_NOTE } : {}),
    };
  } finally {
    session.release();
  }
  });
}

/**
 * Read a sandbox file VERBATIM, for copying its bytes somewhere else.
 *
 * A sibling of `readSandboxFile`, not a caller of it, because everything that
 * function does to make a file safe and affordable to put in front of a MODEL is
 * corruption when the bytes are destined for storage:
 *
 *   - the line window (DEFAULT_READ_LINES) would copy the first page of a file
 *     and call it the whole thing;
 *   - the per-line clip (MAX_LINE_BYTES) would silently rewrite long lines and
 *     staple LINE_ELISION_MARKER into the middle of the content;
 *   - `deps.screenOutput` would, on a flagged file, wrap the copy in
 *     `[UNTRUSTED TOOL OUTPUT …]` banners — text that exists to frame content
 *     for a model, written here into a user's document.
 *
 * The injection seam is skipped rather than forgotten. It annotates
 * model-visible output; these bytes are never returned to the model (the copy
 * tool's `toModelOutput` reduces its result to counts), so there is no prompt to
 * inject. Whatever later reads the destination applies its own seam.
 *
 * Refuses above MAX_WRITE_BYTES instead of truncating. A half-copied document
 * looks complete — there is no notice attached to a page to say it was cut — so
 * silently short content is a worse failure here than in a read.
 */
export async function readSandboxFileForCopy({
  path,
  ctx,
  deps,
}: {
  path: string;
  ctx: SandboxActorContext;
  deps: SandboxRunDeps;
}): Promise<ReadFileForCopyResult> {
  if (!deps.isEnabled()) return fail('kill_switch_off');

  const resolved = resolveSandboxPath(path);
  if (!resolved) {
    await safeAudit(deps, ctx, {
      code: `copyRead ${path}`,
      exitCode: null,
      durationMs: 0,
      anomaly: 'blocked_command',
    });
    return fail('path_escape');
  }

  return withMachineBilling<Extract<ReadFileForCopyResult, { success: true }>>(ctx, deps, async () => {
    const session = await openSession(ctx, deps);
    if (!session.ok) return fail(session.reason);

    try {
      const startedAt = deps.now();
      let buffer: Buffer | null;
      try {
        buffer = await session.sandbox.readFileToBuffer({ path: resolved });
      } catch (error) {
        const durationMs = deps.now().getTime() - startedAt.getTime();
        await safeAudit(deps, ctx, {
          code: `copyRead ${path}`,
          exitCode: null,
          durationMs,
          anomaly: 'nonzero_exit',
        });
        return reportOperationFailure(error, ctx, deps, session);
      }
      const durationMs = deps.now().getTime() - startedAt.getTime();
      if (buffer === null) {
        await safeAudit(deps, ctx, {
          code: `copyRead ${path}`,
          exitCode: 1,
          durationMs,
          anomaly: 'nonzero_exit',
        });
        return fail('not_found');
      }

      // The cap is measured on the SOURCE BYTES, not on a decoded string: for
      // anything that does not round-trip, the decoded form has a different
      // length than the file on disk, and the wrong number would be the one
      // enforced.
      const bytes = buffer.byteLength;
      if (bytes > MAX_WRITE_BYTES) {
        await safeAudit(deps, ctx, {
          code: `copyRead ${path} (${bytes} bytes, over cap)`,
          exitCode: 1,
          durationMs,
        });
        return fail('content_too_large');
      }

      // `toString('utf8')` is LOSSY: undecodable bytes become U+FFFD, silently.
      // A tool promising byte-exact copies must not hand back content that no
      // longer matches the file — an image or archive would arrive corrupted
      // and look like it copied fine. Re-encoding and comparing is the only
      // honest check, so a non-text file is refused instead.
      const content = buffer.toString('utf8');
      if (Buffer.compare(Buffer.from(content, 'utf8'), buffer) !== 0) {
        await safeAudit(deps, ctx, {
          code: `copyRead ${path} (not utf-8)`,
          exitCode: 1,
          durationMs,
        });
        return fail('binary_content');
      }

      await safeAudit(deps, ctx, {
        code: `copyRead ${path} (${bytes} bytes)`,
        exitCode: 0,
        durationMs,
      });
      return { success: true, path, content, bytes };
    } finally {
      session.release();
    }
  });
}

// ---------------------------------------------------------------------------
// Binary copies: real files in and out of the sandbox.
//
// The text copy path above refuses anything that is not UTF-8 and stops at
// MAX_WRITE_BYTES, which is right for text bound for a page and wrong for the
// file itself. An agent asked to work on a 72 MB scanned PDF needs the PDF
// (`pdfimages`, `tesseract`), not the 18 KB of text extraction found in it. The
// sandbox cannot fetch the bytes itself (storage is on its egress deny list), so
// the server pushes them in here, and pulls finished files back out the same way.
// ---------------------------------------------------------------------------

/** Default ceiling on one binary copy, in either direction. */
export const DEFAULT_MAX_BINARY_COPY_BYTES = 250 * 1024 * 1024;

/**
 * Pure: the binary copy cap for `env` (`SANDBOX_MAX_BINARY_COPY_BYTES`). A
 * malformed or zero override keeps the default — a typo must neither open the
 * cap nor shut copies off.
 */
export function resolveMaxBinaryCopyBytes(env: EnvSource): number {
  const value = envInt('SANDBOX_MAX_BINARY_COPY_BYTES', DEFAULT_MAX_BINARY_COPY_BYTES, env);
  return value > 0 ? value : DEFAULT_MAX_BINARY_COPY_BYTES;
}

/**
 * Largest file one binary copy moves, in bytes. Every byte is held in host
 * memory on the way through (the Sprite fs API has no streamed write or ranged
 * read), so this bounds the server, not only the sandbox.
 */
export const MAX_BINARY_COPY_BYTES = resolveMaxBinaryCopyBytes(process.env);

/**
 * Per-attempt ceiling for a binary transfer through the sandbox filesystem API
 * (the driver default, 30 s, is sized for source files). A caller's `deadlineAt`
 * clips it further: a step never gets more time than the copy has left.
 */
export const BINARY_COPY_TIMEOUT_MS = 90_000;

/**
 * Last-line marker the binary copy's helper commands print with their exit
 * code. A Sprite driver answers at that line instead of waiting out the exec
 * socket's 5-10 s close tail (see `RunCommandArgs.stdoutSentinel`); every
 * substrate's answer is READ from it (see {@link runCopyHelper}).
 */
export const BINARY_COPY_SENTINEL = '__PAGESPACE_COPY_END__';

/** Ceiling on the small helper commands (stat, rename, cleanup) around a transfer. */
const BINARY_COPY_HELPER_TIMEOUT_MS = 30_000;

/** Pure: a probe's printed size, or null when the output is not one. */
function parseProbedSize(stdout: string): number | null {
  const text = stdout.trim();
  return /^\d+$/.test(text) ? Number.parseInt(text, 10) : null;
}

/** Thrown when a step outlives the copy's deadline. */
class CopyDeadlineError extends Error {
  constructor() {
    super('The copy ran out of time');
    this.name = 'CopyDeadlineError';
  }
}

/** Milliseconds left before `deadlineAt` (on the runner's clock); Infinity with no deadline. */
function remainingMs(deps: SandboxRunDeps, deadlineAt: number | undefined): number {
  return deadlineAt === undefined ? Number.POSITIVE_INFINITY : deadlineAt - deps.now().getTime();
}

/**
 * Settle with `p`, or reject with {@link CopyDeadlineError} once `deadlineAt`
 * passes — so a step that hangs past the copy's budget hands control back on
 * time. The step itself is also given at most the remaining time (its driver
 * timeout), so it does not run on for long after.
 */
function beforeDeadline<T>(p: Promise<T>, deps: SandboxRunDeps, deadlineAt: number | undefined): Promise<T> {
  const left = remainingMs(deps, deadlineAt);
  if (left === Number.POSITIVE_INFINITY) return p;
  if (left <= 0) return Promise.reject(new CopyDeadlineError());
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new CopyDeadlineError()), left);
    p.then(
      (value) => { clearTimeout(timer); resolve(value); },
      (error) => { clearTimeout(timer); reject(error); },
    );
  });
}

/** A step's own timeout: its ceiling, clipped to the time the copy has left. */
function stepTimeoutMs(ceiling: number, deps: SandboxRunDeps, deadlineAt: number | undefined): number {
  return Math.max(1, Math.min(ceiling, remainingMs(deps, deadlineAt)));
}

export type BinaryReadForCopyResult =
  | { success: true; path: string; content: Buffer; bytes: number }
  | { success: false; error: string; reason: SandboxToolDenialReason };

/**
 * Run one helper script with positional data args, and return its exit code AS
 * THE SCRIPT REPORTED IT on the sentinel line.
 *
 * The script runs in a subshell so its own `exit N` still reaches the `echo`.
 * A Sprite driver honours `stdoutSentinel` (parses the line, strips it, returns
 * its code); a local env ignores it and returns the shell's own status — which,
 * with `echo` last, is always 0. So the line is parsed HERE whenever it is still
 * present, and the driver's code is used only when the driver already consumed it.
 */
async function runCopyHelper(
  sandbox: ExecutableSandbox,
  script: string,
  args: string[],
  timeoutMs: number,
  maxBytes = 4096,
): Promise<SandboxRunResult> {
  const result = await sandbox.runCommand({
    cmd: 'sh',
    // Paths are positional DATA ("$1"...), never spliced into the script, so a
    // file name full of shell metacharacters cannot escape into the command.
    args: ['-c', `( ${script} ); echo "${BINARY_COPY_SENTINEL} $?"`, 'sh', ...args],
    timeoutMs,
    maxBytes,
    stdoutSentinel: BINARY_COPY_SENTINEL,
  });
  const reported = findSentinel(result.stdout, BINARY_COPY_SENTINEL);
  return reported ? { ...result, exitCode: reported.exitCode, stdout: reported.stdout } : result;
}

/** Best-effort removal of a temp file a failed copy left behind. Never throws. */
async function removeTempFile(sandbox: ExecutableSandbox, tempPath: string): Promise<void> {
  try {
    await runCopyHelper(sandbox, 'rm -f -- "$1"', [tempPath], BINARY_COPY_HELPER_TIMEOUT_MS);
  } catch {
    // A stray temp file is untidy, not unsafe: it never carries the target's name.
  }
}

/** A sibling temp path for `target` — same directory, so the rename is atomic. */
function binaryCopyTempPath(target: string): string {
  // globalThis.crypto (Web Crypto), not `node:crypto`: this module is reachable
  // from client bundles, where a `node:*` import breaks the build.
  return `${target}.pagespace-copy-${globalThis.crypto.randomUUID()}.tmp`;
}

/**
 * Write real bytes into a sandbox file — the binary sibling of `writeSandboxFile`.
 *
 * Same confinement (`resolveSandboxPath`), metering (`withMachineBilling`),
 * acquisition (`openSession`) and audit (`safeAudit`) as every other runner; it
 * differs in what the size of what it moves demands:
 *
 *   - its own cap, {@link MAX_BINARY_COPY_BYTES}, instead of MAX_WRITE_BYTES;
 *   - its own per-attempt timeout, {@link BINARY_COPY_TIMEOUT_MS}, clipped to
 *     `deadlineAt` (the whole copy's budget) when the caller has one;
 *   - it writes to a temp file beside the target and renames it into place, so
 *     a transfer that times out or drops midway never leaves a truncated file
 *     under the name the agent will open next. A failure removes the temp file,
 *     and a target that is a directory is refused (`mv` would otherwise move the
 *     file INTO it and report success).
 */
export async function writeSandboxBinaryFile({
  path,
  content,
  deadlineAt,
  ctx,
  deps,
}: {
  path: string;
  content: Uint8Array;
  /** Epoch ms (on `deps.now`) by which the write must have answered. */
  deadlineAt?: number;
  ctx: SandboxActorContext;
  deps: SandboxRunDeps;
}): Promise<WriteFileToolResult> {
  if (!deps.isEnabled()) return fail('kill_switch_off');

  const resolved = resolveSandboxPath(path);
  if (!resolved) {
    await safeAudit(deps, ctx, {
      code: `binaryWrite ${path}`,
      exitCode: null,
      durationMs: 0,
      anomaly: 'blocked_command',
    });
    return fail('path_escape');
  }
  const bytes = content.byteLength;
  if (bytes > MAX_BINARY_COPY_BYTES) return fail('content_too_large');
  if (remainingMs(deps, deadlineAt) <= 0) return fail('copy_deadline_exceeded');

  return withMachineBilling<{ path: string; bytesWritten: number }>(ctx, deps, async () => {
    const session = await openSession(ctx, deps);
    if (!session.ok) return fail(session.reason);

    const tempPath = binaryCopyTempPath(resolved);
    try {
      const startedAt = deps.now();
      const failWith = async (reason: SandboxToolDenialReason): Promise<{ success: false; error: string; reason: SandboxToolDenialReason }> => {
        await removeTempFile(session.sandbox, tempPath);
        await safeAudit(deps, ctx, {
          code: `binaryWrite ${path} (${bytes} bytes)`,
          exitCode: null,
          durationMs: deps.now().getTime() - startedAt.getTime(),
          anomaly: 'nonzero_exit',
        });
        return fail(reason);
      };
      const failureOf = (error: unknown): SandboxToolDenialReason =>
        error instanceof CopyDeadlineError ? 'copy_deadline_exceeded' : 'execution_failed';

      try {
        await beforeDeadline(
          session.sandbox.writeFiles([{ path: tempPath, content }], {
            timeoutMs: stepTimeoutMs(BINARY_COPY_TIMEOUT_MS, deps, deadlineAt),
          }),
          deps,
          deadlineAt,
        );
      } catch (error) {
        return await failWith(failureOf(error));
      }

      let moved: SandboxRunResult;
      try {
        moved = await beforeDeadline(
          runCopyHelper(
            session.sandbox,
            `[ -d "$2" ] && exit ${EXIT_IS_DIRECTORY}; mv -f -- "$1" "$2"`,
            [tempPath, resolved],
            stepTimeoutMs(BINARY_COPY_HELPER_TIMEOUT_MS, deps, deadlineAt),
          ),
          deps,
          deadlineAt,
        );
      } catch (error) {
        return await failWith(failureOf(error));
      }
      if (moved.exitCode === EXIT_IS_DIRECTORY) return await failWith('target_is_directory');
      if (moved.exitCode !== 0) return await failWith('execution_failed');

      await safeAudit(deps, ctx, {
        code: `binaryWrite ${path} (${bytes} bytes)`,
        exitCode: 0,
        durationMs: deps.now().getTime() - startedAt.getTime(),
      });
      return { success: true, path, bytesWritten: bytes };
    } finally {
      session.release();
    }
  });
}

/**
 * Copy one sandbox file to another WITHOUT the bytes leaving the sandbox.
 *
 * Both ends live in the same machine, so moving them through the server (a
 * binary read out, a binary write back) would spend twice the file's size in
 * host memory and network for what one `cp` does. Same temp-then-rename shape
 * (and directory-target refusal) as {@link writeSandboxBinaryFile}, in a single
 * exec; the destination's size is echoed back as the byte count. No binary cap:
 * nothing reaches the host.
 */
export async function copySandboxFile({
  fromPath,
  toPath,
  deadlineAt,
  ctx,
  deps,
}: {
  fromPath: string;
  toPath: string;
  /** Epoch ms (on `deps.now`) by which the copy must have answered. */
  deadlineAt?: number;
  ctx: SandboxActorContext;
  deps: SandboxRunDeps;
}): Promise<WriteFileToolResult> {
  if (!deps.isEnabled()) return fail('kill_switch_off');

  const source = resolveSandboxPath(fromPath);
  const target = resolveSandboxPath(toPath);
  if (!source || !target) {
    await safeAudit(deps, ctx, {
      code: `sandboxCopy ${fromPath} -> ${toPath}`,
      exitCode: null,
      durationMs: 0,
      anomaly: 'blocked_command',
    });
    return fail('path_escape');
  }
  if (remainingMs(deps, deadlineAt) <= 0) return fail('copy_deadline_exceeded');

  return withMachineBilling<{ path: string; bytesWritten: number }>(ctx, deps, async () => {
    const session = await openSession(ctx, deps);
    if (!session.ok) return fail(session.reason);

    try {
      const startedAt = deps.now();
      const audit = (exitCode: number | null, anomaly?: CodeExecutionAnomaly) =>
        safeAudit(deps, ctx, {
          code: `sandboxCopy ${fromPath} -> ${toPath}`,
          exitCode,
          durationMs: deps.now().getTime() - startedAt.getTime(),
          ...(anomaly ? { anomaly } : {}),
        });

      // A cp/mv/probe failure removes the temp file. The temp file is a sibling of
      // the TARGET, so it is never left inside a directory the target turned out to be.
      const script =
        `[ -e "$1" ] || exit ${EXIT_NOT_FOUND}; [ -s "$1" ] || exit ${EXIT_EMPTY}; ` +
        `[ -d "$2" ] && exit ${EXIT_IS_DIRECTORY}; ` +
        `cp -f -- "$1" "$3" && mv -f -- "$3" "$2" && ${sizeProbe('$2')} || { rm -f -- "$3"; exit 1; }`;
      let copied: SandboxRunResult;
      try {
        copied = await beforeDeadline(
          runCopyHelper(
            session.sandbox,
            script,
            [source, target, binaryCopyTempPath(target)],
            stepTimeoutMs(BINARY_COPY_TIMEOUT_MS, deps, deadlineAt),
          ),
          deps,
          deadlineAt,
        );
      } catch (error) {
        await audit(null, 'nonzero_exit');
        return fail(error instanceof CopyDeadlineError ? 'copy_deadline_exceeded' : 'execution_failed');
      }
      const refusal: Partial<Record<number, SandboxToolDenialReason>> = {
        [EXIT_NOT_FOUND]: 'not_found',
        [EXIT_EMPTY]: 'empty_source',
        [EXIT_IS_DIRECTORY]: 'target_is_directory',
      };
      const refused = refusal[copied.exitCode];
      if (refused) {
        await audit(copied.exitCode, 'nonzero_exit');
        return fail(refused);
      }
      const size = copied.exitCode === 0 ? parseProbedSize(copied.stdout) : null;
      if (size === null) {
        await audit(copied.exitCode, 'nonzero_exit');
        return fail('execution_failed');
      }
      await audit(0);
      return { success: true, path: toPath, bytesWritten: size };
    } finally {
      session.release();
    }
  });
}

/**
 * Read a sandbox file's real bytes, for filing them in the drive — the binary
 * sibling of `readSandboxFileForCopy`.
 *
 * No UTF-8 decode and no `binary_content` refusal: the bytes are the point.
 * Like the text copy read it skips the injection seam (the bytes never reach a
 * model) and refuses rather than truncates.
 *
 * The cap is the SMALLER of the caller's `maxBytes` (the destination drive's
 * per-file limit) and {@link MAX_BINARY_COPY_BYTES}. The file's size is probed
 * before the read — portably, and a size that cannot be read is an error, never
 * a skipped check — because the fs API materializes the whole file in host
 * memory and a cap applied afterwards would already have paid for it. That size
 * is then offered to `admit` (the caller's process-wide byte budget), which may
 * refuse it — BETWEEN two short sessions, so a wait for budget holds no exec
 * slot or billing hold. The read's own length is checked again: a file that grew
 * past what was reserved is refused.
 */
export async function readSandboxBinaryFileForCopy({
  path,
  maxBytes,
  admit,
  deadlineAt,
  ctx,
  deps,
}: {
  path: string;
  maxBytes: number;
  /** Reserve `bytes` before they are read; false refuses the copy. */
  admit?: (bytes: number) => Promise<boolean>;
  /** Epoch ms (on `deps.now`) by which the read must have answered. */
  deadlineAt?: number;
  ctx: SandboxActorContext;
  deps: SandboxRunDeps;
}): Promise<BinaryReadForCopyResult> {
  if (!deps.isEnabled()) return fail('kill_switch_off');

  const resolved = resolveSandboxPath(path);
  if (!resolved) {
    await safeAudit(deps, ctx, {
      code: `binaryRead ${path}`,
      exitCode: null,
      durationMs: 0,
      anomaly: 'blocked_command',
    });
    return fail('path_escape');
  }
  const cap = Math.min(maxBytes, MAX_BINARY_COPY_BYTES);
  if (remainingMs(deps, deadlineAt) <= 0) return fail('copy_deadline_exceeded');

  const auditRead = (startedAt: Date, exitCode: number | null, note: string, anomaly?: CodeExecutionAnomaly) =>
    safeAudit(deps, ctx, {
      code: `binaryRead ${path}${note}`,
      exitCode,
      durationMs: deps.now().getTime() - startedAt.getTime(),
      ...(anomaly ? { anomaly } : {}),
    });

  // 1. Probe the size in a short session of its own.
  const probed = await withMachineBilling<{ size: number }>(ctx, deps, async () => {
    const session = await openSession(ctx, deps);
    if (!session.ok) return fail(session.reason);
    const startedAt = deps.now();
    try {
      let probe: SandboxRunResult;
      try {
        probe = await beforeDeadline(
          runCopyHelper(
            session.sandbox,
            `[ -e "$1" ] || exit ${EXIT_NOT_FOUND}; ${sizeProbe('$1')}`,
            [resolved],
            stepTimeoutMs(BINARY_COPY_HELPER_TIMEOUT_MS, deps, deadlineAt),
          ),
          deps,
          deadlineAt,
        );
      } catch (error) {
        await auditRead(startedAt, null, '', 'nonzero_exit');
        return fail(error instanceof CopyDeadlineError ? 'copy_deadline_exceeded' : 'execution_failed');
      }
      if (probe.exitCode === EXIT_NOT_FOUND) {
        await auditRead(startedAt, probe.exitCode, '', 'nonzero_exit');
        return fail('not_found');
      }
      const size = probe.exitCode === 0 ? parseProbedSize(probe.stdout) : null;
      if (size === null) {
        await auditRead(startedAt, probe.exitCode, ' (size unreadable)', 'nonzero_exit');
        return fail('execution_failed');
      }
      if (size > cap) {
        await auditRead(startedAt, 1, ` (${size} bytes, over cap)`);
        return fail('content_too_large');
      }
      return { success: true, size };
    } finally {
      session.release();
    }
  });
  if (!probed.success) return probed;
  const { size } = probed;

  // 2. Reserve the bytes with NO session open: a copy waiting for room in the
  //    caller's budget holds no code-exec slot and no billing hold, and is not
  //    billed active time for the wait.
  if (admit && !(await admit(size))) {
    await auditRead(deps.now(), 1, ` (${size} bytes, copy budget exhausted)`);
    return fail('copy_budget_exhausted');
  }

  // 3. Read, under exactly what was reserved.
  return withMachineBilling<Extract<BinaryReadForCopyResult, { success: true }>>(ctx, deps, async () => {
    const session = await openSession(ctx, deps);
    if (!session.ok) return fail(session.reason);
    const startedAt = deps.now();
    try {
      let buffer: Buffer | null;
      try {
        buffer = await beforeDeadline(
          session.sandbox.readFileToBuffer({
            path: resolved,
            timeoutMs: stepTimeoutMs(BINARY_COPY_TIMEOUT_MS, deps, deadlineAt),
          }),
          deps,
          deadlineAt,
        );
      } catch (error) {
        await auditRead(startedAt, null, '', 'nonzero_exit');
        if (error instanceof CopyDeadlineError) return fail('copy_deadline_exceeded');
        // A local env's daemon refuses a file over its frame ceiling; that is a
        // size refusal, and the agent must be told so in those words.
        if (error instanceof LocalEnvGrantDeniedError && error.reason === 'too_large') return fail('content_too_large');
        return fail('execution_failed');
      }
      if (buffer === null) {
        await auditRead(startedAt, 1, '', 'nonzero_exit');
        return fail('not_found');
      }
      const bytes = buffer.byteLength;
      if (bytes > cap) {
        await auditRead(startedAt, 1, ` (${bytes} bytes, over cap)`);
        return fail('content_too_large');
      }
      if (bytes > size) {
        // It grew between the probe and the read: more than was reserved.
        await auditRead(startedAt, 1, ` (${bytes} bytes, grew past the ${size} probed)`);
        return fail('execution_failed');
      }

      await auditRead(startedAt, 0, ` (${bytes} bytes)`);
      return { success: true, path, content: buffer, bytes };
    } finally {
      session.release();
    }
  });
}

export async function editSandboxFile({
  path,
  oldString,
  newString,
  replaceAll,
  ctx,
  deps,
}: {
  path: string;
  oldString: string;
  newString: string;
  replaceAll?: boolean;
  ctx: SandboxActorContext;
  deps: SandboxRunDeps;
}): Promise<EditFileToolResult> {
  if (!deps.isEnabled()) return fail('kill_switch_off');

  const resolved = resolveSandboxPath(path);
  if (!resolved) {
    await safeAudit(deps, ctx, {
      code: `editFile ${path}`,
      exitCode: null,
      durationMs: 0,
      anomaly: 'blocked_command',
    });
    return fail('path_escape');
  }

  return withMachineBilling<Omit<Extract<EditFileToolResult, { success: true }>, 'success'>>(ctx, deps, async () => {
  const session = await openSession(ctx, deps);
  if (!session.ok) return fail(session.reason);

  try {
    const startedAt = deps.now();
    let buffer: Buffer | null;
    try {
      buffer = await session.sandbox.readFileToBuffer({ path: resolved });
    } catch (error) {
      const durationMs = deps.now().getTime() - startedAt.getTime();
      await safeAudit(deps, ctx, { code: `editFile ${path}`, exitCode: null, durationMs, anomaly: 'nonzero_exit' });
      return reportOperationFailure(error, ctx, deps, session);
    }
    if (buffer === null) {
      const durationMs = deps.now().getTime() - startedAt.getTime();
      await safeAudit(deps, ctx, { code: `editFile ${path}`, exitCode: 1, durationMs, anomaly: 'nonzero_exit' });
      return fail('not_found');
    }

    const original = buffer.toString('utf8');
    const edit = applyEdit({ content: original, oldString, newString, replaceAll });
    if (!edit.ok) {
      const durationMs = deps.now().getTime() - startedAt.getTime();
      await safeAudit(deps, ctx, { code: `editFile ${path}`, exitCode: 1, durationMs, anomaly: 'nonzero_exit' });
      return fail(edit.reason);
    }

    const bytes = Buffer.byteLength(edit.content, 'utf8');
    if (bytes > MAX_WRITE_BYTES) return fail('content_too_large');

    try {
      await session.sandbox.writeFiles([{ path: resolved, content: edit.content }]);
    } catch (error) {
      const durationMs = deps.now().getTime() - startedAt.getTime();
      await safeAudit(deps, ctx, { code: `editFile ${path}`, exitCode: null, durationMs, anomaly: 'nonzero_exit' });
      return reportOperationFailure(error, ctx, deps, session);
    }
    const durationMs = deps.now().getTime() - startedAt.getTime();
    await safeAudit(deps, ctx, {
      code: `editFile ${path} (${edit.replacements} replaced)`,
      exitCode: 0,
      durationMs,
    });
    return { success: true, path, replacements: edit.replacements, ...(isConnectedComputer(session.sandbox) ? {} : describeChange(resolved, original, edit.content)) };
  } finally {
    session.release();
  }
  });
}

/**
 * Default env builder used by the production tool wrappers. This is the effect
 * seam that sources the validated env from the global and hands it to the pure
 * `buildSandboxEnv`, keeping the allowlist construction itself IO-free.
 *
 * The validated env is currently READ AND UNUSED — `SANDBOX_ENV_ALLOWLIST` is
 * empty, so `buildSandboxEnv` looks at none of it. Kept deliberately: this is
 * where the host env enters the sandbox path, and the day a key is allowlisted
 * this seam must hand over the VALIDATED value rather than a raw `process.env`
 * read. The one live effect meanwhile is that a broken env throws here — which,
 * in the web service, it would already have done long before any tool ran.
 */
export const defaultBuildEnv = (): Record<string, string> =>
  buildSandboxEnv({ env: getValidatedEnv() });
