import { gateLocalEnvBind, getDriveEnvStore } from '@/lib/drive-envs/drive-envs-runtime';
import { ASSISTANT_DEFAULT_UNAVAILABLE, ASSISTANT_DEFAULT_UNAVAILABLE_MESSAGE } from '@pagespace/lib/drive-envs/env-contract';
import { SWITCH_ENVIRONMENT_HINT, listSwitchableEnvironments, readAssistantEnvironmentDefault, resolveEligibleAssistantDefault } from '@/lib/drive-envs/assistant-environment-default';
/**
 * Production wiring for the agent code-execution tools.
 *
 * Binds the provider-agnostic factory (`createSandboxTools`) to the real
 * implementations: the session-anchored sandbox acquisition, the Fly Sprites
 * driver, the quota/concurrency surface, the call-time authz/quota gate, the
 * audit writer, and the chat-context → actor resolver. Kept in its own module
 * so the factory (and its tests) never import the backing-provider SDK
 * (`@fly/sprites` is ESM/node24-only).
 *
 * THE HANDLE SOURCE: `acquireSandbox` lazily ensures the conversation's agent
 * session row and its Sprite from `conversationId` alone — resolving
 * `conversations.workspaceId` to the session row it's bound to, NOT treating the
 * conversation id as a session id (contract.ts invariant 1: a session hosts
 * MANY conversations, and post-unconflation the two are different id
 * namespaces). This is one of the two sanctioned first-touch provisioning
 * sites (the other is a shell open). It runs through the SAME
 * `ensureSession`/`provisionSessionSandbox` path the API routes and the
 * realtime bridge use, so the CAS in `agent-workspace-sprite.ts` actually
 * serializes every concurrent provisioner.
 */

import type { Tool } from 'ai';
import { eq } from '@pagespace/db/operators';
import { db } from '@pagespace/db/db';
import { drives, pages } from '@pagespace/db/schema/core';
import { users } from '@pagespace/db/schema/auth';
import { DENIAL_MESSAGES, defaultBuildEnv, localRefusalToToolDenial, type SandboxRunDeps } from '@pagespace/lib/services/sandbox/tool-runners';
import { environmentMatchesWorkspaceDrive, resolveAssistantWorkspaceAccess } from '@/lib/drive-envs/assistant-environment-policy';
import { isCodeExecutionEnabled } from '@pagespace/lib/services/sandbox/can-run-code';
import {
  screenToolOutput,
  heuristicInjectionClassifier,
} from '@pagespace/lib/services/sandbox/injection-seam';
import { defaultSandboxBillingDeps } from '@pagespace/lib/services/sandbox/sandbox-billing';
import {
  isCheckpointBeforeAgentBatchEnabled,
  getCheckpointState,
  recordCheckpoint,
} from '@pagespace/lib/services/sandbox/checkpoint-policy';
import { parseLocalEnvSandboxId } from '@pagespace/lib/services/sandbox/sandbox-host';
import { adaptSandboxHandleToExecutableSandbox } from '@pagespace/lib/services/sandbox/sandbox-client/sandbox-host-adapter';
import { resolveSandboxHostForSandboxId } from '@/lib/agent-workspaces/sandbox-host-registry';
import type { ExecSandboxClient } from '@pagespace/lib/services/sandbox/sandbox-client/types';
import {
  acquireCodeExecutionSlot,
  releaseCodeExecutionSlot,
  checkSessionRuntimeGuardrail,
  recordSessionActivity,
} from '@pagespace/lib/services/sandbox/quota';
import { writeCodeExecutionAudit } from '@pagespace/lib/services/sandbox/audit';
import { gateSandboxToolCall } from '@pagespace/lib/services/sandbox/tool-gate';
import { getActorInfo } from '@pagespace/lib/monitoring/activity-logger';
import { loggers } from '@pagespace/lib/logging/logger-config';
import { toPersonalSubscriptionTier } from '@pagespace/lib/billing/subscription-tiers';
import { isMachineFundingRefusal } from '@pagespace/lib/billing/machine-funding';
import { computeTierForDrive, isFreeHomeComputeEnabled, isSandboxAvailable } from '@pagespace/lib/billing/sandbox-eligibility';
import { isHomeEnvOfDrive, resolveHomeEnvId, type HomeEnvRef } from '@pagespace/lib/services/drive-envs/home-env';
import { PAUSED_COMPUTER_MESSAGE, createSandboxTools, type EnvironmentRefusal, type ListReachableEnvironments, type ResolveEnvironmentTarget, type ResolveSandboxContext, type SandboxGate } from './sandbox-tools';
import { conversationMayReachPersistentEnvironments, ENV_UNREACHABLE_MESSAGE } from '@pagespace/lib/env-bridge/decide-env-reach';
import { OWN_SANDBOX_LABEL, sessionEnvironmentLabel, type SessionEnvironment } from '@pagespace/lib/services/sandbox/environment-directory';
import type { SandboxActorContext, SandboxEnvironmentTarget } from '@pagespace/lib/services/sandbox/tool-runners';
import {
  findSessionForConversation,
  provisionSessionSandbox,
  measureWarmSessionStorage,
  isOwnHomeDrive,
  ensureEnvironmentSession,
  ensureDriveSessionForConversation,
  type AgentSessionRecord,
  type EnsureSessionFailureReason,
  ensureHomeEnvForOwner,
} from '@/lib/agent-workspaces/agent-workspaces-runtime';
import { toolActor } from './tool-actor';
import { productionAccountRelayResolver } from '@/lib/agent-accounts/account-relay-runtime';
import { resolveUserAssistantIdentity } from '@/lib/ai/core/user-assistant-identity';
import { imagoExcludedDriveIds } from '@pagespace/lib/agents/imago-reach';
import type { ToolExecutionContext } from '../core/types';
import { notifyShellAgentActivity } from '@/lib/websocket/socket-utils';
import { isOrgLapsedForDrive } from '@pagespace/lib/organizations/status';
import type { AccessActor } from '@pagespace/lib/permissions/access-actor';

// The Sprites client is a process-wide stateless singleton, built lazily so
// importing this module does no SDK work at load.
let sandboxClientPromise: Promise<ExecSandboxClient> | null = null;

// The Fly Sprites driver is loaded via a DYNAMIC import, never a static one.
// @fly/sprites is ESM-only and @pagespace/lib compiles to CJS, so a static
// import in lib would emit require('@fly/sprites') which Node rejects with
// ERR_REQUIRE_ESM. The factory lives in apps/web/src/lib/sandbox/sprites-client.ts
// instead, where Next.js handles the ESM import correctly. Deferring it here
// also keeps the SDK out of the module graph until code execution is actually
// invoked (only possible once the kill-switch is on).
const MIN_SANDBOX_NODE_MAJOR = 24;

// Deferring the import only protects the OFF path; the ENABLED path still has to
// run on a compatible runtime. Fail CLOSED with an actionable message if a
// Node < 24 process tries to load the SDK, so flipping the flag on a Node 22
// image surfaces the deployment gate ("run the sandbox driver on Node 24+")
// instead of a cryptic ESM/engine failure deep inside the SDK.
function assertSandboxRuntime(): void {
  const major = Number.parseInt(process.versions.node.split('.')[0] ?? '0', 10);
  if (Number.isNaN(major) || major < MIN_SANDBOX_NODE_MAJOR) {
    throw new Error(
      `Agent code execution requires Node.js >= ${MIN_SANDBOX_NODE_MAJOR} ` +
        `(the @fly/sprites SDK is Node ${MIN_SANDBOX_NODE_MAJOR}+ / ESM-only); ` +
        `this process is Node ${process.versions.node}. Run the sandbox driver on a ` +
        `Node ${MIN_SANDBOX_NODE_MAJOR}+ runtime before enabling code execution.`,
    );
  }
}

function getSandboxClient(): Promise<ExecSandboxClient> {
  sandboxClientPromise ??= (async () => {
    assertSandboxRuntime();
    const { createProductionSpritesSandboxClient } = await import('@/lib/sandbox/sprites-client');
    return createProductionSpritesSandboxClient();
  })().catch((error) => {
    // Never memoize a rejection: a transient lazy-load failure (or a fixable
    // runtime/version misconfiguration) must not poison every later
    // code-execution request in this process until a restart. Clear the cache so
    // the next call retries the import.
    sandboxClientPromise = null;
    throw error;
  });
  return sandboxClientPromise;
}

function environmentSessionDenial(failure: Extract<Awaited<ReturnType<typeof ensureEnvironmentSession>>, { ok: false }>) {
  const refusal = failure.refusal;
  if (refusal && !refusal.ok && refusal.reason === 'env_bind_refused') {
    const deny = localRefusalToToolDenial(refusal.refusal);
    return { deny: deny ?? 'provision_failed', cause: deny ? undefined : refusal.refusal } as const;
  }
  return {
    deny: failure.reason === 'session_limit_reached' ? 'session_limit_reached' : 'provision_failed',
    cause: failure.reason,
  } as const;
}

type ResolveOrProvisionResult =
  | { ok: true; session: AgentSessionRecord }
  /**
   * Nothing was ever attempted here — not a global conversation (or the
   * conversation doesn't exist). This is the ONLY failure shape safe to
   * treat as a permanent "no session, ever" — a page-agent conversation
   * denies the exact same way on every retry, forever.
   */
  | { ok: false; attempted: false }
  /**
   * A global conversation's auto-provision was ATTEMPTED and failed.
   * Deliberately carries the FULL `EnsureSessionFailureReason`
   * set, not a narrowed subset: every one of them (session cap, a transient
   * spawn fault, a lost claim) is racy or retryable by nature — a
   * concurrent sibling call, or a bare retry of THIS SAME call, can succeed
   * where this attempt didn't. Any caller that would otherwise treat
   * "attempted, failed" the same as "never attempted" reopens the exact
   * billing bypass two separate reviewer findings caught (P1 round 1:
   * session_limit_reached fell through unmetered; P1 round 2: spawn_failed
   * did too) — so this is a closed set on purpose, not narrowed to
   * whichever reason string the last bug happened to be about.
   */
  | { ok: false; attempted: true; reason: EnsureSessionFailureReason };

/**
 * Resolve a conversation's session, auto-provisioning one for a Global
 * Assistant conversation that has never had one — the ONE place this
 * decision is made, shared by `acquireSandbox` AND `resolveBillingSession`
 * below. Billing MUST see the same session (or the same absence of one)
 * `acquireSandbox` is about to act on: `resolveBillingSession` runs BEFORE
 * the credit gate, and its old "no session ⇒ nothing to bill, `run()` will
 * just deny" assumption broke the moment `acquireSandbox` stopped always
 * denying a session-less global conversation — a separate resolution there
 * would let a credit-exhausted caller's FIRST message auto-provision a
 * session and execute completely unmetered (review finding — P1, PR #2314).
 * Calling this same function from both call sites keeps them from ever
 * disagreeing about whether a session exists.
 */
async function resolveOrProvisionSession(
  conversationId: string,
  actor: AccessActor,
  target?: SandboxEnvironmentTarget,
  origin?: Pick<SandboxActorContext, 'requestOrigin' | 'agentPageId'>,
): Promise<ResolveOrProvisionResult> {
  const existing = await findSessionForConversation(conversationId);
  if (existing) return validateResolvedPlacement(actor, existing, target);

  const assistant = await resolveUserAssistantIdentity(actor, conversationId);
  if (assistant) {
    const options = {
      ...(target?.preferredEnvironmentId !== undefined && { environmentId: target.preferredEnvironmentId }),
      ...(origin?.requestOrigin && { requestOrigin: origin.requestOrigin, agentPageId: origin.agentPageId }),
    };
    const ensured = await ensureDriveSessionForConversation(conversationId, actor, assistant.homeDriveId, 'Imago', 'home', { ...options, requireHome: true });
    return ensured.ok
      ? validateResolvedPlacement(actor, ensured.session, target)
      : { ok: false, attempted: true, reason: ensured.reason };
  }
  return { ok: false, attempted: false };
}

/** A concurrent claim can win after the tool gate selected its payer. Retry with the new binding. */
async function validateResolvedPlacement(
  actor: AccessActor,
  session: AgentSessionRecord,
  target?: SandboxEnvironmentTarget,
): Promise<ResolveOrProvisionResult> {
  const expected = target?.preferredEnvironmentId;
  if (expected === undefined || (expected !== null && session.envId === expected)) {
    return { ok: true, session };
  }
  if (expected === null && session.envId && session.driveId && await isOwnHomeDrive(actor.userId, session.driveId)) {
    const env = await (await getDriveEnvStore()).findById(session.envId);
    if (env?.isHome) return { ok: true, session };
  }
  return { ok: false, attempted: true, reason: 'spawn_failed' };
}

/**
 * How a run finds the session its sandbox belongs to. The chat tools resolve it
 * from the conversation (`resolveOrProvisionSession`); a caller that already
 * holds the session row (the workspace exec route) injects a constant. ONE
 * resolver feeds both `acquireSandbox` and `resolveBillingSession`, so billing
 * and execution can never disagree about which session they act on.
 */
type ResolveRunSession = typeof resolveOrProvisionSession;

interface BuildRealSandboxRunDepsOptions {
  /** The actor the call's gate authorized: provisioning re-checks code execution as them (sign-in policy included). */
  actor: AccessActor;
  resolveSession?: ResolveRunSession;
}

/** Wire the real lib deps for the runners (session-anchored acquire + real Sprites driver). */
export function buildRealSandboxRunDeps({
  actor,
  resolveSession,
}: BuildRealSandboxRunDepsOptions): SandboxRunDeps {
  const sessions = new Map<string, Promise<ResolveOrProvisionResult>>();
  const ownSession = (conversationId: string, ctx: Pick<SandboxActorContext, 'environment' | 'requestOrigin' | 'agentPageId'>) => {
    const existing = sessions.get(conversationId);
    if (existing) return existing;
    const resolving = resolveSession
      ? resolveSession(conversationId, actor)
      : resolveOrProvisionSession(conversationId, actor, ctx.environment, ctx);
    sessions.set(conversationId, resolving);
    return resolving;
  };

  return {
    isEnabled: isCodeExecutionEnabled,
    // The session-anchored acquisition: resolve the conversation's SESSION row,
    // then ensure its Sprite — both through the shared agent-sessions runtime,
    // never a local copy (the CAS only serializes provisioners that all run it).
    acquireSandbox: async (input) => {
      const target = input.environment;
      if (!target) return { ok: false, reason: 'provision_failed', cause: 'missing_environment' };
      if (target.kind === 'environment') {
        // A named environment runs in ITS OWN session — found or spawned once
        // per (owner, environment), never this conversation's session
        // re-pointed at it. The spawn carries the owner-only bind gate for a
        // local env, so a refusal happens before any row exists.
        // The session's drive follows the substrate: the env's own drive for a
        // cloud env, null for a local machine. The target already carries it.
        // The run's user must be the actor its gate authorized; anything else refuses.
        if (input.userId !== actor.userId) return { ok: false, reason: 'no_drive_access' };
        const ensured = await ensureEnvironmentSession({ actor, envId: target.id, driveId: target.substrate === 'local' ? null : target.driveId });
        if (!ensured.ok) {
          const { deny, cause } = environmentSessionDenial(ensured);
          return { ok: false, reason: deny, cause };
        }
        const row = ensured.session;
        if (input.conversationKind === 'global' && !(await resolveAssistantWorkspaceAccess(actor, row, input)).ok) {
          return { ok: false, reason: 'no_drive_access' };
        }
        const nowMs = Date.now();
        const guardrail = checkSessionRuntimeGuardrail({ workspaceId: row.id, now: nowMs });
        if (!guardrail.allowed) return { ok: false, reason: guardrail.reason };

        // The SAME provisioning path an env-bound session spawned from the
        // sidebar takes: the router inside `ensureAgentSessionSandbox` sees
        // `envId` and provisions the ENVIRONMENT, resolving the payer from the
        // env's own drive. A paused, revoked or policy-refusing environment
        // refuses here, through the existing sign/provision gate, with its
        // existing typed reason.
        const provisioned = await provisionSessionSandbox(row, actor);
        if (!provisioned.ok) {
          if (provisioned.reason === 'denied') {
            if (isMachineFundingRefusal(provisioned.detail)) return { ok: false, reason: provisioned.detail };
            return provisioned.denial === 'not_authorized'
              ? { ok: false, reason: 'no_drive_access' }
              : { ok: false, reason: 'provision_failed', cause: provisioned.denial };
          }
          if (provisioned.reason === 'local_refused') {
            const denial = localRefusalToToolDenial(provisioned.refusal);
            if (denial) return { ok: false, reason: denial };
          }
          return { ok: false, reason: 'provision_failed', cause: provisioned.detail ?? provisioned.reason };
        }

        recordSessionActivity({ workspaceId: row.id, now: nowMs });
        return {
          ok: true,
          sandboxId: provisioned.sandboxId,
          resumed: provisioned.resumed,
          workspaceId: row.id,
          pageId: input.agentPageId,
        };
      }

      const conversationId = input.conversationId;
      if (!conversationId) {
        // No conversation, nothing to resolve a session through.
        // resolveSandboxActorContext already refuses this upstream.
        return { ok: false, reason: 'provision_failed', cause: 'missing_conversation_id' };
      }

      // The conversation's WORKING CONTEXT, through conversations.workspaceId.
      // A page conversation with no session gets a denial, never a
      // lazily-minted environment — per-conversation minting is exactly the
      // conflation the session model removed, and it is what made panes
      // unable to share a sandbox. A GLOBAL conversation is the one
      // exception: `resolveOrProvisionSession` auto-provisions it a real,
      // ordinary, shareable session (see its own doc). Every conversation in
      // one session resolves this same row, whose own id folds the ONE
      // Sprite key (review finding — CodeRabbit: this comment used to read
      // as a blanket invariant the auto-provisioning below it visibly
      // contradicts, which is exactly the kind of drift that gets the new
      // behavior "fixed" back out by a future reader trusting the comment).
      // The run's user must be the actor its gate authorized; anything else refuses.
      if (input.userId !== actor.userId) return { ok: false, reason: 'no_drive_access' };
      const resolved = await ownSession(conversationId, input);
      if (!resolved.ok) {
        if (!resolved.attempted) return { ok: false, reason: 'no_session' };
        return { ok: false, reason: 'provision_failed', cause: resolved.reason };
      }
      const row = resolved.session;
      if (input.conversationKind === 'global' && !(await resolveAssistantWorkspaceAccess(actor, row, input)).ok) {
        return { ok: false, reason: 'no_drive_access' };
      }

      // The per-sandbox continuous-runtime backstop, keyed by the SESSION id —
      // one budget per workspace, however many threads work in it.
      const nowMs = Date.now();
      const guardrail = checkSessionRuntimeGuardrail({ workspaceId: row.id, now: nowMs });
      if (!guardrail.allowed) return { ok: false, reason: guardrail.reason };

      const provisioned = await provisionSessionSandbox(row, actor);
      if (!provisioned.ok) {
        if (provisioned.reason === 'denied') {
          // `not_authorized` is the capability denial the runners already speak
          // (canRunCode's vocabulary); everything else is a provisioning fault.
          if (isMachineFundingRefusal(provisioned.detail)) return { ok: false, reason: provisioned.detail };
          return provisioned.denial === 'not_authorized'
            ? { ok: false, reason: 'no_drive_access' }
            : { ok: false, reason: 'provision_failed', cause: provisioned.denial };
        }
        // A LOCAL env's refusal keeps its own vocabulary all the way to the
        // agent. Collapsing every one of them into `provision_failed` is the
        // defect this branch exists to prevent: "your computer is not
        // connected" (the requester fixes it in seconds with
        // `pagespace env connect`) and "the machine owner's bind policy denies
        // you" (only the owner can fix it, elsewhere) are different problems
        // with different owners, and an agent told the same sentence for both
        // debugs the wrong layer. Every OTHER local refusal is a provisioning
        // fault and keeps its detail.
        if (provisioned.reason === 'local_refused') {
          const denial = localRefusalToToolDenial(provisioned.refusal);
          if (denial) return { ok: false, reason: denial };
        }
        return { ok: false, reason: 'provision_failed', cause: provisioned.detail ?? provisioned.reason };
      }

      recordSessionActivity({ workspaceId: row.id, now: nowMs });

      return {
        ok: true,
        sandboxId: provisioned.sandboxId,
        resumed: provisioned.resumed,
        // The session the sandbox belongs to — what every post-run hook
        // (storage measurement, activity feed) is keyed by.
        workspaceId: row.id,
        // The CALLER's surface agent page (the conversation this run came
        // through) — purely descriptive per-agent attribution for the usage
        // breakdown, never a billing/payer key. A session hosts MANY
        // conversations (with any of the drive's agents, or the global
        // assistant) and has no agent page of its own; the payer is resolved
        // from the session's own driveId/ownerId (`resolveBillingSession`
        // below), never from this field.
        pageId: input.agentPageId,
      };
    },
    /**
     * Re-open the machine `acquireSandbox` just returned the address of.
     *
     * Routed through the host REGISTRY rather than straight at the Sprites
     * client, which is what makes an agent tool call reach a user's own
     * computer without a single change to any tool runner: the runner still
     * asks for an `ExecutableSandbox` by id and still drives `runCommand` /
     * `writeFiles` / `readFileToBuffer` on it. A local env holds no
     * `drive_envs.sandboxId` (invariant 9), so its address is derived
     * (`local-env:<envId>`) and the registry's parse — not a database read —
     * decides which substrate answers.
     *
     * The PRINCIPAL is bound here, from the acting request, because this is
     * the layer that has one: it is signed into every grant the machine
     * receives and it is what the owner's local ask prompt names.
     */
    reconnect: async (sandboxId, principal) => {
      if (parseLocalEnvSandboxId(sandboxId) === null) return (await getSandboxClient()).get({ sandboxId });
      const host = await resolveSandboxHostForSandboxId(sandboxId, {
        userId: principal.userId,
        sessionId: principal.workspaceId,
        conversationId: principal.conversationId,
      }, principal.assistant ? actor : undefined);
      const handle = await host.attach({ sandboxId });
      return handle === null ? null : adaptSandboxHandleToExecutableSandbox(handle);
    },
    quota: {
      acquireSlot: acquireCodeExecutionSlot,
      releaseSlot: releaseCodeExecutionSlot,
    },
    buildEnv: defaultBuildEnv,
    audit: (input) => writeCodeExecutionAudit({ input }),
    // Activity-visibility seam: stream a successful bash run into the live PTY
    // feed of every shell in this session, so a human watching one of them sees
    // what the agent just did on the sandbox they share. The realtime handler
    // for this has been in place (and tested) since the bridge re-key; this
    // wiring is what makes it reachable. Best-effort — `notifyShellAgentActivity`
    // logs and swallows its own errors, and the runner fires it unawaited.
    // Opportunistic storage measurement. Supplied HERE rather than called from
    // `acquireSandbox`, because the runner fires this seam from `release` — in a
    // `finally`, AFTER the op — and the timing is the whole point: measuring
    // before the op records the pre-write footprint and then lets the throttle
    // suppress the post-write one, so an agent that writes 5 GB stays invisible
    // until the throttle lapses. The seam's own comment says so; an earlier pass
    // of this PR wired a pre-op call anyway and reintroduced exactly that.
    measureStorage: ({ sandbox, workspaceId }) =>
      measureWarmSessionStorage({
        workspaceId,
        // The exec client exposes `runCommand`; the measurement seam speaks the
        // host's `exec`. One adapter here beats widening either contract.
        //
        // `spriteInstanceId` comes off THIS sandbox — the one the tool run
        // acquired and just used — because that is the disk `du` will walk.
        // Reading it from the session row instead would name whatever generation
        // is current at persist time, which is not necessarily this one.
        attach: async () => ({
          exec: (args) => sandbox.runCommand(args),
          spriteInstanceId: sandbox.spriteInstanceId,
        }),
      }),
    // `ShellActivityEventPayload.sessionId` is the web→realtime SHELL-BRIDGE
    // wire field. Realtime deploys before web on Fly, so renaming it would need
    // its own accept-both window; it is not part of this rename's inventory, so
    // the workspace id is mapped onto the existing wire name at the boundary.
    notifyShellActivity: ({ workspaceId, ...rest }) => notifyShellAgentActivity({ sessionId: workspaceId, ...rest }),
    // Injection seam (DEFENSE-IN-DEPTH, fail-open): screen untrusted tool output
    // through the built-in heuristic classifier before it becomes a model message.
    // Annotates flagged content (never blocks); a classifier error fails open. A
    // model-based classifier can replace `heuristicInjectionClassifier` here.
    screenOutput: (text) =>
      screenToolOutput({
        text,
        classifier: heuristicInjectionClassifier,
        onFlagged: (verdict) =>
          loggers.ai.warn?.('Sandbox tool output flagged by injection seam (annotated, not blocked)', {
            label: verdict.label,
          }),
        onError: (error) =>
          loggers.ai.error(
            'Sandbox injection classifier errored (failing open)',
            error instanceof Error ? error : new Error(String(error)),
          ),
      }),
    now: () => new Date(),
    logger: loggers.ai,
    // Meter this run's active-runtime cost against the SESSION's payer (its
    // own drive owner, or the session's own owner for a global-assistant
    // session) — never the caller's surface drive/agent page.
    billing: defaultSandboxBillingDeps,
    // Cheap billing-attribution resolve (`withMachineBilling` calls this
    // BEFORE gating, so a credit-exhausted payer is denied without waking a
    // hibernating sandbox): goes through the SAME `resolveOrProvisionSession`
    // `acquireSandbox` above uses, rather than a bare `findSessionForConversation`
    // read, so a session-less global conversation is auto-provisioned HERE,
    // before the credit gate — not down in `run()`, unmetered.
    //
    // `attempted: false` (never global, or the conversation doesn't exist) is
    // safe to fall through as `null` — nothing could ever auto-provision
    // here, so `acquireSandbox` will independently deny the exact same way,
    // on every retry, forever. `attempted: true` (a global conversation's
    // auto-provision was tried and failed) is NEVER safe to fall through,
    // for ANY of its reasons: every one is racy or retryable by nature (a
    // session-cap race, a transient spawn fault, a lost claim) — a
    // concurrent sibling call, or a bare retry of THIS SAME call, can
    // succeed where this attempt didn't. By the time `acquireSandbox` runs
    // moments later, that could already have happened — its own resolution
    // would then succeed and execute unmetered against a session billing
    // already gave up on. Fail the whole call closed instead of trusting a
    // second, independent resolution to agree with the first (review
    // findings — P1, PR #2314, both rounds: session_limit_reached fell
    // through unmetered first, then spawn_failed did too).
    resolveBillingSession: async (ctx) => {
      // A NAMED environment bills the ENVIRONMENT's drive, not the
      // conversation's (leaf D). That keeps a drive environment billed to that
      // drive's owner exactly as it is today when a session is spawned into it
      // from the sidebar — the conversation that happens to be driving it does
      // not change who pays. Resolved through the SAME find-or-spawn
      // `acquireSandbox` is about to use, so billing can never see a different
      // session from the one that runs.
      const target = ctx.environment;
      if (target?.kind === 'environment') {
        if (ctx.userId !== actor.userId) return null;
        const ensured = await ensureEnvironmentSession({ actor, envId: target.id, driveId: target.substrate === 'local' ? null : target.driveId });
        if (!ensured.ok) return environmentSessionDenial(ensured);
        if (ctx.conversationKind === 'global' && !(await resolveAssistantWorkspaceAccess(actor, ensured.session, ctx)).ok) {
          return { deny: 'no_drive_access' };
        }
        return { workspaceId: ensured.session.id, driveId: target.driveId, ownerId: ensured.session.ownerId, ...(target.substrate === 'local' && { ownComputer: true }) };
      }
      if (!ctx.conversationId || ctx.userId !== actor.userId) return null;
      const resolved = await ownSession(ctx.conversationId, ctx);
      if (resolved.ok) {
        const row = resolved.session;
        // Asked of the session's own environment row, never of the descriptive context.
        const env = row.envId ? await (await getDriveEnvStore()).findById(row.envId) : null;
        const onOwnComputer = env?.substrate === 'local' && { ownComputer: true };
        if (ctx.conversationKind === 'global') {
          const access = await resolveAssistantWorkspaceAccess(actor, row, ctx);
          if (!access.ok) return { deny: 'no_drive_access' };
          return { workspaceId: row.id, driveId: access.driveId, ownerId: row.ownerId, ...onOwnComputer };
        }
        return { workspaceId: row.id, driveId: row.driveId, ownerId: row.ownerId, ...onOwnComputer };
      }
      if (!resolved.attempted) return null;
      return {
        deny: resolved.reason === 'session_limit_reached' ? 'session_limit_reached' : 'provision_failed',
        cause: resolved.reason,
      };
    },
    // Sprites Platform Alignment 5-2: checkpoint the sandbox filesystem before
    // an agent bash batch runs (fail-open, at most once per turn — see
    // checkpoint-policy.ts). State is in-process, keyed by sandboxId; a
    // process restart simply re-checkpoints on the next batch, which is
    // harmless (COW, ~300ms).
    checkpoint: {
      isEnabled: isCheckpointBeforeAgentBatchEnabled,
      getState: getCheckpointState,
      recordCheckpoint,
      createCheckpoint: ({ sandbox, comment }) => sandbox.createCheckpoint(comment),
    },
  };
}

/**
 * Lazily stamp a stable turn id onto `context` the first time it's read, then
 * return it. `context` is the SAME object reference for every tool call
 * within one streamText run, so this stamps once per agent turn and every
 * later bash call in the run sees the value already set. Undefined `context`
 * (no tool-execution context at all) stays undefined — there is nothing to
 * stamp onto.
 */
function stampTurnId(context: ToolExecutionContext | undefined): string | undefined {
  if (!context) return undefined;
  context.turnId ??= crypto.randomUUID();
  return context.turnId;
}

/**
 * IO dependencies for resolving the sandbox actor context. Injected so the
 * function can be unit-tested without a real database connection.
 */
export interface ResolveSandboxActorContextDeps {
  findDrive: (driveId: string) => Promise<{ ownerId: string; orgId: string | null } | undefined>;
  findPageDriveId: (pageId: string) => Promise<string | undefined>;
  resolveAssistant: typeof resolveUserAssistantIdentity;
  findUser: (userId: string) => Promise<{ subscriptionTier: string | null } | undefined>;
  getActorInfo: (userId: string) => Promise<{ actorEmail: string; actorDisplayName?: string }>;
  /** The conversation's bound session (null = unbound) — the payer source for GLOBAL conversations. */
  findSessionForConversation: (
    conversationId: string,
  ) => Promise<{ driveId: string | null; ownerId: string; envId?: string | null } | null>;
  /**
   * The facts of the environment a bound session runs in — what the own
   * address is called in the directory and on every result. Optional so a
   * test that does not care about environments need not stub it; absent (or
   * failing) leaves the own sandbox described generically, never refused.
   */
  findSessionEnvironment?: (envId: string) => Promise<SessionEnvironment | null>;
  /** Is a bound session's env the payer's Home env? Asked only when their plan covers nothing else. Absent: no. */
  isHomeEnv?: (ref: HomeEnvRef) => Promise<boolean>;
}

const defaultResolveDeps: ResolveSandboxActorContextDeps = {
  findDrive: (driveId) =>
    db.query.drives.findFirst({ where: eq(drives.id, driveId), columns: { ownerId: true, orgId: true } }),
  findPageDriveId: async (pageId) => {
    const row = await db.query.pages.findFirst({
      where: eq(pages.id, pageId),
      columns: { driveId: true },
    });
    return row?.driveId ?? undefined;
  },
  resolveAssistant: resolveUserAssistantIdentity,
  findUser: (userId) =>
    db.query.users.findFirst({ where: eq(users.id, userId), columns: { subscriptionTier: true } }),
  getActorInfo,
  findSessionForConversation,
  findSessionEnvironment: async (envId) => {
    const { findSessionEnvironmentFacts } = await import('@/lib/drive-envs/drive-envs-runtime');
    return findSessionEnvironmentFacts(envId);
  },
  isHomeEnv: isHomeEnvOfDrive,
};

/**
 * Factory that creates the actor-context resolver with injected deps. The
 * default export (`resolveSandboxActorContext`) wires the real DB implementations;
 * pass fakes in tests.
 *
 * BOUND SESSION first, for every chat source — its driveId/ownerId are the
 * payer coordinates provisioning will actually use. Unbound conversations
 * fall back to the Home drive for the person's own assistant, else to the agent
 * page's drive (this path only shapes the eventual no_session denial); no
 * driveId fails closed.
 */
export function createResolveSandboxActorContext(
  deps: ResolveSandboxActorContextDeps = defaultResolveDeps,
): ResolveSandboxContext {
  return async (context) => {
    const userId = context?.userId;
    const conversationId = context?.conversationId;
    if (!userId) return { error: 'Code execution requires an authenticated user.' };
    if (!conversationId) return { error: 'Code execution requires a conversation.' };

    const turnId = stampTurnId(context);
    const assistant = await deps.resolveAssistant(toolActor(context), conversationId);

    // Which drive/owner the sandbox will ACTUALLY charge and authorize
    // against: the conversation's BOUND SESSION first, for EVERY chat source
    // (review #2326, two rounds) — provisioning and billing key on the bound
    // session's own coordinates, so gating on anything else diverges:
    //
    //  - An unbound assistant conversation supplies the owner's Home payer.
    //    Target resolution replaces these coordinates for a saved or explicit
    //    environment. The viewed drive never decides the payer.
    //  - A PAGE conversation can be hosted in a driveless Global session
    //    too (`create-conversation-in-workspace.ts`: a global session may
    //    host any accessible agent), where the payer is the SESSION's
    //    owner, not the agent's drive owner. Only an UNBOUND page
    //    conversation falls back to the agent/location drive — and that
    //    path never reaches provisioning (`resolveOrProvisionSession`
    //    denies session-less page conversations), so the fallback only
    //    shapes the denial, never a grant. No driveId fails closed; don't
    //    assume global intent when the source type is absent.
    const session = await deps.findSessionForConversation(conversationId);
    // What the own address RUNS ON when the session was started in an
    // environment. Descriptive only — a failed read describes the sandbox
    // generically rather than refusing the call.
    const sessionEnvironment =
      session?.envId && deps.findSessionEnvironment
        ? await deps.findSessionEnvironment(session.envId).catch(() => null)
        : null;
    let driveId: string | undefined;
    let sessionOwnerId: string | undefined;
    if (session) {
      driveId = session.driveId ?? undefined;
      sessionOwnerId = session.ownerId;
    } else {
      // Owned Imago supplies its Home payer until target resolution applies
      // a saved or explicit environment.
      const agentPageId = context?.chatSource?.agentPageId;
      const imagoHomeDriveId = assistant?.homeDriveId ?? null;
      if (imagoHomeDriveId) {
        driveId = imagoHomeDriveId;
        sessionOwnerId = userId;
      } else {
        driveId =
          context?.locationContext?.currentDrive?.id ??
          (agentPageId ? await deps.findPageDriveId(agentPageId) : undefined);
        if (!driveId) {
          return { error: 'Code execution requires an active drive.' };
        }
      }
    }

    // `findDrive` only runs a real query when driveId is present (an
    // immediately-resolved undefined otherwise); it rides alongside
    // getActorInfo so both facts are in flight together.
    const [drive, actorInfo] = await Promise.all([
      driveId ? deps.findDrive(driveId) : Promise.resolve(undefined),
      deps.getActorInfo(userId),
    ]);
    if (driveId && !drive) return { error: 'Code execution requires an active drive.' };

    // The PAYER's tier, not the actor's (review #2326): the drive owner pays
    // for a drive-scoped session, the session's own owner for a driveless
    // global one — the same drive-owner ?? owner rule `canRunCode`'s tier
    // gate and billing already apply. Loading the ACTOR's tier here made
    // every quota check (`isSandboxAvailable` + the concurrency ceiling)
    // fail for a free-tier collaborator in a Pro-owned drive, despite
    // `canRunCode` having just authorized them against the payer. Sequenced
    // after the drive fetch because the payer's id IS the drive's owner.
    const payerId = drive?.ownerId ?? sessionOwnerId ?? userId;
    const payerRow = await deps.findUser(payerId);
    // WAL-9: an org drive's compute runs on the org's tier, not the lead's own plan.
    const tier = computeTierForDrive(drive, toPersonalSubscriptionTier(payerRow?.subscriptionTier), await isOrgLapsedForDrive(drive));
    const homeEnvId = await resolveHomeEnvId({ tier, envId: session?.envId, driveId }, deps.isHomeEnv ?? (async () => false));

    const base = {
      userId,
      conversationId,
      conversationKind: assistant ? ('global' as const) : ('page' as const),
      hasSession: session != null,
      ...(session?.envId ? { boundEnvironmentId: session.envId } : {}),
      requestOrigin: context?.requestOrigin,
      agentPageId: context?.chatSource?.agentPageId ?? context?.parentAgentId,
      actorEmail: actorInfo.actorEmail,
      actorDisplayName: actorInfo.actorDisplayName,
      aiProvider: context?.aiProvider,
      aiModel: context?.aiModel,
      tier,
      ...(homeEnvId ? { homeEnvId } : {}),
      turnId,
      ...(sessionEnvironment ? { sessionEnvironment } : {}),
      ...(context?.creditSpend?.automationRef ? { automationRef: context.creditSpend.automationRef } : {}),
    };

    // driveId present (a page agent's drive, or a global conversation bound
    // to a drive-scoped session): tenantId is the drive's owning account.
    // `ownerId` is the session's own owner where one is bound (global), else
    // the drive owner — either way the payer the call-time gate's
    // tier-eligibility check resolves against, never the acting user.
    if (driveId) {
      return { ...base, tenantId: drive!.ownerId, driveId, ownerId: sessionOwnerId ?? drive!.ownerId };
    }

    // Global AI with no (or a driveless) session: the session's owner is
    // their own isolation boundary. tenantId keeps the session key and quota
    // scopes user-owned; for the unbound case the payer-to-be is this user.
    return { ...base, tenantId: sessionOwnerId ?? userId, ownerId: sessionOwnerId ?? userId };
  };
}

/**
 * Resolve the actor context from the chat tool context: the conversation's bound
 * session, else the person's Home for their own assistant, else the agent page's
 * drive. The tenant is the drive's owning account (the cloud tenant
 * boundary) and the quota tier is the PAYER's subscription tier.
 No drive at all fails closed.
 */
export const resolveSandboxActorContext: ResolveSandboxContext =
  createResolveSandboxActorContext();

/**
 * The discovery read behind `list_environments` — both conditions (the caller
 * OWNS the machine, and it is visible to the global assistant) applied in SQL
 * by the store, never here. Loaded lazily so the chat pipeline does not import
 * the drive-env store at module load.
 *
 * **The environment gate is only consulted when local environments are
 * enabled.** With the flag off there are no reachable environments at all, so
 * the list is the conversation's own sandbox and nothing else — the same
 * answer the route gives as a 404, expressed as a list a model can read.
 */
export const productionListReachableEnvironments: ListReachableEnvironments = async (ctx, actor) => {
  // The promise is about the GLOBAL assistant specifically — the column, the
  // settings toggle and the changelog all say so. A page agent gets its own
  // sandbox and nothing else, and never learns that an environment exists.
  if (ctx.userId !== actor.userId) return [];
  if (!conversationMayReachPersistentEnvironments(ctx.conversationKind ?? 'page')) return [];
  // `LOCAL_ENVS_ENABLED` is applied PER SUBSTRATE inside the listing, not as a
  // short-circuit here: it gates personal hardware, never a drive's own cloud
  // sandbox. The origin is threaded so this asks exactly what resolution asks.
  const { listGlobalAssistantEnvironments } = await import('@/lib/drive-envs/drive-envs-runtime');
  return listGlobalAssistantEnvironments(actor, { requestOrigin: ctx.requestOrigin, agentPageId: ctx.agentPageId });
};

/**
 * The conversation's OWN sandbox as a resolved target (leaf C).
 *
 * Exported because callers that are NOT addressed share
 * `buildRealSandboxRunDeps`, and `acquireSandbox` refuses without a target.
 * They say so explicitly here rather than relying on a fallback: the whole
 * point of leaf C is that no layer has one.
 */
export function ownSandboxTarget(ctx: { conversationId: string; driveId?: string; sessionEnvironment?: SessionEnvironment }): SandboxEnvironmentTarget {
  return { id: ctx.conversationId, kind: 'conversation', label: ownSandboxLabel(ctx), driveId: ctx.driveId ?? null };
}

/** The own sandbox's name: the bound environment's when the session runs in one, else the generic label. */
function ownSandboxLabel(ctx: { sessionEnvironment?: SessionEnvironment }): string {
  return ctx.sessionEnvironment ? sessionEnvironmentLabel(ctx.sessionEnvironment) : OWN_SANDBOX_LABEL;
}

/**
 * When the conversation's OWN environment cannot be used, the refusal lists the
 * ones it could be moved to, so the assistant can propose one instead of
 * stalling. An explicit id that is refused gets no list: which of the reasons
 * applied is not said, and `list_environments` already answers it.
 */
export const productionResolveEnvironmentTarget: ResolveEnvironmentTarget = async (input) => {
  const { ctx, actor, environmentId } = input;
  const target = await resolveTarget(input);
  if (actor.userId !== ctx.userId || environmentId !== ctx.conversationId ||
    !conversationMayReachPersistentEnvironments(ctx.conversationKind ?? 'page')) return target;
  const resolved = target.ok ? (await refuseUnavailableComputer(ctx, actor, target.target)) ?? target : target;
  if (resolved.ok) return resolved;
  // Best effort: a failed listing must not replace the refusal it decorates.
  const reachableEnvironments = await listSwitchableEnvironments(actor, ctx).catch(() => []);
  return {
    ...resolved,
    ...(reachableEnvironments.length > 0 && { error: resolved.error + SWITCH_ENVIRONMENT_HINT }),
    reachableEnvironments,
  };
};

/**
 * Reach is not readiness: a computer the conversation is bound to stays in reach
 * while it is offline or paused, and the call would only fail later, in the
 * runner, where nothing knows of other environments. Refuse it here instead, in
 * the runner's own reason and words. Any other refusal is left to its own gate.
 */
async function refuseUnavailableComputer(
  ctx: SandboxActorContext,
  actor: AccessActor,
  target: SandboxEnvironmentTarget,
): Promise<EnvironmentRefusal | null> {
  const envId = ctx.boundEnvironmentId;
  if (!envId || target.substrate !== 'local') return null;
  const gate = await gateLocalEnvBind({ requester: actor, envId });
  let reason = gate.ok ? null : localRefusalToToolDenial(gate.refusal);
  let error = reason && DENIAL_MESSAGES[reason];
  // Paused is asked at signing, not at bind.
  if (gate.ok && (await (await getDriveEnvStore()).findLocalByEnvId(envId))?.pausedAt) {
    reason = 'local_server_denied';
    error = PAUSED_COMPUTER_MESSAGE;
  }
  return reason && error ? { ok: false, error, unavailable: { reason, environment: { id: target.id, label: target.label } } } : null;
}

/**
 * A Free assistant chat whose session dates from before Home: it is bound to no
 * environment, the plan gives it no machine of its own, and it never had one. It
 * runs in Home, like a new chat. Null leaves the chat's own sandbox as the target,
 * always when that sandbox was ever started: its files are there, not in Home.
 */
async function homeForMachinelessSession(
  ctx: SandboxActorContext,
  actor: AccessActor,
): Promise<Extract<Awaited<ReturnType<ResolveEnvironmentTarget>>, { ok: true }> | null> {
  if (!isFreeHomeComputeEnabled() || isSandboxAvailable(ctx.tier)) return null;
  const session = await findSessionForConversation(ctx.conversationId);
  if (!session || session.envId || session.sandboxId || session.spriteTornDownAt) return null;
  const home = await ensureHomeEnvForOwner(actor.userId, ctx.driveId ?? null);
  if (!home.ok) return null;
  const resolved = await resolveTarget({ ctx, actor, environmentId: home.envId });
  // Naming the placement lists Home once, as this conversation's own machine (`list_environments`).
  return resolved.ok ? { ...resolved, target: { ...resolved.target, preferredEnvironmentId: home.envId } } : null;
}

const resolveTarget: ResolveEnvironmentTarget = async ({ ctx, actor, environmentId }) => {
  if (actor.userId !== ctx.userId) return { ok: false, error: ENV_UNREACHABLE_MESSAGE };
  const assistant = conversationMayReachPersistentEnvironments(ctx.conversationKind ?? 'page');
  const own = environmentId === ctx.conversationId;
  if (!own && !assistant) return { ok: false, error: ENV_UNREACHABLE_MESSAGE };

  const usesDefault = own && assistant && ctx.hasSession === false;
  const selected = usesDefault ? await readAssistantEnvironmentDefault(actor.userId) : null;
  if (own && (!assistant || (!ctx.boundEnvironmentId && selected === null))) {
    if (assistant && ctx.driveId && (await imagoExcludedDriveIds(actor.userId, [ctx.driveId])).has(ctx.driveId)) {
      return { ok: false, error: ENV_UNREACHABLE_MESSAGE };
    }
    const target = { ...ownSandboxTarget(ctx), ...(usesDefault && { preferredEnvironmentId: null }) };
    // A Free payer has one machine, Home, and this conversation's session does not exist yet: it will be
    // placed there (`resolveOrProvisionSession`), so the gate is asked about that env and not about none.
    if (usesDefault && isFreeHomeComputeEnabled() && !isSandboxAvailable(ctx.tier)) {
      const home = await ensureHomeEnvForOwner(actor.userId);
      if (home.ok) {
        return {
          ok: true,
          target,
          payer: { driveId: home.homeDriveId, ownerId: actor.userId, tenantId: actor.userId, tier: ctx.tier, homeEnvId: home.envId, gateDriveId: home.homeDriveId },
        };
      }
    }
    if (assistant && !usesDefault) {
      const atHome = await homeForMachinelessSession(ctx, actor);
      if (atHome) return atHome;
    }
    return {
      ok: true,
      target,
      payer: { driveId: ctx.driveId, ownerId: ctx.ownerId ?? ctx.userId, tenantId: ctx.tenantId, tier: ctx.tier, homeEnvId: ctx.homeEnvId, gateDriveId: ctx.driveId },
    };
  }

  const { resolveAssistantEnvironment } = await import('@/lib/drive-envs/assistant-environment-policy');
  const env = selected !== null
    ? await resolveEligibleAssistantDefault(actor, selected, ctx)
    : await resolveAssistantEnvironment(actor, own ? ctx.boundEnvironmentId! : environmentId, ctx);
  if (selected !== null && !env) {
    return { ok: false, error: ASSISTANT_DEFAULT_UNAVAILABLE_MESSAGE, reason: ASSISTANT_DEFAULT_UNAVAILABLE };
  }
  if (!env || (own && !usesDefault && !environmentMatchesWorkspaceDrive(env, ctx.driveId))) {
    return { ok: false, error: ENV_UNREACHABLE_MESSAGE };
  }
  return {
    ok: true,
    target: {
      id: environmentId, kind: own ? 'conversation' : 'environment', label: env.label, driveId: env.driveId, substrate: env.substrate,
      ...(usesDefault && { preferredEnvironmentId: selected }),
    },
    payer: {
      driveId: env.driveId,
      ownerId: env.payer.payerId,
      tenantId: env.payer.payerId,
      tier: env.payer.tier,
      homeEnvId: env.homeEnvId,
      gateDriveId: env.substrate === 'local' ? undefined : env.driveId,
    },
  };
};

/** Discovery uses the same eligibility rules as an operation. */
export const productionSandboxDiscoveryGate: SandboxGate = async (ctx, actor) => {
  const own = await productionResolveEnvironmentTarget({ ctx, actor, environmentId: ctx.conversationId });
  const direct = own.ok
    ? await productionSandboxGate({ ...ctx, homeEnvId: undefined, ...own.payer, driveId: own.payer.gateDriveId }, actor)
    : { ok: false as const, reason: 'no_drive_access' as const, error: ENV_UNREACHABLE_MESSAGE };
  if (direct.ok || direct.reason === 'kill_switch_off') return direct;
  const environments = await productionListReachableEnvironments(ctx, actor);
  return environments.length > 0 ? { ok: true } : direct;
};

/** The shared call-time gate binding — kill-switch, canRunCode, quota preflight. */
export const productionSandboxGate: SandboxGate = async (ctx, actor) => {
  if (actor.userId !== ctx.userId) {
    return { ok: false, reason: 'error', error: 'Code execution could not be authorized.' };
  }
  const decision = await gateSandboxToolCall({
    actor,
    driveId: ctx.environment?.substrate === 'local' ? undefined : ctx.driveId,
    ownerId: ctx.ownerId,
    tenantId: ctx.tenantId,
    requestOrigin: ctx.requestOrigin,
    agentPageId: ctx.agentPageId,
    tier: ctx.tier,
    homeEnvId: ctx.homeEnvId,
  });
  if (!decision.ok) {
    loggers.ai.warn('Sandbox access denied', {
      reason: decision.reason, conversationId: ctx.conversationId, turnId: ctx.turnId, environmentId: ctx.environment?.id,
    });
  }
  return decision;
};

/**
 * Production sandbox tools, fully wired. Registered behind the default-OFF
 * CODE_EXECUTION kill-switch — importing this object does not expose anything
 * by itself.
 */
export function buildSandboxTools(): {
  list_environments: Tool;
  bash: Tool;
  writeFile: Tool;
  readFile: Tool;
  editFile: Tool;
} {
  return createSandboxTools({
    runDeps: (actor) => buildRealSandboxRunDeps({ actor }),
    resolveContext: resolveSandboxActorContext,
    gate: productionSandboxGate,
    gateDiscovery: productionSandboxDiscoveryGate,
    listEnvironments: productionListReachableEnvironments,
    resolveEnvironment: productionResolveEnvironmentTarget,
    resolveAccountRelay: productionAccountRelayResolver,
  });
}
