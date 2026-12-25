/**
 * Production wiring for the agent-workspace services (`@pagespace/lib`
 * services/agent-workspaces) — DI of the DB-backed stores, the Sprites host, the
 * squat-guarded conversation creators, and the permission/capability lookups.
 *
 * ZERO decision logic lives here, by mandate: every `if` below turns a null
 * into another null (no page → no page permission to fetch; no drive → no
 * drive-scoped authorization input). Anything that WEIGHS these facts lives in
 * `packages/lib/src/agent-workspaces/` (the pure deciders/planners) and is
 * executed by the services this module merely binds.
 *
 * Mirrors the `apps/web/src/lib/machines/*-runtime.ts` discipline: lazy
 * memoized async singletons for the store and the Sprites host (the
 * `@fly/sprites` SDK is ESM/Node-24-only and must never be statically
 * imported), `build<Verb>Deps` functions that adapt store methods one-by-one so
 * the deps surface stays the narrow `Pick<>` each service declared, and entry
 * wrappers that return result unions — never throws — for the routes to map.
 */

import { db } from '@pagespace/db/db';
import { and, eq, inArray, sql } from '@pagespace/db/operators';
import { conversations } from '@pagespace/db/schema/conversations';
import { agentWorkspaceNodes } from '@pagespace/db/schema/agent-workspace-nodes';
import { drives } from '@pagespace/db/schema/core';
import { loggers } from '@pagespace/lib/logging/logger-config';
import { checkSessionConcurrency } from './session-concurrency';
import {
  refreshSessionStorageMeasurement,
  shouldRefreshMeasurement,
  SESSION_STORAGE_MEASUREMENT_THROTTLE_MS,
} from '@pagespace/lib/services/sandbox/sandbox-storage-measure';
import type { SandboxHandle } from '@pagespace/lib/services/sandbox/sandbox-host';
import { getSandboxHost } from './sandbox-host-runtime';
import { ensureEnvSandboxForSession, ensureHomeEnvInDrive, gateLocalEnvBind, getDriveEnvStore } from '@/lib/drive-envs/drive-envs-runtime';
import { canRunCode, isCodeExecutionEnabled } from '@pagespace/lib/services/sandbox/can-run-code';
import {
  decideFullEgressEnablement,
  isContainmentVerified,
} from '@pagespace/lib/services/sandbox/containment';
import { getSandboxSessionSecret } from '@pagespace/lib/services/sandbox/machine-session-manager';
import { resolveSandboxNetworkOptions } from '@pagespace/lib/services/sandbox/network-options';
import { getConfiguredEgressIpTag } from '@pagespace/lib/services/sandbox/egress-ip';
import {
  spawnAgentSession,
  endAgentSession,
  renameAgentSession,
  listAgentSessions,
  toAgentSessionDTO,
  type SpawnAgentSessionResult,
  type EndAgentSessionResult,
} from '@pagespace/lib/services/agent-workspaces/agent-workspaces';
import {
  createDbAgentSessionStore,
  type AgentSessionListFilter,
  type AgentSessionRecord,
  type AgentSessionStore,
} from '@pagespace/lib/services/agent-workspaces/agent-workspaces-store';
import {
  ensureAgentSessionSandbox,
  type EnsureAgentSessionSandboxResult,
} from '@pagespace/lib/services/agent-workspaces/agent-workspace-sprite';
import {
  checkAgentSessionAccess,
  checkAgentSessionEndAccess,
  type AgentSessionAccessCheck,
  type AgentSessionAccessDeps,
} from '@pagespace/lib/services/agent-workspaces/agent-workspace-access';
import {
  resolveSessionTenantId,
  resolveDriveMembership,
  canRunCodeForSession,
} from '@pagespace/lib/services/agent-workspaces/agent-workspace-tenant';
import {
  MAX_ACTIVE_WORKSPACES_PER_OWNER,
  nextUniqueSessionName,
  type AgentSessionDTO,
} from '@pagespace/lib/agent-workspaces/session-contract';
import {
  decideAgentSessionAccess,
  sessionHostsAgentsFromAnyDrive,
} from '@pagespace/lib/agent-workspaces/decide-workspace-access';
import { MAX_SESSION_CONVERSATIONS } from '@pagespace/lib/agent-workspaces/plan-spawn-worker';
import { resolveDevPreviewHolder } from '@pagespace/lib/services/sandbox/preview/dev-preview-core';
import { provisionHomeDriveIfNeeded } from '@pagespace/lib/onboarding/home-drive';
import { imagoExcludedDriveIds } from '@pagespace/lib/agents/imago-reach';
import { readAssistantEnvironmentDefault, resolveEligibleAssistantDefault } from '@/lib/drive-envs/assistant-environment-default';
import { getHomeDrive } from '@pagespace/lib/services/drive-service';
import { findOwnImagoHomeDriveId } from '@/lib/ai/core/imago-agent-context';
import { requestDevPreviewWatch } from '@/lib/dev-preview/detection-trigger';
import { broadcastSessionUpdated } from '@/lib/websocket/agent-workspace-events';
import { conversationRepository } from '@/lib/repositories/conversation-repository';
import { emitConversationLifecycle, type BumpedConversationRow } from '@/lib/repositories/conversation-rev';
import { pageForNewAssistantChat } from '@/lib/conversations/new-assistant-chat';
import { resolveOrCreateConversation } from '@/lib/repositories/resolve-or-create-conversation';
import { countOpenConversations } from '@/lib/agent-workspaces/conversation-cap';
import { ConversationUnavailableError, createConversationInSessionWith } from '@/lib/agent-workspaces/create-conversation-in-workspace';
import { conversationPageId } from '@pagespace/lib/conversations/conversation-page';
import { namedAgentPage } from '@pagespace/lib/agent-workspaces/redact-conversation-listing';
import { viewableAgentPages, viewerCanViewPageOf } from './viewable-agent-pages';
import { createId } from '@paralleldrive/cuid2';
import { admit, expel } from '@pagespace/lib/agent-workspaces/workspace-membership';
import { resolveLiveSandboxId } from '@pagespace/lib/services/agent-workspaces/workspace-status';
import { findWorkspaceOfChat } from '@pagespace/lib/services/agent-workspaces/workspace-membership-store';
import type { DbExecutor } from '@pagespace/lib/services/agent-workspaces/workspace-node-store';
import {
  applyWorkspaceMembershipWrite,
  destroyWorkspaceTree,
  type WithinNodeWrite,
} from '@/lib/agent-workspaces/workspace-node-runtime';
import {
  closeConversationInSessionWith,
  dismissOutcomeOf,
  type CloseConversationOutcome,
} from '@/lib/agent-workspaces/close-conversation-in-workspace';
import {
  reopenConversationInSessionWith,
  type ReopenConversationOutcome,
} from '@/lib/agent-workspaces/reopen-conversation-in-workspace';
import {
  claimConversationInSessionWith,
  type AdmitConversationOutcome,
  type ClaimConversationOutcome,
  type ClaimConversationInSessionDeps,
} from '@/lib/agent-workspaces/claim-conversation-in-workspace';
import { type AccessActor, automationActor, inDrives } from '@pagespace/lib/permissions/access-actor';
import { countCreated, countNotCreated, type Caller, type CreationPoint } from '@/lib/monitoring/conversation-use';

export { isCodeExecutionEnabled };

/**
 * The most NOT-ENDED sessions one owner may hold. Spawn is deliberately
 * instant and free (no sandbox), which meant the live-sandbox concurrency
 * quota never applied to it — an authorized caller could mint unbounded rows
 * (review M6/F4). `spawnSession` below passes it as `spawnAgentSession`'s
 * REQUIRED `maxActiveSessions` dep (review #2261/2), and the route imports it
 * for its own advisory pre-check.
 *
 * A RE-EXPORT of the one contract constant, not a second number: the store's
 * listing LIMIT is the same `MAX_ACTIVE_WORKSPACES_PER_OWNER`, which is what
 * makes "a listing never truncates an owner's real set" structural rather
 * than a two-constants-kept-equal-by-hand invariant (epic Phase 1, D7).
 */
export { MAX_ACTIVE_WORKSPACES_PER_OWNER as MAX_ACTIVE_SESSIONS_PER_OWNER } from '@pagespace/lib/agent-workspaces/session-contract';

// ---------------------------------------------------------------------------
// Lazy singletons — the store reconnects to one DB pool; the host is stateless.
// Both are built on first use so importing this module does no DB or SDK work.
// ---------------------------------------------------------------------------

let sessionStorePromise: ReturnType<typeof createDbAgentSessionStore> | null = null;

export function getAgentSessionStore(): Promise<AgentSessionStore> {
  sessionStorePromise ??= createDbAgentSessionStore();
  return sessionStorePromise;
}

// The Sprites host now lives in `sandbox-host-runtime.ts` — see that module for
// why (both Sprite-holder runtimes need it, and this one needs the env runtime,
// which would make the pair a cycle). Re-exported so its importers do not churn.
export { getSandboxHost };

// ---------------------------------------------------------------------------
// Row-fact lookups (null-plumbing only)
// ---------------------------------------------------------------------------

/** The owner's not-ended session count — the spawn ceiling's input (store.countActive). */
export async function countActiveSessionsForOwner(ownerId: string): Promise<number> {
  return (await getAgentSessionStore()).countActive(ownerId);
}

export async function findSessionRecord(workspaceId: string): Promise<AgentSessionRecord | null> {
  return (await getAgentSessionStore()).findById(workspaceId);
}

// ---------------------------------------------------------------------------
// Access
// ---------------------------------------------------------------------------

function buildAccessDeps(): AgentSessionAccessDeps {
  return {
    findSession: async (workspaceId) => {
      const row = await findSessionRecord(workspaceId);
      if (!row) return null;
      return { ownerId: row.ownerId, driveId: row.driveId };
    },
    resolveDriveMembership,
    canRunCode: canRunCodeForSession,
  };
}

export async function checkSessionAccess(
  requester: AccessActor,
  workspaceId: string,
): Promise<AgentSessionAccessCheck> {
  return checkAgentSessionAccess({ requester, workspaceId, deps: buildAccessDeps() });
}

/**
 * The same ONE pure decision, applied BEFORE a row exists — the spawn path's
 * subject is the session about to be minted (`ownerId` = the requester,
 * `driveId` = where it will live; there is no id yet, and the decision never
 * needs one). This gathers the identical facts `buildAccessDeps` gathers and
 * hands them to `decideAgentSessionAccess`; no extra rule exists here.
 */
export async function checkAccessForSubject(
  requester: AccessActor,
  subject: { ownerId: string; driveId: string | null },
): Promise<AgentSessionAccessCheck> {
  const requesterId = requester.userId;
  const deps = buildAccessDeps();
  const driveMembership =
    subject.driveId === null
      ? null
      : await deps.resolveDriveMembership({ actor: requester, driveId: subject.driveId });
  return decideAgentSessionAccess({
    requesterId,
    session: subject,
    driveMembership,
  });
}

export async function checkSessionEndAccess(
  requester: AccessActor,
  workspaceId: string,
): Promise<AgentSessionAccessCheck> {
  return checkAgentSessionEndAccess({
    requester,
    workspaceId,
    deps: buildAccessDeps(),
  });
}

/**
 * May `requesterId` CLOSE a shell in this workspace, as far as the machine it
 * runs on is concerned? For a workspace on a LOCAL environment the terminal is
 * a process on one person's own computer ([D-6]): only that machine's owner
 * may end it — session-end access (which lets a drive owner/admin end a
 * worker) is not control over someone else's computer. Ownership ONLY, no
 * capability or liveness, so — like every close — it survives a lost
 * `canRunCode` or a disconnected machine. Any other workspace: allowed.
 */
export async function checkLocalShellCloseAccess(input: { workspaceId: string; requesterId: string }): Promise<{ allowed: boolean }> {
  const session = await findSessionRecord(input.workspaceId);
  if (!session?.envId) return { allowed: true };
  const store = await getDriveEnvStore();
  const env = await store.findById(session.envId);
  if (!env || env.substrate !== 'local') return { allowed: true };
  const machine = await store.findLocalByEnvId(session.envId);
  // No machine identity left (its owner was erased): no terminal can run there, so there is nothing to protect.
  if (!machine) return { allowed: true };
  return { allowed: machine.ownerId === input.requesterId };
}

// ---------------------------------------------------------------------------
// Lifecycle
// ---------------------------------------------------------------------------

/*
 * `withSessionListingLock` USED TO BE HERE, with its retry budget, its
 * `SessionListingLockBusyError`, and its dedicated-connection advisory lock.
 *
 * It existed to serialize every operation that consumed or freed a workspace's
 * open-listing slot — create, close, reopen, and the History delete's
 * never-empty guard — because the cap was a `SELECT count(*)` over
 * `conversations` and the write it guarded was a different statement on a
 * different row. Four call sites each had to remember to take it, and it had to
 * live on a SEPARATE POOL to avoid deadlocking against the very queries it was
 * protecting (`db.ts`'s `getAdvisoryLockPool` warns about exactly that hazard).
 *
 * Membership is one table now, and the cap is a count over the tree inside the
 * transaction that writes the tree — so the serialization is the lock that
 * write already takes (`withWorkspaceLock`, per workspace, in the
 * transaction). One lock for one invariant, and no call site can forget it
 * because there is no call site: it is inside the funnel.
 */

/**
 * THE MEMBERSHIP WRITE, wired.
 *
 * Every path that puts a conversation into a workspace — a fresh mint, a claim
 * of an existing thread, a worker an agent spawned — lands here, and here is one
 * call: `admit` decided against the tree, persisted by
 * `applyWorkspaceMembershipWrite` inside the workspace's own locked
 * transaction. `conversations.workspaceId` is no longer written by anything.
 *
 * `within` is the transaction's other half — the conversation row itself, on
 * the create path. Passing it through rather than running it beside this call
 * is what makes a thread and its membership one commit.
 */
async function admitConversationNode(input: {
  conversationId: string;
  workspaceId: string;
  /** The acting HUMAN's credential: a NEW binding is gated on their access (sign-in policy included). */
  actor: AccessActor;
  excludeTargetId?: string;
  /**
   * WHERE the caller wants it, when a human picked a pane. Only a preference —
   * `open()` still refuses a pane it may not give up — but without it the policy
   * falls to "the first pane that qualifies", which is the wrong one the moment
   * a workspace has two empty panes: the agent lands somewhere the user did not
   * point at and their own pane stays empty.
   *
   * Distinct from `newNodeId` below, which stays server-minted: the client is
   * authoritative about which EXISTING pane it means, and has no business
   * naming a node this write may have to create.
   */
  activeNodeId?: string;
  within?: WithinNodeWrite;
}): Promise<AdmitConversationOutcome> {
  const result = await applyWorkspaceMembershipWrite({
    workspaceId: input.workspaceId,
    actor: input.actor,
    run: (nodes) =>
      admit(nodes, {
        target: { kind: 'chat', id: input.conversationId },
        // Server-minted, unlike every other id in this model: there is no
        // client here to author one, and nothing is applying this write
        // optimistically.
        newNodeId: createId(),
        newSplitId: createId(),
        ...(input.excludeTargetId === undefined ? {} : { excludeTargetId: input.excludeTargetId }),
        ...(input.activeNodeId === undefined ? {} : { activeNodeId: input.activeNodeId }),
      }),
    ...(input.within === undefined ? {} : { within: input.within }),
  });

  if (result.status === 'refused') {
    if (result.code === 'session_full') return 'session_full';
    if (result.code === 'bound_elsewhere') return 'bound_elsewhere';
    return 'refused';
  }
  // Unreachable: a membership write's `baseRev` IS the rev the lock read.
  // Named rather than folded in, so a `stale` appearing here reads as "the
  // funnel stopped deciding under the lock", which is a bug.
  if (result.status === 'stale') return 'refused';
  // The chat-target index refused it: the conversation is bound to a node in
  // another workspace. Answered as the refusal it is rather than folded into
  // `refused`, because a caller can act on the difference.
  if (result.status === 'conflict') return 'bound_elsewhere';

  if (!result.changed) return 'already_a_member';

  // New work landing in an ENDED workspace reopens its listing — the ONE hook
  // every admission shares (worker spawns, the HTTP claim route, the global
  // auto-bind), so a workspace can never hold fresh work while hidden from the
  // sidebar (issue #2335). Best-effort by design: the membership already
  // committed above, so a reopen failure must never surface as a creation
  // failure — the caller would treat an already-admitted conversation as
  // unavailable and retry into a `SessionFullError` on its own successful bind
  // (review finding — coderabbitai, PR #2336).
  await reopenEndedSessionListing(input.workspaceId).catch((error) => {
    loggers.api.warn('Failed to reopen ended session listing after a successful admission', {
      workspaceId: input.workspaceId,
      conversationId: input.conversationId,
      error: error instanceof Error ? error.message : String(error),
    });
  });
  return 'admitted';
}

/**
 * The membership deps every path into a workspace shares.
 *
 * `countActiveConversations` is gone from this surface entirely, and its
 * absence is the point: the cap is decided by `admit` against the tree it is
 * about to write, inside one locked transaction, so there is no longer a count
 * that could be read here and acted on a moment later.
 */
function buildClaimDeps(actor: AccessActor): ClaimConversationInSessionDeps<DbExecutor> {
  return {
    findConversation: async (conversationId) => {
      const row = await conversationRepository.getConversation(conversationId);
      if (!row) return null;
      return {
        userId: row.userId,
        type: row.type,
        contextId: row.contextId,
        isActive: row.isActive,
      };
    },
    // MEMBERSHIP, from the tree. One lookup on the global chat-target index —
    // the successor to reading `conversations.workspaceId`.
    findWorkspaceOfConversation: (conversationId) => findWorkspaceOfChat(db, conversationId),
    findAgentDriveId: async (agentPageId) => {
      const agent = await conversationRepository.getAiAgent(agentPageId);
      return agent?.driveId ?? null;
    },
    findSession: async (workspaceId) => {
      const row = await findSessionRecord(workspaceId);
      if (!row) return null;
      const drive =
        row.driveId === null
          ? null
          : ((await db.query.drives.findFirst({
              where: eq(drives.id, row.driveId),
              columns: { kind: true, ownerId: true },
            })) ?? null);
      return {
        driveId: row.driveId,
        endedAt: row.endedAt,
        hostsAgentsFromAnyDrive: sessionHostsAgentsFromAnyDrive({ session: row, drive }),
      };
    },
    isOwnImagoPage: async (agentPageId) => (await findOwnImagoHomeDriveId(actor.userId, agentPageId)) !== null,
    admitConversation: (input) => admitConversationNode({ ...input, actor }),
  };
}

/**
 * WHICH WORKSPACE HOLDS THIS THREAD — the membership read, and the successor to
 * every `conversations.workspaceId` lookup in the app.
 *
 * One row on the node table's global chat-target index, which is UNIQUE: "a
 * thread has one workspace" is the database's rule now rather than a column two
 * writers could disagree about.
 */
export async function findWorkspaceOfConversation(conversationId: string): Promise<string | null> {
  return findWorkspaceOfChat(db, conversationId);
}

/**
 * Withdraw a session's end-intent (`planSessionReopen` — `endedAt` only, the
 * confirmed-kill stamp stays; see its doc for why) when new work is admitted
 * into it. CAS-guarded on the `endedAt` this read observed, so a concurrent
 * re-end is never silently erased.
 *
 * **ONLY IF THE WORKSPACE ACTUALLY HOLDS A TREE**, and that clause is the other
 * half of `destroyWorkspaceTree`'s `requireEnded`. This runs AFTER the
 * admission's transaction has committed and released the workspace lock — it
 * has to, because a reopen failure must never surface as a creation failure for
 * a conversation that is already a member (review finding, PR #2336) — so a
 * concurrent `endSession` can take the lock in between and destroy the tree the
 * admission just wrote. `requireEnded` catches the interleaving where the
 * reopen lands first; this catches the one where it lands last.
 *
 * Without it that ordering produces the worst of the three possible outcomes: a
 * workspace that is LIVE, in the sidebar, holding ZERO nodes. Reopening a
 * workspace with no tree is a contradiction in terms — "there is work in this
 * session again" said of a session showing nothing — and it is exactly the
 * zero-pane workspace this epic exists to delete. Declining leaves the end
 * intact and the thread homeless but re-claimable, which is a state a user can
 * see and act on.
 *
 * The emptiness test is NOT made here. It lives in the same UPDATE as the CAS
 * (`reopenListingIfPopulated`), because a test made here would be made against
 * a snapshot the stamp can no longer vouch for: read-nodes → destroy → stamp is
 * a third ordering that neither guard covers and that produces the very state
 * both were added to prevent. The `findById` below is only the cheap early exit
 * for the overwhelming majority — admissions into a session nobody ended —
 * which must not pay for a second statement at all.
 */
async function reopenEndedSessionListing(workspaceId: string): Promise<void> {
  const store = await getAgentSessionStore();
  const row = await store.findById(workspaceId);
  if (!row || row.endedAt === null) return;
  await store.reopenListingIfPopulated({ workspaceId, endedAt: row.endedAt });
}

/**
 * Claim a NEVER-BOUND conversation into a workspace — the wiring for
 * `claim-conversation-in-workspace.ts`'s pure decision.
 *
 * No `withSessionListingLock` any more, and that is not an omission. That lock
 * existed to serialize the cap's count-then-write against other creates and
 * closes; the count now happens inside `withWorkspaceLock`'s transaction,
 * against the tree the same transaction writes, so the serialization is the
 * lock the write already takes. Two locks for one invariant was the shape that
 * let a node write and a membership write touch one workspace at once.
 */
export async function claimConversationInSession(input: {
  conversationId: string;
  /** The caller's credential; its user is the owner the pure decision checks. */
  actor: AccessActor;
  workspaceId: string;
  /** The pane a human picked into — see `AdmitConversationInput.activeNodeId`. */
  activeNodeId?: string;
}): Promise<ClaimConversationOutcome> {
  const { actor, ...rest } = input;
  return claimConversationInSessionWith(buildClaimDeps(actor), { ...rest, userId: actor.userId });
}

/**
 * Create a conversation and make it a member of a workspace, atomically.
 * Decision logic lives in the pure module
 * (`create-conversation-in-workspace.ts`) — this is only its production wiring.
 *
 * The two creators are handed the TRANSACTION the node write runs in, which is
 * the whole of this leaf: a conversation row and the node that makes it a
 * member commit together or not at all. `resolveOrCreateConversation` and
 * `conversationRepository.createConversation` both already took an optional
 * executor for exactly this kind of caller; what is new is that this one
 * supplies it.
 *
 * Answers the agent page the conversation is on: the one asked for, or, asked
 * for none, the page a new assistant chat belongs on. Null is a chat on no page.
 *
 * Throws `ConversationUnavailableError` (message `conversation_unavailable`)
 * when the id cannot be admitted with this binding — foreign owner, legacy
 * message-owner conflict, an existing row whose anchor disagrees, or a thread
 * the chat-target index says already has a home.
 */
export async function createConversationInSession(input: {
  conversationId: string;
  /** The caller's credential; its user owns the conversation created. */
  actor: AccessActor;
  /** null = a chat with the assistant; the person's setting decides whether it goes on their Imago page. */
  agentPageId: string | null;
  workspaceId: string;
  /** Display label written at birth (a spawned worker's name). */
  title?: string | null;
  /** Source validated by the session-only chooser; written atomically only on creation. */
  initialChosenWalletId?: string | null;
  /**
   * The spawning conversation, when it shares this grid — never evicted by its
   * own spawn. Only `spawn_session` has one.
   */
  excludeTargetId?: string;
  /** The pane a human picked into — see `AdmitConversationInput.activeNodeId`. */
  activeNodeId?: string;
  /** Who asked, for the daily counts of new assistant conversations. */
  countAs?: { at: CreationPoint; caller: Caller };
}): Promise<{ agentPageId: string | null }> {
  const { countAs, ...creation } = input;
  const agentPageId = input.agentPageId
    ?? (await pageOfAssistantChat(input.actor.userId, input.conversationId, countAs?.at ?? 'workspace'));
  let isNewAssistantConversation = false;
  // The row is inserted inside the membership write's transaction, so its `created` event waits for that commit:
  // emitted earlier, a sidebar re-reads the listing before the thread is in it and stays stale until its poll.
  const afterCommit: Array<() => void> = [];
  const queue = (emit: () => void) => {
    afterCommit.push(emit);
  };
  await createConversationInSessionWith<DbExecutor>(
    {
      ...buildClaimDeps(input.actor),
      createPageConversation: ({ conversationId, userId, agentPageId, title, initialChosenWalletId }, tx) =>
        conversationRepository.createConversation(conversationId, userId, agentPageId, {
          title: title ?? undefined,
          executor: tx,
          afterCommit: queue,
          ...(initialChosenWalletId !== undefined && { initialChosenWalletId }),
        }),
      createGlobalConversation: async ({ conversationId, userId, title, initialChosenWalletId }, tx) => {
        const created = await resolveOrCreateConversation(userId, conversationId, tx, {
          title: title ?? undefined,
          afterCommit: queue,
          ...(initialChosenWalletId !== undefined && { initialChosenWalletId }),
        });
        if (initialChosenWalletId !== undefined && !created.isNew) throw new ConversationUnavailableError();
        isNewAssistantConversation = created.isNew;
      },
      findConversationIn: async (conversationId, tx) => {
        const [row] = await tx
          .select({
            userId: conversations.userId,
            type: conversations.type,
            contextId: conversations.contextId,
          })
          .from(conversations)
          .where(eq(conversations.id, conversationId))
          .limit(1);
        return row ?? null;
      },
    },
    { ...creation, agentPageId, userId: input.actor.userId },
  ).catch((error: unknown) => {
    if (countAs && agentPageId === null) countNotCreated(countAs.at, countAs.caller);
    throw error;
  });
  for (const emit of afterCommit) emit();
  if (countAs && isNewAssistantConversation) countCreated(countAs.at, countAs.caller);
  return { agentPageId };
}

/**
 * The page a chat asked for without an agent is on, or null for a chat on no page. A chat that exists stays where its row
 * says, so asking twice for one id gets the same chat even if the setting changed in between.
 */
async function pageOfAssistantChat(userId: string, conversationId: string, at: CreationPoint): Promise<string | null> {
  const existing = await conversationRepository.getConversation(conversationId);
  if (existing === null) return pageForNewAssistantChat(userId, at);
  const pageId = conversationPageId(existing);
  return pageId !== null && (await findOwnImagoHomeDriveId(userId, pageId)) !== null ? pageId : null;
}

/**
 * The row facts the close/reopen decisions weigh — OWNERSHIP and HISTORY, and
 * nothing else.
 *
 * `workspaceId` and `closedInWorkspaceAt` are gone from this read because they
 * are gone from the decisions: "is this thread in this workspace" and "is it on
 * screen" are both answered by the membership write, from the tree, under the
 * lock. A pre-read of either would be a fact that could go stale between the
 * check and the act, which is what the two-structure model was made of.
 */
function conversationOwnerRead() {
  return {
    findConversation: async (conversationId: string): Promise<BumpedConversationRow | null> => {
      const [row] = await db
        .select({
          // The workspace check their routes run is drive-membership-wide and
          // does NOT answer "is this conversation the caller's".
          userId: conversations.userId,
          isActive: conversations.isActive,
          // THE REST IS THE EMIT CONTEXT, read here rather than in a second
          // query after the write. Close and reopen change no `conversations`
          // column — membership is a node — so there is no `RETURNING` to carry
          // these facts the way every other lifecycle write's bump does. This
          // read already runs on both paths for the ownership gate; widening
          // its projection is free where a second SELECT would not be.
          //
          // The rev is passed through UNBUMPED, deliberately. It is the MESSAGE
          // plane's watermark, and a membership change writes no message: a
          // bump here would make every subscribed pane detect a gap and refetch
          // a transcript that did not change. The directory listener never
          // consults it.
          id: conversations.id,
          rev: conversations.rev,
          isShared: conversations.isShared,
          type: conversations.type,
          contextId: conversations.contextId,
          title: conversations.title,
          lastMessageAt: conversations.lastMessageAt,
          createdAt: conversations.createdAt,
        })
        .from(conversations)
        .where(eq(conversations.id, conversationId))
        .limit(1);
      return row ? { ...row, rev: Number(row.rev) } : null;
    },
  };
}

/**
 * Close a conversation off its workspace's grid — the wiring for
 * `close-conversation-in-workspace.ts`'s pure decision. A `move` to no parent,
 * inside the workspace's own locked transaction, so it serializes against every
 * other write to that tree rather than against a second lock that only close
 * and reopen ever took.
 */
export async function closeConversationInSession(input: {
  conversationId: string;
  /** The CALLER's credential. The pure decision refuses a conversation its user does not own. */
  actor: AccessActor;
  workspaceId: string;
}): Promise<CloseConversationOutcome> {
  return closeConversationInSessionWith(
    {
      ...conversationOwnerRead(),
      dismissConversation: async ({ conversationId, workspaceId }) => {
        const result = await applyWorkspaceMembershipWrite({
          workspaceId,
          actor: input.actor,
          run: (nodes) => expel(nodes, { target: { kind: 'chat', id: conversationId } }),
        });
        // POSITIVELY narrowed, in a pure function beside the type it produces
        // — see `dismissOutcomeOf` for the `conflict` fallthrough this replaces.
        return dismissOutcomeOf(result);
      },
      // No `announceClosed`: the write funnel emits `conversation:closed` for
      // every chat node a committed write removes, whichever producer removed
      // it. See `dismissConversation`'s doc in
      // `close-conversation-in-workspace.ts`.
    },
    { conversationId: input.conversationId, workspaceId: input.workspaceId, userId: input.actor.userId },
  );
}

/**
 * Put a conversation back on its workspace's grid — the wiring for
 * `reopen-conversation-in-workspace.ts`'s pure decision. The same lock and the
 * same transaction the close takes, so a reopen can never race a close, or
 * another reopen, or a drag.
 */
export async function reopenConversationInSession(input: {
  conversationId: string;
  /** The CALLER's credential. The pure decision refuses a conversation its user does not own. */
  actor: AccessActor;
  workspaceId: string;
}): Promise<ReopenConversationOutcome> {
  return reopenConversationInSessionWith(
    {
      ...conversationOwnerRead(),
      // REOPENING IS RE-ADMITTING. There is no `readmit` any more: it was a
      // `move` back onto the grid, and it existed only because a closed thread
      // kept a node with no parent. Closing DESTROYS that node, so a thread that
      // was closed is a member of nothing and putting it back is an ordinary
      // admission — which is also what re-consults the cap it stopped occupying.
      readmitConversation: async ({ conversationId, workspaceId }) => {
        const result = await admitConversationNode({
          conversationId,
          workspaceId,
          actor: input.actor,
        });
        switch (result) {
          case 'admitted':
            return 'readmitted';
          case 'already_a_member':
            return 'already_attached';
          // Kept distinct through the wiring. Folding it into `refused` here is
          // what made the caller hear `not_in_session` for a thread that is a
          // member of nothing only because the workspace is one slot short —
          // the one refusal on this path a user can actually resolve.
          case 'session_full':
            return 'session_full';
          case 'bound_elsewhere':
          case 'refused':
            return 'refused';
        }
      },
      announceReopened: (row) => emitConversationLifecycle('reopened', row),
    },
    { conversationId: input.conversationId, workspaceId: input.workspaceId, userId: input.actor.userId },
  );
}

/** What a history-delete's membership half came to. */
export type ExpelConversationOutcome = 'expelled' | 'refused';

/**
 * Remove a conversation from its workspace ENTIRELY — history-deletion's
 * membership half.
 *
 * A thread whose history is gone has no listing to keep and no pane to render:
 * leaving its node behind would leave a rectangle bound to nothing and a cap
 * slot nobody could reclaim.
 *
 * **The never-empty guard is gone**, and with it the `last_conversation` answer
 * this function used to be able to give. `requireSurvivor` refused to take a
 * workspace's last conversation, upholding "a workspace is never empty" — an
 * invariant that only had teeth while a two-level grid could not represent zero
 * panes and while "the last one closed" was the inference that ended a session.
 * An empty tree is an ordinary resting state now, and a session ends when
 * someone destroys its root. A guard defending a state nobody can reach only
 * ever fires on legitimate work: here, on deleting the history of the one thread
 * a workspace happened to be left with.
 *
 * `not_a_member` reads as SUCCESS. The removal is addressed by target and
 * refuses a thread the workspace does not hold, because a caller acting for a
 * user is owed the truth — this caller is not one of those. It runs behind a
 * deletion that has already been authorized, and "it was not there" is the state
 * that deletion asked for.
 *
 * **Call this BEFORE the soft-delete, not inside its transaction, AND AGAIN
 * AFTER IT.** The two writes cannot be made one without threading an executor
 * through `softDeleteConversation`'s message deactivation, room kicks and emits,
 * so the ORDER carries the correctness instead — and the order alone only
 * survives a CRASH, not a concurrent claim.
 *
 * Expel-then-delete leaves, on a crash, a thread with intact history that is no
 * longer in a workspace, which a re-claim fixes. Delete-then-expel would leave a
 * pane bound to a dead thread and a cap slot nobody can reclaim, which is the
 * ghost this epic deletes. That much the order settles.
 *
 * What it does not settle is the gap ITSELF. Between the expel committing and
 * `isActive` flipping, the thread is homeless and still alive — precisely the
 * state a claim admits — so a concurrent claim can bind a node to a thread that
 * is about to die, and arrive at the delete-then-expel outcome the order was
 * chosen to avoid. Two things close it, and they close different halves:
 *
 *  - The write funnel re-asks liveness ON THE WRITING TRANSACTION and takes
 *    `FOR SHARE` on the conversation row while it does
 *    (`readDeletedChatTargets`). That is what makes the two operations
 *    serialize at all: they need not share a workspace, so the conversation row
 *    is the only object both of them touch. Either the delete's `UPDATE` waits
 *    for the claim to commit, or the claim's read waits for the delete and then
 *    sees `isActive = false` and refuses.
 *  - **{@link expelAfterDelete}, run unconditionally after the soft-delete**,
 *    collects the first of those two outcomes: the claim committed, so its node
 *    exists and is findable — in whatever workspace it chose, which is why that
 *    function re-resolves rather than reusing the one this delete started from.
 *    `not_a_member` reads as success, so on the overwhelmingly common path —
 *    nothing raced — it is one indexed read and no write at all.
 */
export async function expelConversationFromSession(input: {
  conversationId: string;
  workspaceId: string;
  actor: AccessActor;
}): Promise<ExpelConversationOutcome> {
  const result = await expelChatMember(input);
  if (result.ok) return 'expelled';
  loggers.api.error('History delete could not remove the thread from its workspace', undefined, {
    workspaceId: input.workspaceId,
    conversationId: input.conversationId,
    reason: result.reason,
  });
  return 'refused';
}

/**
 * The membership `destroy` itself, with no logging — each caller says what it
 * was doing when a refusal comes back (a history delete, an End all release).
 * `not_a_member` is success: "not there" is the state every caller asked for.
 */
async function expelChatMember(input: {
  conversationId: string;
  workspaceId: string;
  actor: AccessActor;
}): Promise<{ ok: true } | { ok: false; reason: string }> {
  const result = await applyWorkspaceMembershipWrite({
    workspaceId: input.workspaceId,
    actor: input.actor,
    run: (nodes) => expel(nodes, { target: { kind: 'chat', id: input.conversationId } }),
  });
  if (result.status === 'ok') return { ok: true };
  if (result.status === 'refused' && result.code === 'not_a_member') return { ok: true };
  return { ok: false, reason: result.status === 'refused' ? result.code : result.status };
}

/**
 * THE SWEEP, run after the soft-delete has committed — the half of a history
 * delete that catches a thread admitted while it was homeless and still alive.
 *
 * **It is sound only because `readDeletedChatTargets` takes `FOR SHARE`**, and
 * that dependency is the whole design. A claim's liveness read locks the
 * conversation row for the rest of its transaction, and the soft-delete's
 * `UPDATE` conflicts with that lock — so by the time this function runs, a
 * claim that was in flight has necessarily COMMITTED, and its node is visible
 * to the read below. Without the row lock this is a plain unlocked `SELECT`
 * racing an uncommitted insert: it would answer `null`, return early, and take
 * no lock at all, which is exactly how an earlier cut of this function gave up
 * the case it was meant to cover.
 *
 * **It RE-RESOLVES rather than reusing the workspace the delete started from.**
 * The window makes the thread homeless, and a homeless thread is claimable into
 * ANY workspace — `claimConversationInSession` proceeds on `home === null` and
 * never asks the caller to name the one it came from — so the node written in
 * the race is often in a different session entirely. That is also why no
 * arrangement of workspace locks could settle this on its own: the two sides
 * need not share a workspace, and the conversation row is the only thing they
 * both touch.
 *
 * **It is BEST-EFFORT and swallows its own failure.** The delete has already
 * committed by the time this runs. Letting it throw would take the route's
 * outer catch, answer 500 for a deletion that fully succeeded, and — worse —
 * skip the compliance record, the `data.delete` audit event and the broadcast
 * that tells other clients the thread is gone. A missed sweep leaves one stale
 * pane; a missed audit record is a compliance hole.
 *
 * **Call it UNCONDITIONALLY**, not inside the caller's `if (membership)`. The
 * pre-delete membership read states a fact about the moment of the read, and a
 * thread that belonged to nothing THEN can belong to something by the time the
 * history is gone — which is precisely the case this exists for, and the case a
 * conditional call cannot reach.
 */
export async function expelAfterDelete(input: {
  conversationId: string;
  actor: AccessActor;
}): Promise<void> {
  const { conversationId, actor } = input;
  try {
    const workspaceId = await findWorkspaceOfConversation(conversationId);
    if (workspaceId === null) return;
    await expelConversationFromSession({ conversationId, workspaceId, actor });
  } catch (error) {
    loggers.api.error('Post-delete expel failed; a pane may still be bound to a deleted thread', undefined, {
      conversationId,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

/**
 * Release a workspace's threads that would AUTO-PROVISION into Home, ahead of
 * ending it — what "Previous sessions → End all" does, so the pile-up does not
 * come back: a thread left bound to an ended ephemeral session re-provisions
 * that session's own Sprite on its next tool call, while a RELEASED (homeless)
 * thread is claimed into a Home-bound session instead.
 *
 * Only the threads the auto-provision path would re-home: the owner's own
 * GLOBAL conversations and their own Imago's (the same two
 * `resolveOrProvisionSession` mints for). Anything else — a team agent's thread
 * hosted in this session — stays bound, because releasing it would leave it
 * with no sandbox at all until someone spawns one by hand.
 *
 * Expel is the membership `destroy` (the node is the membership), so the
 * thread's history is untouched. Best-effort per thread: a refused or failed
 * expel just leaves that thread bound, exactly as before. Returns how many
 * were released.
 */
export async function releaseAutoProvisionedConversations(input: {
  workspaceId: string;
  actor: AccessActor;
}): Promise<number> {
  const { workspaceId, actor } = input;
  const members = await db
    .select({ id: conversations.id, type: conversations.type, userId: conversations.userId, contextId: conversations.contextId })
    .from(agentWorkspaceNodes)
    .innerJoin(conversations, eq(conversations.id, agentWorkspaceNodes.targetId))
    .where(and(eq(agentWorkspaceNodes.rootId, workspaceId), eq(agentWorkspaceNodes.targetKind, 'chat')))
    .limit(MAX_SESSION_CONVERSATIONS);
  let released = 0;
  for (const member of members) {
    if (member.userId !== actor.userId) continue;
    const rehomes =
      member.type === 'global' ||
      (member.type === 'page' && member.contextId !== null && (await findOwnImagoHomeDriveId(actor.userId, member.contextId)) !== null);
    if (!rehomes) continue;
    const expelled = await expelChatMember({ conversationId: member.id, workspaceId, actor });
    if (expelled.ok) {
      released += 1;
      continue;
    }
    // Not fatal: the thread just stays bound to the session being ended, as
    // it would have without End all's release.
    loggers.api.warn('End all could not release a thread from the session it is ending; it stays bound there', {
      workspaceId,
      conversationId: member.id,
      reason: expelled.reason,
    });
  }
  return released;
}

/**
 * A plain, lock-free, INFORMATIONAL read — not a guard. Ending a session is a
 * genuinely unconditional act (the sidebar's own "End session" is reachable
 * with any number of conversations, by design), so this never blocks
 * `endSession`; it exists only so the caller can warn the user when their
 * confirm turned out to destroy more than the empty/near-empty session they
 * thought they were looking at.
 *
 * It counts MEMBERS now — every thread the workspace holds, on screen or
 * parked — because that is what ending the session actually destroys. Under the
 * column it counted "open listings", which was a different set from the one the
 * grid drew and a different set again from the one the delete would take.
 */
export async function countOpenConversationsForSession(workspaceId: string): Promise<number> {
  return countOpenConversations(workspaceId);
}

export async function spawnSession(input: {
  /** The spawning caller, who owns the session. */
  actor: AccessActor;
  driveId: string | null;
  /** The persistent environment to run inside, or null for the ordinary ephemeral session. */
  envId?: string | null;
  name?: string | null;
}): Promise<SpawnAgentSessionResult> {
  const store = await getAgentSessionStore();
  return spawnAgentSession({
    owner: input.actor,
    driveId: input.driveId,
    envId: input.envId,
    name: input.name,
    deps: {
      store,
      now: () => new Date(),
      maxActiveSessions: MAX_ACTIVE_WORKSPACES_PER_OWNER,
      // The env's own drive, for the service's `env.driveId === driveId`
      // check. Deliberately NOT `resolveEnvInDrive`: that helper asks a
      // question the service is asking, and answering it twice in two places
      // is how the two answers come to differ.
      findEnv: async (envId) => (await getDriveEnvStore()).findById(envId),
      // C1: a LOCAL env's bind is gated at the server through the ONE shared
      // assembly the provisioner also runs; the service calls this only when
      // the env's substrate is `local`.
      gateLocalEnvBind,
      // A driveless (global-assistant) spawn is created in the owner's Home
      // drive, provisioned on the spot for a user who has none yet.
      resolveHomeDriveId: async (ownerId) => (await provisionHomeDriveIfNeeded(ownerId)).driveId,
    },
  });
}

/**
 * The SESSION a named ENVIRONMENT runs in for this owner — found, or spawned
 * once (leaf D).
 *
 * **One session per environment, never one session re-pointed.** A conversation
 * that names two environments across successive calls ends up holding two
 * sessions, which is what two environments mean. Mutating a live session's
 * `envId` would be the predecessor's `switch_machine`: it races every
 * concurrent call in the same session and silently moves work a previous call
 * believed was elsewhere.
 *
 * **The session's drive follows the SUBSTRATE.** A CLOUD env's session is bound
 * to that env's drive: it is drive-owned, drive-paid and drive-shared, so its
 * session is too, and every Sprite invariant holds unchanged. A LOCAL machine's
 * session is DRIVELESS — `session-contract.ts` invariant 1: a null `driveId`
 * means a global-assistant session whose access and billing fall back to
 * `ownerId`, and `decideAgentSessionAccess` keeps it private to that owner, the
 * same person `decideBind` already restricted the machine to ([D-6]). Either
 * way the env's drive is what PAYS: provisioning routes through
 * `ensureEnvSandboxForSession`, which resolves the payer from the env's own
 * drive, and the caller's billing resolution keys on it too.
 *
 * **It holds no conversation, deliberately.** A session normally gets its first
 * conversation in the same user-visible act that spawns it; this one is a
 * working context a conversation BORROWS by naming it, not a thread container,
 * and the conversation stays bound to its own session throughout. That is why
 * this never claims a conversation and never ends one.
 *
 * Racing first-touches can mint two rows; the store's lookup orders them so
 * every later call resolves the same one, and the loser is an idle, unprovisioned
 * row that the owner's session list shows and they can end.
 */
export type EnsureEnvironmentSessionResult =
  | { ok: true; session: AgentSessionRecord }
  | { ok: false; reason: 'session_limit_reached' | 'spawn_failed'; refusal?: SpawnAgentSessionResult };

export async function ensureEnvironmentSession(input: {
  /** The owner, whose credential a local env's bind gate is checked against. */
  actor: AccessActor;
  envId: string;
  /**
   * The env's OWN drive for a CLOUD env, `null` for a LOCAL machine — the
   * session's drive, decided by the caller from the resolved target.
   *
   * See the `driveId` reasoning on the spawn below: this is the whole of the
   * substrate difference in the session shape.
   */
  driveId: string | null;
}): Promise<EnsureEnvironmentSessionResult> {
  const store = await getAgentSessionStore();
  const existing = await store.findActiveByOwnerAndEnv({ ownerId: input.actor.userId, envId: input.envId });
  if (existing) return { ok: true, session: existing };

  // **The session's drive is the ENVIRONMENT's drive for a cloud env, and null
  // only for a local machine.** This is deliberate and it is what keeps every
  // Sprite invariant intact rather than relaxed:
  //
  //  - `spawnAgentSession`'s `env.driveId !== driveId` comparison is SATISFIED
  //    for a cloud env, not bypassed — the drive agreement still holds, and the
  //    negative that a DRIVELESS spawn is refused a Sprite env stays true and
  //    untouched.
  //  - `decideAgentSessionAccess` keeps deriving access from `driveId`, so a
  //    cloud session is shared and authorized through its drive exactly as one
  //    spawned from the sidebar is.
  //  - billing keeps resolving to that drive's owner.
  //
  // A LOCAL machine is the exception, and only it: it belongs to a person
  // rather than a drive, so its session is driveless and owner-only ([D-6]);
  // `spawnAgentSession` files a driveless row under the owner's Home drive,
  // which is owner-only too, so nothing about who can reach it changes.
  //
  // `spawnSession` runs the env lookup AND — for a local env — the owner-only
  // bind gate, so a refused bind never leaves a row pointing at hardware the
  // caller may not use. Nothing here re-decides that; it only maps.
  const spawned = await spawnSession({ actor: input.actor, driveId: input.driveId, envId: input.envId });
  if (spawned.ok) return { ok: true, session: spawned.session };
  if (spawned.reason === 'session_limit_reached') return { ok: false, reason: 'session_limit_reached', refusal: spawned };
  return { ok: false, reason: 'spawn_failed', refusal: spawned };
}

/**
 * Relabel a session; `null` = no such row.
 *
 * WHO may rename is NOT decided here — this file holds no decisions by mandate.
 * Both callers (the `PATCH` route and the agent's `rename_workspace` tool)
 * apply the same owner-only rule before reaching this, against the same
 * `findSessionRecord` read.
 *
 * The broadcast lives INSIDE this wrapper rather than at each call site, so an
 * agent rename and a human rename cannot drift into one notifying open clients
 * and the other not. Fire-and-forget, like every other broadcast: a realtime
 * hiccup must not fail the write that already landed.
 */
export async function renameSession(input: {
  workspaceId: string;
  name: string;
}): Promise<AgentSessionDTO | null> {
  const store = await getAgentSessionStore();
  const result = await renameAgentSession({
    workspaceId: input.workspaceId,
    name: input.name,
    deps: { store, now: () => new Date() },
  });
  if (!result.ok) return null;
  broadcastSessionUpdated({ workspaceId: result.session.id, ownerId: result.session.ownerId });
  return toSessionDTOWithEnv(result.session);
}

/** Resolve a conversation's session — how a chat turn finds its working context. Null = a plain chat. */
export async function findSessionForConversation(conversationId: string): Promise<AgentSessionRecord | null> {
  return (await getAgentSessionStore()).findByConversation(conversationId);
}

/**
 * Every one of these is racy or retryable by nature (a session cap another
 * concurrent call may have just filled, a transient spawn fault, a lost
 * claim) — never a deterministic "this conversation can never have a
 * session." Callers that gate on this (billing) must treat the whole set
 * the same way, not narrow to whichever specific reason the last bug was
 * about (two separate reviewer findings on PR #2314 were each a caller
 * treating one of these as safely equivalent to "no session, ever").
 */
export type EnsureGlobalSandboxSessionFailureReason = 'assistant_default_unavailable' | 'session_limit_reached' | 'spawn_failed' | 'no_session';

export type EnsureGlobalSandboxSessionResult =
  | { ok: true; session: AgentSessionRecord }
  | { ok: false; reason: EnsureGlobalSandboxSessionFailureReason };

/**
 * The owner's Home env — the ONE machine their auto-created sessions run in —
 * with the Home drive it lives in, minting either on first use.
 *
 * Lazy on purpose: it runs on the first sandbox/session tool call of a
 * conversation, never at sign-in (the sign-in routes call
 * `provisionHomeDriveIfNeeded` themselves and must stay free of env work).
 *
 * Never throws. A refusal (the org turned persistent environments off) or a
 * fault comes back as `ok: false` and the caller falls back to an ephemeral
 * session — a sandbox must never become LESS available because Home exists.
 */
export type EnsureHomeEnvForOwnerResult =
  | { ok: true; homeDriveId: string; envId: string }
  | { ok: false; reason: 'org_policy' | 'drive_mismatch' | 'error'; detail: string };

export async function ensureHomeEnvForOwner(
  ownerId: string,
  /** When set, Home is only ensured if it lives in THIS drive — anything else is `drive_mismatch`, minting nothing. */
  requireDriveId: string | null = null,
): Promise<EnsureHomeEnvForOwnerResult> {
  try {
    const homeDriveId = await findOrProvisionHomeDriveId(ownerId);
    if (requireDriveId !== null && requireDriveId !== homeDriveId) {
      return { ok: false, reason: 'drive_mismatch', detail: 'the session drive is not the owner\'s Home drive' };
    }
    const ensured = await ensureHomeEnvInDrive({ homeDriveId, ownerId });
    if (!ensured.ok) return { ok: false, reason: 'org_policy', detail: ensured.message };
    return { ok: true, homeDriveId, envId: ensured.env.id };
  } catch (error) {
    return { ok: false, reason: 'error', detail: error instanceof Error ? error.message : String(error) };
  }
}

/**
 * The owner's Home drive id: one lock-free indexed read in the common case,
 * `provisionHomeDriveIfNeeded` (user-row lock, Imago re-provision) only for an
 * owner who has none yet — that heavier path belongs to sign-in, not to every
 * sandbox ensure.
 */
export async function findOrProvisionHomeDriveId(ownerId: string): Promise<string> {
  return (await getHomeDrive(ownerId))?.id ?? (await provisionHomeDriveIfNeeded(ownerId)).driveId;
}

/**
 * Is `driveId` this owner's own HOME drive? The spawn route's "default to Home"
 * test for a drive-scoped spawn: Home lives in the Home drive, so only a spawn
 * there (or a driveless one) can default into it. A vanished drive is `false`.
 */
export async function isOwnHomeDrive(ownerId: string, driveId: string): Promise<boolean> {
  // Decided by drive IDENTITY against the owner's resolved Home drive — no
  // ownership comparison of our own (drive access lives in the permissions layer).
  return (await getHomeDrive(ownerId))?.id === driveId;
}

/**
 * Where an auto-created session runs:
 *
 *  - `'home'` — the owner's Home env (Global Assistant, the owner's Imago).
 *  - an env id — that env (a page agent's own `defaultEnvId`, Sandbox on).
 *  - `null` — an ephemeral session with its own Sprite, as before envs.
 *
 * `'home'` asked for a session in any drive other than the owner's Home drive
 * resolves to ephemeral: a Sprite env must belong to the session's drive
 * (`spawnAgentSession`'s drive agreement — the database CHECK that used to say
 * so was dropped in 0393 for LOCAL envs only). (`'home'` can never collide with
 * an env id — those are cuid2.)
 *
 * An assistant's account default is resolved separately from these legacy choices.
 */
export type AutoSessionEnv = 'home' | string | null;

/**
 * The env a page agent's sessions default to: its own `defaultEnvId`, only
 * while its Sandbox switch is on — a stored default is inert while Sandbox is
 * off. ONE rule for the spawn route and the tool paths (PR #2513 had to fix
 * the two drifting apart once).
 */
export function agentDefaultEnvId(agent: { defaultEnvId: string | null; sandboxEnabled: boolean }): string | null {
  return agent.sandboxEnabled && agent.defaultEnvId ? agent.defaultEnvId : null;
}

/**
 * Auto-provision a workspace for a Global Assistant conversation that has
 * never had one — the exact same primitive a manual "New session → Global
 * Assistant" spawn uses (spawn, then claim), just triggered from the first
 * sandbox or session tool call instead of the command palette. The caller
 * (`sandbox-tools-runtime.ts` / `session-tools-runtime.ts`) is the one that
 * decides WHEN minting is appropriate and has checked the actor may spawn
 * there; this function only knows how to mint and bind.
 *
 * The account's selected environment applies to new bindings. Home is the initial choice.
 */
export async function ensureGlobalSandboxSession(
  conversationId: string,
  actor: AccessActor,
  /** Label to derive the workspace's name from; defaults to "Global Assistant". */
  baseLabel?: string,
  options: AssistantPlacementOptions = {},
): Promise<EnsureGlobalSandboxSessionResult> {
  return ensureConversationSession(conversationId, actor, null, baseLabel, 'home', true, options);
}

/**
 * The drive-scoped twin of `ensureGlobalSandboxSession` — same spawn+claim
 * body, the session lives in `driveId` (a page agent's drive). Callers MUST
 * have already authorized the mint (`checkAccessForSubject` on the drive plus
 * the agent view check) — this is mechanism, not policy, exactly like the
 * global variant.
 */
export async function ensureDriveSessionForConversation(
  conversationId: string,
  actor: AccessActor,
  driveId: string,
  /** Label to derive the workspace's name from — normally the agent's title. */
  baseLabel: string | undefined,
  /** Which env the session runs in; see {@link AutoSessionEnv}. */
  env: AutoSessionEnv,
  options: AssistantPlacementOptions & { requireHome?: boolean } = {},
): Promise<EnsureGlobalSandboxSessionResult> {
  return ensureConversationSession(conversationId, actor, driveId, baseLabel, env, options.requireHome, options);
}

/**
 * Resolve an {@link AutoSessionEnv} to the `(driveId, envId)` a spawn takes.
 *
 * `'home'` needs the Home drive id passed EXPLICITLY: `spawnAgentSession`
 * refuses any env when `driveId` is null (`env.driveId !== driveId`). The row
 * that results is otherwise identical to a global row — global rows already
 * carry the Home drive. A caller that named a drive other than the Home drive
 * gets no Home env (an env must live in its session's drive).
 */
async function resolveAutoSessionPlacement(
  ownerId: string,
  driveId: string | null,
  env: AutoSessionEnv,
): Promise<{ driveId: string | null; envId: string | null }> {
  if (env === null) return { driveId, envId: null };
  if (env !== 'home') return { driveId, envId: env };
  const home = await ensureHomeEnvForOwner(ownerId, driveId);
  if (!home.ok) {
    // A team-drive session asking for Home is not a fault — it just has none.
    if (home.reason !== 'drive_mismatch') {
      loggers.api.warn('ensureConversationSession: Home env unavailable, and the assistant session could not be started', {
        ownerId,
        reason: home.reason,
        detail: home.detail,
      });
    }
    return { driveId, envId: null };
  }
  return { driveId: home.homeDriveId, envId: home.envId };
}

/**
 * Spawn a session in the env an AUTOMATIC path chose ({@link AutoSessionEnv}),
 * failing OPEN: if the env cannot be used (Home refused or errored, a page
 * agent's default env deleted, a local machine refusing the bind), it spawns
 * the ephemeral session these paths minted before envs. An assistant's required Home
 * placement fails closed to preserve the requested environment.
 *
 * Shared by `ensureConversationSession` and the `spawn_session` tool's
 * `workspace: 'new'` path, so both automatic minting paths place sessions by
 * one rule.
 */
interface AssistantPlacementOptions {
  /** Undefined reads the saved preference. Null is an explicit one-session Home choice. */
  environmentId?: string | null;
  requestOrigin?: 'user' | 'agent';
  agentPageId?: string;
}

type AutoSessionResult = SpawnAgentSessionResult | { ok: false; reason: 'assistant_default_unavailable' };

export async function spawnAutoSession(input: {
  actor: AccessActor;
  driveId: string | null;
  env: AutoSessionEnv;
  name: string;
  requireHome?: boolean;
  assistantPlacement?: AssistantPlacementOptions;
}): Promise<AutoSessionResult> {
  const { actor, driveId, env, name, requireHome = false, assistantPlacement } = input;
  if (assistantPlacement) {
    const selected = assistantPlacement.environmentId === undefined
      ? await readAssistantEnvironmentDefault(actor.userId)
      : assistantPlacement.environmentId;
    if (selected !== null) {
      const target = await resolveEligibleAssistantDefault(actor, selected, assistantPlacement);
      if (!target) return { ok: false, reason: 'assistant_default_unavailable' };
      const targetDriveId = target.substrate === 'local' ? null : target.driveId;
      const access = await checkAccessForSubject(actor, { ownerId: actor.userId, driveId: targetDriveId });
      if (!access.allowed) return { ok: false, reason: 'assistant_default_unavailable' };
      const spawned = await spawnSession({ actor, driveId: targetDriveId, envId: target.id, name });
      if (!spawned.ok && (spawned.reason === 'env_not_found' || spawned.reason === 'env_bind_refused')) {
        return { ok: false, reason: 'assistant_default_unavailable' };
      }
      return spawned;
    }

    const home = await ensureHomeEnvForOwner(actor.userId);
    if (!home.ok || (await imagoExcludedDriveIds(actor.userId, [home.homeDriveId])).has(home.homeDriveId)) {
      return { ok: false, reason: 'spawn_failed' };
    }
    return spawnSession({ actor, driveId: home.homeDriveId, envId: home.envId, name });
  }
  // ONE MACHINE, NOT ONE PER CONVERSATION. An env-bound session reads its
  // sandbox from the env row and holds no Sprite of its own (CHECK
  // `agent_workspaces_env_no_sprite_check`), so binding here is what stops
  // every conversation minting — and leaving behind — a Sprite of its own.
  const placement = await resolveAutoSessionPlacement(actor.userId, driveId, env);
  if (requireHome && placement.envId === null) return { ok: false, reason: 'spawn_failed' };
  const spawned = await spawnSession({ actor, driveId: placement.driveId, envId: placement.envId, name });
  if (spawned.ok || requireHome || placement.envId === null) return spawned;
  if (spawned.reason !== 'env_not_found' && spawned.reason !== 'env_bind_refused') return spawned;
  loggers.api.warn('spawnAutoSession: env-bound spawn refused, falling back to an ephemeral session', {
    envId: placement.envId,
    reason: spawned.reason,
  });
  return spawnSession({ actor, driveId, name });
}

/** The next free label from `base`. A failed read costs at most a duplicate label, never the session. */
async function autoSessionName(ownerId: string, base: string): Promise<string> {
  const existingNames = await listSessions({ ownerId })
    .then((sessions) => sessions.map((session) => session.name))
    .catch((error) => {
      loggers.api.warn('Could not read existing session names for the label', {
        error: error instanceof Error ? error.message : String(error),
      });
      return [] as string[];
    });
  return nextUniqueSessionName(base, existingNames);
}

async function ensureConversationSession(
  conversationId: string,
  actor: AccessActor,
  driveId: string | null,
  baseLabel: string | undefined,
  env: AutoSessionEnv,
  requireHome = false,
  assistantPlacement: AssistantPlacementOptions = {},
): Promise<EnsureGlobalSandboxSessionResult> {
  // NAME IT. This is the THIRD minting path and by far the most travelled one:
  // it is what a plain `spawn_session` (no `workspace` argument) reaches, and
  // what the first `bash`/file tool call in a global chat reaches. The other
  // two paths were taught to name their workspaces and this one was not, so it
  // went on minting rows that render as the literal fallback "Session" in their
  // owner's sidebar.
  //
  // Same derivation as the HTTP spawn route, through the same shared helper, so
  // there is one rule rather than three. A caller that knows the agent passes
  // its title; otherwise the drive tells us which generic label fits.
  //
  // The uniqueness read is FAIL-SAFE. This path provisions the sandbox behind a
  // user's first tool call; a cosmetic suffix must never be the reason that
  // fails. A read fault costs at most a duplicate label — names carry no
  // uniqueness constraint anywhere — where refusing would cost the whole
  // session. (Same "degrade, don't refuse" rule the spawn tool's tool-surface
  // diagnostic follows.)
  const name = await autoSessionName(actor.userId, baseLabel?.trim() || (driveId === null ? 'Imago' : 'Agent'));
  // In the env `env` names, failing open to ephemeral — see `spawnAutoSession`.
  const spawned = await spawnAutoSession({ actor, driveId, env, name, requireHome, ...(requireHome && { assistantPlacement }) });
  if (!spawned.ok) {
    // `session_limit_reached` is a distinct, actionable denial ("end an
    // existing session first") the caller already knows how to surface —
    // collapsing it into the generic no_session message would tell an agent
    // sitting at its owner's session cap to do something that can't help
    // ("start a new conversation").
    return {
      ok: false,
      reason: spawned.reason === 'session_limit_reached' || spawned.reason === 'assistant_default_unavailable'
        ? spawned.reason : 'spawn_failed',
    };
  }

  // Cleanup shared by both the "claim lost" and "claim threw" paths below —
  // the freshly spawned session would otherwise sit empty forever, which the
  // session model treats as an invariant violation (mirrors the same cleanup
  // the spawn route itself does when its own first-conversation creation
  // fails). Fail-open (never lets a cleanup fault surface as THIS call's own
  // error) but logged — a silently swallowed failure here would leave the
  // scratch session live, counting against MAX_ACTIVE_SESSIONS_PER_OWNER and
  // accruing cost, with no signal anywhere (review finding — CodeRabbit).
  const endScratchSession = (cause: string) =>
    endSession(spawned.session.id).catch((error) => {
      loggers.api.warn(`Failed to end scratch session after ${cause}`, {
        workspaceId: spawned.session.id,
        conversationId,
        error: error instanceof Error ? error.message : String(error),
      });
    });

  let claimed: ClaimConversationOutcome;
  try {
    claimed = await claimConversationInSession({
      conversationId,
      actor,
      workspaceId: spawned.session.id,
    });
  } catch (error) {
    // `claimConversationInSession` can THROW (the advisory lock exhausting
    // its retries, a DB connection fault) rather than resolving a normal
    // outcome — a path that skipped this cleanup entirely before, leaking
    // the scratch session on every such failure (review finding —
    // chatgpt-codex-connector).
    //
    // The thrown error is AMBIGUOUS in a way `claimed === 'not_found'` below
    // never is: the guarded UPDATE may have actually COMMITTED server-side
    // with the connection dropping before this call ever saw the
    // acknowledgment. Ending our scratch session on that outcome would be
    // catastrophic, not just wasteful — bindings are write-once, so a
    // conversation left pointing at a session we just ENDED can never be
    // re-claimed into a replacement, ever (review finding, second pass —
    // chatgpt-codex-connector). Re-resolve BEFORE tearing anything down: if
    // the conversation is now bound to the session we spawned, the claim
    // genuinely succeeded despite the thrown error — treat it as one.
    //
    // A single autocommit UPDATE's commit is durable and immediately visible
    // to any other connection the instant it completes server-side — there
    // is no PostgreSQL window where a commit has finished but the write is
    // not yet visible elsewhere, and a connection that drops before that
    // point aborts the (never-committed) statement outright. So one re-read
    // is already conclusive under normal Postgres semantics. The brief
    // retry below is pure defense-in-depth against exactly that claim being
    // wrong in some deployment-specific way (a pooler, a replica read) that
    // isn't visible from this file alone — cheap insurance given how
    // unrecoverable a wrong "unclaimed" verdict is here (review finding,
    // third pass — chatgpt-codex-connector).
    //
    // These re-reads are themselves NOT exception-safe by default: the same
    // DB/connection fault that made the claim throw is plausibly still in
    // effect. Distinguish "verification SUCCEEDED and found nothing" (safe
    // to end — we have a real, current answer) from "verification itself
    // FAILED" (unknown — treating that the same as "confirmed unclaimed"
    // would let a compound failure (claim commits + verification ALSO
    // fails) still end a session the conversation is genuinely bound to,
    // reopening the exact stranding this whole catch block exists to
    // prevent). On a failed verification, this leaves the scratch session
    // alone rather than gambling on it — a stray, un-ended, sandbox-less
    // session is a cheap, fully recoverable cost (visible in the sidebar,
    // endable by hand); permanently stranding a conversation on a dead one
    // is not (review findings — CodeRabbit and chatgpt-codex-connector,
    // both independently, then a further round from chatgpt-codex-connector
    // on the compound-failure case).
    let boundAfterThrow: AgentSessionRecord | null = null;
    let verificationFailed = false;
    try {
      boundAfterThrow = await findSessionForConversation(conversationId);
      if (!boundAfterThrow) {
        await new Promise((resolve) => setTimeout(resolve, 250));
        boundAfterThrow = await findSessionForConversation(conversationId);
      }
    } catch (lookupError) {
      verificationFailed = true;
      loggers.api.warn('Failed to re-resolve conversation binding after a claim exception', {
        workspaceId: spawned.session.id,
        conversationId,
        error: lookupError instanceof Error ? lookupError.message : String(lookupError),
      });
    }
    if (boundAfterThrow?.id === spawned.session.id) {
      return { ok: true, session: spawned.session };
    }
    if (verificationFailed) {
      throw error;
    }
    // Verification SUCCEEDED and confirmed we are NOT bound to it — either
    // truly unclaimed, or a concurrent sibling's claim won in the meantime.
    // Either way our scratch session is safe to tear down; adopt the
    // sibling's session if one is there, otherwise this really is the infra
    // fault it looked like — propagate it.
    await endScratchSession('a claim exception');
    if (boundAfterThrow) return { ok: true, session: boundAfterThrow };
    throw error;
  }
  if (claimed === 'claimed' || claimed === 'already_in_session') return { ok: true, session: spawned.session };

  // The claim lost a race — most likely a CONCURRENT call for the same
  // conversation (two sandbox tool calls in one turn, two tabs) won first
  // and bound it to the session IT spawned. That winner's session is
  // exactly as valid as the one this call would have minted, so re-resolve
  // through the conversation rather than failing outright — otherwise the
  // losing call would spuriously deny a conversation that, by the time this
  // line runs, genuinely has a session. Only a conversation deleted out
  // from under both calls resolves to nothing here.
  await endScratchSession('a lost conversation claim');
  const winner = await findSessionForConversation(conversationId);
  return winner ? { ok: true, session: winner } : { ok: false, reason: 'no_session' };
}

export type MoveConversationToEnvironmentResult =
  /** `moved: false`: it already ran there, so nothing was written. */
  | { ok: true; workspaceId: string; moved: boolean }
  | { ok: false; reason: 'environment_unavailable' | 'session_limit_reached' | 'move_failed' }
  /** It left its workspace, and could not be put back there. */
  | { ok: false; reason: 'left_workspace' };

/** How often a move takes the conversation out of a workspace a concurrent call put it in. */
const MOVE_ATTEMPTS = 3;

/**
 * Move ONE of the assistant's conversations to another environment, on the
 * person's Allow (`switch_environment`). Mechanism, not policy: the caller has
 * decided that the person may, and `spawnAutoSession` re-asks the environment.
 *
 * **The conversation moves; no session is re-pointed.** It leaves its workspace
 * and joins a new one in the target environment. Changing the old session's
 * `envId` would drag along every other conversation and shell in it (see
 * `ensureEnvironmentSession`). So the old workspace keeps its shells, files and
 * other conversations, the saved default is not read or written, and every tool
 * that resolves the conversation's machine follows without knowing of the move.
 *
 * The new session is spawned BEFORE the conversation leaves the old one, so a
 * refusal leaves the binding as it was. Leaving and joining are two writes (each
 * locks its own workspace); if the join does not happen the conversation is put
 * back and the new session is ended. A crash between the two leaves it without
 * a workspace, the state of any conversation that has not run anything yet.
 */
export async function moveConversationToEnvironment(input: {
  conversationId: string;
  actor: AccessActor;
  environmentId: string;
  /** Who is asking, for the reach decision. */
  origin: Pick<AssistantPlacementOptions, 'requestOrigin' | 'agentPageId'>;
}): Promise<MoveConversationToEnvironmentResult> {
  const { conversationId, actor, environmentId, origin } = input;
  const before = await findSessionForConversation(conversationId);
  if (before?.envId === environmentId && before.endedAt === null) {
    const { resolveAssistantWorkspaceAccess } = await import('@/lib/drive-envs/assistant-environment-policy');
    if ((await resolveAssistantWorkspaceAccess(actor, before, origin)).ok) return { ok: true, workspaceId: before.id, moved: false };
  }

  const spawned = await spawnAutoSession({
    actor, driveId: null, env: null, name: await autoSessionName(actor.userId, 'Imago'), assistantPlacement: { ...origin, environmentId },
  });
  if (!spawned.ok) {
    if (spawned.reason === 'session_limit_reached') return { ok: false, reason: 'session_limit_reached' };
    return { ok: false, reason: spawned.reason === 'assistant_default_unavailable' ? 'environment_unavailable' : 'move_failed' };
  }

  const workspaceId = spawned.session.id;
  let failure: unknown = null;
  try {
    for (let attempt = 0; attempt < MOVE_ATTEMPTS; attempt++) {
      const holder = await findWorkspaceOfConversation(conversationId);
      if (holder !== null && !(await expelChatMember({ conversationId, workspaceId: holder, actor })).ok) break;
      const claimed = await claimConversationInSession({ conversationId, actor, workspaceId });
      if (claimed === 'claimed' || claimed === 'already_in_session') return { ok: true, workspaceId, moved: true };
      // `not_found` includes losing to a concurrent call that bound it elsewhere; anything else will not change.
      if (claimed !== 'not_found') break;
    }
  } catch (error) {
    failure = error;
  }

  // Read before undoing anything: a write that threw may still have committed, and
  // ending the session it joined would strand the conversation. If this read fails
  // too it throws, and both the conversation and the new session stay as they are.
  const holder = await findWorkspaceOfConversation(conversationId);
  if (holder === workspaceId) return { ok: true, workspaceId, moved: true };
  // Straight to the write, not through a claim: a claim asks whether the old environment is in reach, which is why it is being left.
  // A failure to put it back is reported, never thrown: the new session still has to be ended.
  const putBack = holder === null && before !== null
    ? await admitConversationNode({ conversationId, workspaceId: before.id, actor }).catch((error: unknown) => (error instanceof Error ? error.message : String(error)))
    : null;
  const restored = holder === (before?.id ?? null) || putBack === 'admitted' || putBack === 'already_a_member';
  loggers.api.warn('A conversation could not be moved to another environment', {
    conversationId, environmentId, putBack, error: failure instanceof Error ? failure.message : failure === null ? null : String(failure),
  });
  await endSession(workspaceId).catch((error) => {
    loggers.api.warn('Failed to end the session of a conversation move that did not happen', {
      workspaceId, error: error instanceof Error ? error.message : String(error),
    });
  });
  return { ok: false, reason: restored ? 'move_failed' : 'left_workspace' };
}

export interface SessionConversationEntry {
  conversationId: string;
  title: string | null;
  /** The thread's agent page, as `namedAgentPage` names it to the viewer. Null for the viewer's own assistant thread. */
  agentPageId: string | null;
  /** Someone else's thread whose agent is not named to this viewer. */
  agentUnnamed?: true;
  lastMessageAt: Date | null;
  /**
   * The thread's own owner (`conversations.userId`) and deliberate-share flag
   * (`conversations.isShared`) — the two facts the shared-workspace title
   * redaction rule weighs (`redact-conversation-listing.ts` in
   * `@pagespace/lib`; see this function's doc below). Derived at read from
   * the same row, never a second copy.
   */
  ownerId: string;
  isShared: boolean;
  /** The viewer may view the page this thread is shared through; the third fact the title rule weighs. */
  viewerCanViewPage: boolean;
  /**
   * The NODE that makes this thread a member — its address in the workspace's
   * tree, and the successor to the `pane.paneId` the deleted annotation used to
   * bolt on. Always present: without a node there is no membership, so there is
   * no listing entry to carry one.
   */
  nodeId: string;
}

/**
 * The conversations of MANY sessions in one query, grouped by session —
 * the collection GET's shape, which previously ran one query per session
 * (review M4: 1+2N per sidebar poll). Newest activity first per session,
 * capped at {@link MAX_SESSION_CONVERSATIONS} — the same ceiling
 * `planSpawnWorkerSession`/`createConversationInSessionWith` enforce, so a
 * session's own listing cap and its create-time cap agree by construction.
 *
 * The cap is enforced IN SQL via a `ROW_NUMBER() OVER (PARTITION BY
 * workspaceId ...)` filter (issue #2262 finding 4), not the JS `bucket.length`
 * check the previous shape used: without a query-layer bound, a single
 * session holding far more rows than its cap pulled its ENTIRE row set into
 * app memory before the JS loop ever discarded the excess. The window
 * function is what keeps the per-session fairness a flat `LIMIT` would lose
 * — one hot session's rows cannot crowd another session's out of a shared cap
 * ordered across all of them together.
 *
 * Metadata exposure (issue #2262 finding 6) — the rule, decided where the
 * queries live: the SESSION'S OWNER sees every conversation's title in their
 * own session (shared-workspace semantics — one shared sandbox by design).
 * A viewer who does NOT own the session sees a title only for threads that
 * are their own, or shared on a page they may view; every other row survives
 * with its activity time but its title replaced by the fixed
 * `(private thread)` marker. The agent is named by `namedAgentPage`. The mechanism is ONE pure function
 * — `redactConversationTitleForViewer`
 * (`@pagespace/lib/agent-workspaces/redact-conversation-listing`) — which every
 * viewer-facing mapping of these rows must route titles through (today: the
 * session-tool listings in `session-tools-runtime.ts`; the sidebar/API
 * surfaces only ever enumerate the caller's OWN sessions, where the owner
 * rule makes redaction a no-op). This entry therefore carries `ownerId` and
 * `isShared` so mapping layers can apply the rule without a second query.
 * TRANSCRIPT content is a separate, still owner-gated read
 * (`checkSessionAccess` / `openOwnSession` in the tool layer) — this listing
 * carries no message bodies.
 */
export async function listSessionConversationsBulk(
  workspaceIds: string[],
  viewer: AccessActor,
): Promise<Map<string, SessionConversationEntry[]>> {
  const grouped = new Map<string, SessionConversationEntry[]>();
  if (workspaceIds.length === 0) return grouped;

  // MEMBERSHIP IS THE JOIN. `conversations.workspaceId` used to select these
  // rows and `closedInWorkspaceAt` used to filter them; both are gone, and the
  // node that binds the thread does the whole job. There is nothing left for
  // `annotateConversationsWithPanes` to reconcile, which is why that module and
  // its suite are deleted rather than ported.
  //
  // It used to select `parentId IS NOT NULL AS attached` beside each row, so a
  // caller could tell a thread on screen from one parked. There is one place a
  // node can be, so presence in this list IS "on screen" and the column has
  // nothing left to report.
  const rankedConversations = db
    .select({
      workspaceId: agentWorkspaceNodes.rootId,
      // EXPLICITLY ALIASED, both of them. Drizzle names a subquery's output
      // columns after the SOURCE column, so `agent_workspace_nodes.id` and
      // `conversations.id` both came out as `"id"` and the outer select's
      // `"id"` was `column reference "id" is ambiguous` (42702) — this listing
      // failed outright for every caller. It went unnoticed because the suite
      // that covers it is DB-backed and the shared test database had been
      // wiped, so it skipped rather than ran.
      nodeId: sql<string>`${agentWorkspaceNodes.id}`.as('node_id'),
      conversationId: sql<string>`${conversations.id}`.as('conversation_id'),
      title: conversations.title,
      type: conversations.type,
      contextId: conversations.contextId,
      lastMessageAt: conversations.lastMessageAt,
      ownerId: conversations.userId,
      isShared: conversations.isShared,
      rowNumber: sql<number>`ROW_NUMBER() OVER (PARTITION BY ${agentWorkspaceNodes.rootId} ORDER BY ${conversations.lastMessageAt} DESC)`.as(
        'row_number',
      ),
    })
    .from(agentWorkspaceNodes)
    .innerJoin(conversations, eq(conversations.id, agentWorkspaceNodes.targetId))
    .where(
      and(
        inArray(agentWorkspaceNodes.rootId, workspaceIds),
        eq(agentWorkspaceNodes.targetKind, 'chat'),
        // HISTORY, and only history. A history-deleted thread is excluded
        // because its transcript is gone, which is a different fact from where
        // its node sits — and the reason `expelConversationFromSession` removes
        // the node too, so this filter is a belt against a row the delete could
        // not reach rather than the listing's real membership rule.
        eq(conversations.isActive, true),
      ),
    )
    .as('ranked_conversations');

  const rows = await db
    .select({
      workspaceId: rankedConversations.workspaceId,
      nodeId: rankedConversations.nodeId,
      conversationId: rankedConversations.conversationId,
      title: rankedConversations.title,
      type: rankedConversations.type,
      contextId: rankedConversations.contextId,
      lastMessageAt: rankedConversations.lastMessageAt,
      ownerId: rankedConversations.ownerId,
      isShared: rankedConversations.isShared,
    })
    .from(rankedConversations)
    .where(sql`${rankedConversations.rowNumber} <= ${MAX_SESSION_CONVERSATIONS}`);

  const viewablePageIds = await viewableAgentPages(
    viewer,
    rows.map((row) => ({ ownerId: row.ownerId, agentPageId: conversationPageId(row) })),
  );
  for (const row of rows) {
    const bucket = grouped.get(row.workspaceId) ?? [];
    bucket.push({
      conversationId: row.conversationId,
      title: row.title,
      ...namedAgentPage({
        viewerId: viewer.userId,
        ownerId: row.ownerId,
        agentPageId: conversationPageId(row),
        viewablePageIds,
      }),
      viewerCanViewPage: viewerCanViewPageOf(row, viewablePageIds),
      lastMessageAt: row.lastMessageAt,
      ownerId: row.ownerId,
      isShared: row.isShared,
      nodeId: row.nodeId,
    });
    grouped.set(row.workspaceId, bucket);
  }
  return grouped;
}

/**
 * Provision (or resume/adopt) a session row's sandbox — the ONE code path both
 * the web app and the realtime bridge use, per `agent-workspace-sprite.ts`'s CAS
 * doc. `requester` is who this provision authorizes as.
 */
export async function provisionSessionSandbox(
  row: AgentSessionRecord,
  requester: AccessActor,
): Promise<EnsureAgentSessionSandboxResult> {
  const [store, host, tenant] = await Promise.all([
    getAgentSessionStore(),
    getSandboxHost(),
    resolveSessionTenantId(row),
  ]);
  // Fail CLOSED on a vanished drive — never fall back to the session owner.
  // That fallback would fold the Sprite key under a DIFFERENT tenant than the
  // one this session's key already folded under on a prior provision,
  // splitting one session across two Sprite identities (audit #2265 finding 1).
  if (!tenant.ok) {
    return { ok: false, reason: 'provision_failed', detail: tenant.reason };
  }

  const result = await ensureAgentSessionSandbox({
    row: { ...row, workspaceId: row.id },
    intent: 'ensure',
    actor: { access: requester, tenantId: tenant.tenantId },
    deps: {
      store,
      host,
      substrate: { kind: 'sprite' },
      options: resolveSandboxNetworkOptions({ surface: 'session', egressIpTag: getConfiguredEgressIpTag() }),
      secret: getSandboxSessionSecret(),
      authorize: canRunCode,
      checkFullEgressEnablement: async () =>
        decideFullEgressEnablement({
          adminGateEnabled: isCodeExecutionEnabled(),
          containment: isContainmentVerified() ? { contained: true } : null,
        }),
      checkConcurrency: ({ ownerId, alreadyProvisioned }) => checkSessionConcurrency({
        session: row,
        ownerId,
        alreadyProvisioned,
        countLiveAgentSessions: (id) => store.countLive(id),
      }),
      // Opportunistic storage measurement, captured while the Sprite is still
      // awake right after provisioning — the one moment its bytes are free to
      // read. Without this the reconcile has no writer for
      // `storageMeasuredBytes` and prices every session at the never-measured
      // 0 floor while still advancing its watermark, silently discarding the
      // interval. Fire-and-forget inside the seam; throttled per session.
      // An env-bound session provisions its ENV instead of itself — the router
      // is inside the shared `ensureAgentSessionSandbox`, so this seam is the
      // only thing this call site has to supply for it.
      ensureEnvSandbox: ({ envId, intent }) =>
        ensureEnvSandboxForSession({ envId, intent, requester }),
      measureSessionStorage: async ({ workspaceId, handle }) => {
        await refreshSessionStorageMeasurement({
          handle,
          workspaceId,
          // The generation just minted — the CAS target for the write. Taken
          // from the handle, not the row: this is the VM the `du` runs on.
          spriteInstanceId: handle.spriteInstanceId ?? null,
          // NULL, not the row's value: this callback only fires on the `create`
          // arm, where the same operation resets the measurement columns (a new
          // Sprite generation is an empty filesystem). Passing the pre-provision
          // timestamp would let the throttle skip the baseline measurement of a
          // session re-provisioned inside the window, leaving the row null with
          // no other trigger to fix it.
          lastMeasuredAt: null,
          now: new Date(),
          persist: (measurement) => store.recordStorageMeasurement(measurement),
        });
      },
      now: () => new Date(),
    },
  });
  // The sprite is up: ask realtime to watch it for dev servers (dark unless
  // the preview feature is configured; fire-and-forget). The HOLDER is the
  // env for an env-bound session — whoever owns the sprite pointer.
  if (result.ok) requestDevPreviewWatch({ holder: resolveDevPreviewHolder(row) });
  return result;
}

/**
 * Opportunistically measure a WARM session's storage.
 *
 * The provisioner's own `measureSessionStorage` only fires on `create`, against
 * a filesystem that is empty by definition — so on its own it pins every session
 * at the baseline forever while the reconcile keeps advancing the watermark. The
 * figure that actually matters is the one taken while the agent is doing real
 * work, which is what this is for: call it where a sandbox is already awake and
 * a handle is cheap. Throttled per session (default 1h), so a burst of tool
 * calls costs at most one `du`.
 *
 * Fire-and-forget by contract: a billing observation must never fail, delay, or
 * be awaited by the work that triggered it.
 */
export async function measureWarmSessionStorage(input: {
  workspaceId: string;
  /**
   * Returns the sandbox to measure AND its own generation id. Both, because the
   * two can disagree: this path is fed by a sandbox the tool run ALREADY
   * acquired, so by the time the row is read below the session may have been
   * torn down and re-provisioned — the row would say B while the handle in hand
   * is still A. CASing on the row's value would then let A's bytes land on B
   * under a CAS that "succeeded", which is the bug the CAS exists to stop.
   */
  attach: () => Promise<{ exec: SandboxHandle['exec']; spriteInstanceId: string | null } | null>;
}): Promise<void> {
  try {
    const store = await getAgentSessionStore();
    const row = await store.findById(input.workspaceId);
    // Only a live row is worth measuring, and only when the throttle has elapsed
    // — checked BEFORE attaching so the common case costs one indexed read.
    if (!row || row.sandboxId === null || row.spriteTornDownAt !== null) return;
    if (!shouldRefreshMeasurement({
      lastMeasuredAt: row.storageMeasuredAt ?? null,
      now: new Date(),
      throttleMs: SESSION_STORAGE_MEASUREMENT_THROTTLE_MS,
    })) return;

    const handle = await input.attach();
    if (!handle) return;
    await refreshSessionStorageMeasurement({
      handle,
      workspaceId: input.workspaceId,
      // The MEASURED handle's own generation, never the row's. The row is read
      // for the throttle; the CAS has to describe the disk the `du` actually
      // walked, or a handle captured before a re-provision would persist the
      // old generation's bytes under the new generation's id.
      spriteInstanceId: handle.spriteInstanceId,
      lastMeasuredAt: row.storageMeasuredAt ?? null,
      now: new Date(),
      persist: (measurement) => store.recordStorageMeasurement(measurement),
    });
  } catch {
    // Best-effort: never let a billing observation surface as a tool failure.
  }
}

/**
 * END A SESSION: settle the row's lifecycle, then `destroy(rootId)`.
 *
 * **The tree operation is the removal, and it is the SAME removal that closes a
 * pane** — see `destroyWorkspaceTree`. What this function adds is the lifecycle
 * consequence a pane destroy does not have: a session owns a sandbox, an
 * `endedAt` and a billing history, and none of that is a fact about a node.
 *
 * **THE ORDER IS LOAD-BEARING, and it is lifecycle first.** The two writes are
 * deliberately not one transaction (a Sprite is outside the database; see
 * `destroyWorkspaceTree` for the full argument), so what matters is which
 * interrupted state is survivable:
 *
 *  - **Lifecycle, then tree** — a crash in between leaves an ended row and a
 *    tree that outlived it. Visible, harmless, and cleared by re-issuing the
 *    DELETE: `endAgentSession` answers `already_ended` as a no-op and the
 *    destroy then runs. Nothing is billing that nobody is watching, because
 *    `endAgentSession`'s FIRST durable write is `teardownRequestedAt` — from
 *    that instant the orphan reconciler owns the VM.
 *  - **Tree, then lifecycle** — a crash in between leaves the tree gone, the row
 *    un-stamped, and the Sprite alive with NO teardown request against it. The
 *    reconciler will not touch it (an explicit recorded intent is what licenses
 *    it to destroy anything), so it bills until a human notices. That is the one
 *    failure here that costs money and that no background process can see.
 *
 * The tree write is best-effort ON PURPOSE: the session is ended once the row
 * says so, and reporting a teardown failure because some layout rows outlived it
 * would tell the caller the compute is still running when it is not.
 */
export async function endSession(workspaceId: string): Promise<EndAgentSessionResult> {
  const [store, host] = await Promise.all([getAgentSessionStore(), getSandboxHost()]);
  const row = await store.findById(workspaceId);
  const ended = await endAgentSession({ workspaceId, deps: { store, host, now: () => new Date() } });
  if (!ended.ok) return ended;

  // The acting user is the workspace's OWNER: this write binds nothing, so the
  // gate has nothing to judge, and the owner is the identity the row itself
  // carries rather than one this call would have to be told.
  const ownerId = row?.ownerId;
  if (ownerId !== undefined) {
    // `requireEnded` re-reads `endedAt` inside the destroy's own transaction, so
    // an admission that reopened this session between the stamp above and the
    // write below keeps its tree instead of having it wiped out from under it.
    // See the flag's own doc for the ghost that produces.
    // Binds nothing, so no credential is judged: the owner, as the system teardown it is, reaching no drive.
    const destroyed = await destroyWorkspaceTree({ workspaceId, actor: automationActor(ownerId, 'session-end-teardown', inDrives()), requireEnded: true });
    if (destroyed.status === 'refused' && destroyed.code === 'session_reopened') {
      // Not a failure: the session is live again because someone put work into
      // it, and the tree that work created is the one that should stand.
      loggers.api.info('Session end did not destroy its tree: it was reopened by a concurrent admission', {
        workspaceId,
      });
    } else if (destroyed.status !== 'ok') {
      loggers.api.error('Session ended but its tree was not destroyed; re-issuing the end will clear it', undefined, {
        workspaceId,
        status: destroyed.status,
        ...(destroyed.status === 'refused' ? { code: destroyed.code } : {}),
      });
    }
  }
  return ended;
}

export async function listSessions(filter: AgentSessionListFilter): Promise<AgentSessionDTO[]> {
  const store = await getAgentSessionStore();
  return listAgentSessions({ filter, deps: { store } });
}

/**
 * The sandbox this session's work actually runs on, or null when there is none.
 *
 * **This is not `session.sandboxId`, and the difference is the whole point of an
 * environment.** An env-bound session is CHECK-forbidden from holding a Sprite
 * pointer of its own (`agent_workspaces_env_no_sprite_check`), so reading that
 * column answers `null` for its entire life no matter how live the machine it
 * is working on. Anything that resolves a sandbox FROM THE ROW therefore has to
 * ask which row owns the machine first — and that question is answered here,
 * once, rather than at each call site.
 *
 * Two call sites need it and both were wrong without it: closing a shell
 * (a null sandbox skips `killSession` and drops the row anyway, leaving a PTY
 * running on a SHARED, long-lived VM that nothing points at) and the
 * files/diff/git-blob browsing routes (a null sandbox reads as
 * `not_started`, so the file browser denies a session whose env is running).
 * The tool and shell-open paths never had the bug because they resolve their
 * sandbox from `ensureAgentSessionSandbox`'s RESULT, which already routes.
 *
 * The DECISION is `resolveLiveSandboxId`'s, in `@pagespace/lib` beside
 * `deriveSandboxStatus`, which answers the sibling question off the same two
 * inputs. What lives here is only this app's half: fetching the env row.
 */
export async function resolveSessionLiveSandboxId(session: AgentSessionRecord): Promise<string | null> {
  if (session.envId === null) return resolveLiveSandboxId(session, null);
  const env = await (await getDriveEnvStore()).findById(session.envId);
  // A vanished env is a delete racing this read, not a state — the FK cascades,
  // so the session is on its way out too. No machine we can see is no machine.
  return env === null ? null : resolveLiveSandboxId(session, env);
}

/**
 * One session's wire DTO, with its env's Sprite pointers resolved.
 *
 * The single-row counterpart of the listing's LEFT JOIN. `sandboxStatus` is a
 * reading of whichever row owns the machine — the session's own for an ordinary
 * session, the ENV's for an env-bound one — so a route that answers with a
 * session must resolve the env before projecting it, or it reports every live
 * environment as `'none'` (the session's own Sprite columns being
 * CHECK-forbidden to hold anything).
 *
 * Async for the env-bound case only: an ordinary session issues no query at all.
 */
export async function toSessionDTOWithEnv(row: AgentSessionRecord): Promise<AgentSessionDTO> {
  if (row.envId === null) return toAgentSessionDTO(row, null);
  const env = await (await getDriveEnvStore()).findById(row.envId);
  // A null env is a delete racing this read, not a state: the FK cascades, so
  // the session row is on its way out too. Reporting `'none'` says the only
  // honest thing — there is no machine here that we can see.
  return toAgentSessionDTO(row, env);
}

export type { AgentSessionRecord, AgentSessionListFilter };
