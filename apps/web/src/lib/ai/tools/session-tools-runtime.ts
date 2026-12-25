import { ASSISTANT_DEFAULT_UNAVAILABLE, ASSISTANT_DEFAULT_UNAVAILABLE_MESSAGE, type ReachableEnvironment } from '@pagespace/lib/drive-envs/env-contract';
import { MACHINE_FUNDING_MESSAGES, isMachineFundingRefusal } from '@pagespace/lib/billing/machine-funding';
/**
 * Production wiring for the session + shell tool families.
 *
 * Binds `createSessionTools` to: the agent-sessions runtime (the SAME
 * ensure/provision/end path the API routes use — one CAS, one lifecycle), the
 * shells runtime, the shellId-keyed realtime IO (`shell-io.ts`), and the
 * WORKER DISPATCH — an internal POST through the standard chat routes, so a
 * spawned worker's turn runs on the exact `ai_stream_sessions` server-owned
 * streaming pipeline a normal conversation uses and shows up live in the
 * sidebar. NEVER a second engine: this module contains no model call.
 *
 * The dispatch acts as the CALLER — it NAMES the acting user in a payload it
 * SIGNS, rather than borrowing that user's browser credential. The worker still
 * runs as the same person who asked for it, through the same admission control
 * (credit gate, takeover discipline) the interactive path runs; what changed is
 * how the internal hop proves itself.
 *
 * It used to forward the live request's own cookie/Bearer/origin out of
 * `next/headers` and mint a CSRF token bound to that session. That made a live
 * browser-ish credential a PRECONDITION for one agent messaging another, so
 * every server-side surface — the voice bridge, cron, the workflow executor, the
 * channel mention responder — was refused outright ("the calling request carries
 * no session credentials to dispatch with"), and an SDK/CLI caller on a Bearer
 * could never reach a global-assistant worker at all. Signing removes the
 * precondition and the forwarded-cookie surface together. See
 * `@pagespace/lib/auth/agent-dispatch-payload` for what the signature does and
 * does not prove.
 *
 * The chain depth rides the SIGNED payload now, and the receiving route rebuilds
 * `X-Agent-Dispatch-Depth` from it, so the pure depth cap keeps terminating
 * across the hop on a value no caller can forge.
 */

import { authorizeGridSource } from '../chat-pipeline/presentation-host';
import { filterToolsForPresentation, hasGridSource } from '../core/presentation-policy';
import { assistantIsAskedFirst, resolveAssistantWorkspaceAccess } from '@/lib/drive-envs/assistant-environment-policy';
import { findOwnImagoHomeDriveId } from '@/lib/ai/core/imago-agent-context';
import { resolveUserAssistantIdentity } from '@/lib/ai/core/user-assistant-identity';
import { authorizeAssistantWorkspace } from '@/lib/ai/core/assistant-workspace-access';
import { SWITCH_ENVIRONMENT_HINT, listSwitchableEnvironments } from '@/lib/drive-envs/assistant-environment-default';
import { conversationRanOnManagedKey } from '@/lib/ai/core/model-key-source';
import { createId } from '@paralleldrive/cuid2';
import { db } from '@pagespace/db/db';
import { and, eq, inArray, isNotNull, ne, desc } from '@pagespace/db/operators';
import { pages } from '@pagespace/db/schema/core';
import { conversations, messages as globalMessages } from '@pagespace/db/schema/conversations';
import { agentWorkspaceNodes } from '@pagespace/db/schema/agent-workspace-nodes';
import { findChatMembership } from '@pagespace/lib/services/agent-workspaces/workspace-membership-store';
import { canUserViewPage, getDriveIdsForUser, getUserAccessLevel } from '@pagespace/lib/permissions/permissions';
import {
  canRunCodeForSession,
  resolveDriveMembership,
} from '@pagespace/lib/services/agent-workspaces/agent-workspace-tenant';
import { isDriveWithinCredentialScope } from '@pagespace/lib/agent-workspaces/credential-scope';
import { decideAgentSessionRenameAccess } from '@pagespace/lib/agent-workspaces/decide-workspace-access';
import {
  MAX_SESSION_NAME_LENGTH,
  nextUniqueSessionName,
} from '@pagespace/lib/agent-workspaces/session-contract';
import { decideAgentSessionAccess } from '@pagespace/lib/agent-workspaces/decide-workspace-access';
import { namedAgentPage, redactConversationTitleForViewer } from '@pagespace/lib/agent-workspaces/redact-conversation-listing';
import { loggers } from '@pagespace/lib/logging/logger-config';
import { audit } from '@pagespace/lib/audit/audit-log';
import {
  AGENT_DISPATCH_SIGNATURE_HEADER,
  signAgentDispatch,
} from '@pagespace/lib/auth/agent-dispatch-payload';
import { deriveSandboxStatus } from '@pagespace/lib/services/agent-workspaces/workspace-status';
import { findSessionEnvironmentFacts, getDriveEnvStore, localEnvShellAccess } from '@/lib/drive-envs/drive-envs-runtime';
import {
  checkAccessForSubject,
  checkSessionAccess,
  checkSessionEndAccess,
  createConversationInSession,
  endSession,
  ensureDriveSessionForConversation,
  ensureEnvironmentSession,
  ensureGlobalSandboxSession,
  findSessionForConversation,
  findSessionRecord,
  listSessions,
  listSessionConversationsBulk,
  provisionSessionSandbox,
  renameSession,
  spawnAutoSession,
  getAgentSessionStore,
  agentDefaultEnvId,
  isOwnHomeDrive,
  type AutoSessionEnv,
} from '@/lib/agent-workspaces/agent-workspaces-runtime';
import { IMAGO_WORKSPACE_LABEL, workspaceLabelOf } from '@/lib/agent-workspaces/workspace-label';
import { countOpenConversations } from '@/lib/agent-workspaces/conversation-cap';
import { applyLayoutCommandForWorkspace, layoutCommand } from '@/lib/agent-workspaces/workspace-node-placement';
import { readWorkspaceNodes } from '@/lib/agent-workspaces/workspace-node-runtime';
import {
  AgentNotInSessionDriveError,
  SessionFullError,
} from '@/lib/agent-workspaces/create-conversation-in-workspace';
import { MAX_SESSION_CONVERSATIONS } from '@pagespace/lib/agent-workspaces/plan-spawn-worker';
import { conversationRepository } from '@/lib/repositories/conversation-repository';
import {
  getSessionShellStore,
  killShellById,
  listShellsBulk,
  spawnShell,
} from '@/lib/agent-workspaces/workspace-shells-runtime';
import { abortConversationStreams } from '@/lib/ai/core/abort-conversation-streams';
import {
  createSessionTools,
  type DispatchOutcome,
  type OwnWorkspaceSummary,
  type SharedWorkspaceSummary,
  type SessionWorkspaceListing,
  type SessionToolsDeps,
  type TranscriptEntry,
  TERMINAL_OPENED_BY_OWNER,
} from './session-tools';
import { createShellIo, realtimeShellIoTransport } from './shell-io';
import { productionResolveEnvironmentTarget, productionSandboxGate, resolveSandboxActorContext } from './sandbox-tools-runtime';
import { PAUSED_COMPUTER_MESSAGE } from './sandbox-tools';
import { toolActor } from './tool-actor';
import { terminalOpenToAssistants } from '@pagespace/lib/agent-workspaces/shells-contract';
import type { ToolExecutionContext } from '../core/types';
import { conversationMayReachPersistentEnvironments, ENV_UNREACHABLE_MESSAGE } from '@pagespace/lib/env-bridge/decide-env-reach';
import { OWN_SANDBOX_LABEL, sessionEnvironmentLabel } from '@pagespace/lib/services/sandbox/environment-directory';
import { DENIAL_MESSAGES, localRefusalToToolDenial, nameEnvironmentOnResult, type SandboxActorContext, type SandboxEnvironmentTarget } from '@pagespace/lib/services/sandbox/tool-runners';
import { conversationPageId } from '@pagespace/lib/conversations/conversation-page';
import { viewableAgentPages, viewerCanViewPageOf } from '@/lib/agent-workspaces/viewable-agent-pages';
import { derivedCredentialEvidence, type AccessActor } from '@pagespace/lib/permissions/access-actor';
import { AGENT_CALLER } from '@/lib/monitoring/conversation-use';

// ---------------------------------------------------------------------------
// Worker dispatch through the standard chat pipeline
// ---------------------------------------------------------------------------

/**
 * The self base URL for the internal hop.
 *
 * The CONFIGURED origin is authoritative, never the request's routing headers,
 * for two reasons:
 *
 *  1. **Correctness.** Deriving the scheme from `x-forwarded-proto` breaks the
 *     documented plain-HTTP deployment: `host` is present but the forwarded
 *     proto is not, so a header-first resolver builds `https://localhost:3000`
 *     and every dispatch fails before it reaches the chat pipeline.
 *  2. **Safety.** This hop carries a SIGNED dispatch payload. Letting a
 *     client-supplied `x-forwarded-host` choose the destination would let a
 *     forged header steer a valid signature at an attacker-chosen origin, which
 *     is a credential-exfiltration shape whether the credential is a cookie (as
 *     it once was here) or an HMAC. The configured value cannot be influenced
 *     per-request either way; note that only `WEB_APP_URL` is in the boot schema
 *     (`env-validation.ts`), so the `NEXT_PUBLIC_APP_URL` fallback is validated
 *     here rather than at startup — which is why this guard is not redundant.
 *
 * Same precedence as every other self-URL consumer in the repo (see
 * `services/email-service.ts`): `WEB_APP_URL`, then `NEXT_PUBLIC_APP_URL`.
 */
export function resolveSelfBaseUrl(): string | null {
  const configured = process.env.WEB_APP_URL || process.env.NEXT_PUBLIC_APP_URL;
  if (!configured) return null;
  const normalized = configured.replace(/\/$/, '');
  // Absolute HTTP(S) guard. `new URL()` alone is not enough: `localhost:3000` —
  // the single most common way to misconfigure this — parses happily with
  // protocol `localhost:`, so a bare-hostname value would sail through and then
  // fail deep inside `fetch` with an opaque error instead of the actionable
  // "not configured" message this branch exists to produce.
  try {
    const parsed = new URL(normalized);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
  } catch {
    return null;
  }
  return normalized;
}

/**
 * The latest completed assistant turn — what a `wait: true` dispatch hands
 * back after the drained stream finishes.
 *
 * ONE conversation-scoped query since the message-table merge (epic
 * "Agent-Session Single Source of Truth", Phase 4 / D6 — reader cutover).
 * Page-anchored transcripts used to live in `chat_messages` and
 * global-assistant ones in `messages`; both now live in `messages`, and a
 * conversation id is globally unique (cuid2), so the `pageId` half of the old
 * page-branch predicate was never load-bearing — the page is
 * `conversations.contextId` and is already implied by the conversation.
 *
 * The global branch GAINS `status <> 'streaming'`, which only the page branch
 * had: a streaming placeholder is an empty row, and returning it as "the
 * reply" reported a completed dispatch as an empty answer. Same correctness
 * class as `readSessionTranscript`'s `pending` mapping below.
 */
async function readLatestAssistantReply(conversationId: string): Promise<string> {
  const [row] = await db
    .select({ content: globalMessages.content })
    .from(globalMessages)
    .where(
      and(
        eq(globalMessages.conversationId, conversationId),
        eq(globalMessages.role, 'assistant'),
        eq(globalMessages.isActive, true),
        ne(globalMessages.status, 'streaming'),
      ),
    )
    .orderBy(desc(globalMessages.createdAt))
    .limit(1);
  return row?.content ?? '';
}

/**
 * POST one turn through the standard chat pipeline as the calling user.
 *
 * `wait: false` returns once the run is ADMITTED (status line received) and
 * abandons the response body — the generation is server-owned
 * (`ai_stream_sessions`) and deliberately not tied to its HTTP reader, so
 * cancelling the body leaves the worker running and visible in active-streams.
 * `wait: true` drains the stream to completion, then reads the reply off the
 * transcript.
 *
 * There is ONE path and no credential branch. The hop signs a payload naming
 * `userId` as the actor; it does not read, forward, or require anything about
 * the ambient request — which is precisely why a voice call, a cron run, a
 * workflow step, and a browser turn can all dispatch identically. See
 * `@pagespace/lib/auth/agent-dispatch-payload`.
 *
 * `scope` is the CEILING inherited from whatever credential started the chain,
 * not a grant. It rides the signed body so a worker dispatched by a drive-scoped
 * MCP token cannot come out the other side of the hop unscoped.
 */
export async function dispatchThroughChatPipeline(input: {
  conversationId: string;
  agentPageId: string | null;
  input: string;
  /** The dispatching caller: the worker runs as them, with their credential's ceremony evidence (SEC-2/3). */
  actor: AccessActor;
  depth: number;
  wait: boolean;
  scope: { allowedDriveIds: string[]; mcpTokenId?: string };
  /** BYOK (ADR 0009): the key the dispatching run is on, signed into the hop so the worker's turn keeps it. */
  callerKeySource?: 'managed' | 'user_key';
}): Promise<DispatchOutcome> {
  const base = resolveSelfBaseUrl();
  if (!base) {
    return {
      ok: false,
      reason: 'failed',
      detail: 'the app\'s own URL is not configured (set WEB_APP_URL or NEXT_PUBLIC_APP_URL)',
    };
  }

  // ONE internal path, whatever the worker is (epic "Agent-Session Single
  // Source of Truth", Phase 5 — chat route consolidation). A page worker sends
  // `chatId`; a global worker sends none, and the receiving route's strategy
  // selection resolves its conversation. The target is now the internal
  // dispatch route rather than the public `/api/ai/chat`, because the public
  // URL's auth matrix is a policy about untrusted clients addressing arbitrary
  // conversation ids — a policy that has no bearing on a hop whose actor the
  // tool layer already authorized, and whose body is signed.
  const url = `${base}/api/internal/agent-dispatch`;

  const { body, signatureHeader } = signAgentDispatch({
    v: 2,
    actingUserId: input.actor.userId,
    conversationId: input.conversationId,
    chatId: input.agentPageId,
    depth: input.depth,
    allowedDriveIds: input.scope.allowedDriveIds,
    ...(input.scope.mcpTokenId ? { originatingMcpTokenId: input.scope.mcpTokenId } : {}),
    // A synthetic id marks a server-side dispatch — it identifies this dispatch,
    // not a browser tab.
    browserSessionId: `agent-dispatch-${createId()}`,
    messageId: createId(),
    text: input.input,
    // The worker opens org drives exactly as far as the dispatching credential could.
    authentication: derivedCredentialEvidence(input.actor),
    ...(input.callerKeySource ? { callerKeySource: input.callerKeySource } : {}),
  });

  const requestHeaders: Record<string, string> = {
    'content-type': 'application/json',
    [AGENT_DISPATCH_SIGNATURE_HEADER]: signatureHeader,
  };

  let response: Response;
  try {
    response = await fetch(url, { method: 'POST', headers: requestHeaders, body });
  } catch (error) {
    // A FIXED message, never the raw fetch/network error (issue #2262 finding
    // 3) — the real cause (DNS, connection refused, TLS) is an internal detail
    // logged server-side, not something to hand a model dispatching a turn.
    loggers.ai.error('session dispatch: could not reach the chat pipeline', error instanceof Error ? error : undefined, {
      conversationId: input.conversationId,
    });
    return { ok: false, reason: 'failed', detail: 'could not reach the chat pipeline to dispatch this turn' };
  }

  if (!response.ok) {
    let detail = `chat pipeline answered ${response.status}`;
    try {
      const parsed = (await response.json()) as { error?: string };
      if (parsed.error) detail = parsed.error;
    } catch {
      // The status line is the answer.
    }
    return { ok: false, reason: 'failed', detail };
  }

  if (!input.wait) {
    // Admitted. The generation is server-owned; the abandoned body must not
    // hold this process's connection open.
    void response.body?.cancel().catch(() => {});
    return { ok: true, waited: false };
  }

  try {
    await response.text();
  } catch (error) {
    loggers.ai.warn('session dispatch: waiting stream ended abnormally', {
      conversationId: input.conversationId,
      error: error instanceof Error ? error.message : String(error),
    });
  }
  const reply = await readLatestAssistantReply(input.conversationId);
  return { ok: true, waited: true, reply };
}

// ---------------------------------------------------------------------------
// Listings / transcripts
// ---------------------------------------------------------------------------

/**
 * The caller's whole workspace, in the tool family's OWN address namespace:
 * workers are the session's conversations (their ids are what send/read/
 * kill_session take), shells are the workspace's PTYs, and the sandbox status
 * is the one Sprite they all share (review H2b — the old listing enumerated
 * workspace-row ids no verb could address, and never delivered the promised
 * agent labels). Newest first, capped at {@link MAX_SESSION_CONVERSATIONS} —
 * the same ceiling a session's conversations are created under, so the
 * listing can never be truncated by anything the cap didn't already permit
 * to exist (issue #2262 finding 4 — no unbounded `db.select()` feeding model
 * context).
 *
 * Metadata exposure (issue #2262 finding 6): every active conversation in the
 * session lists — including siblings the CALLER did not spawn — by agent and
 * row, to whichever member's agent asks. Shared-workspace semantics: a
 * session is one shared sandbox and filesystem by design, so knowing what
 * else is running there is the same visibility a human teammate has glancing
 * at the sidebar.
 *
 * TITLES follow the one listing redaction rule
 * (`redactConversationTitleForViewer` — full rule documented on
 * `listSessionConversationsBulk`): the workspace's owner sees them all; a
 * caller listing a workspace they do NOT own (their conversation was spawned
 * into a shared one) sees `(private thread)` for siblings that are neither
 * theirs nor deliberately shared.
 *
 * THAT RULE IS ALSO THE ADDRESSABILITY RULE NOW. It used to be strictly weaker
 * than the verbs' gate — this note read "TRANSCRIPT content stays owner-gated
 * either way" — and once the verbs widened from ownership to drive membership,
 * leaving it that way would have shown an agent `(private thread)` for a row it
 * could nonetheless message and read. So the verbs consult the SAME predicate
 * (`isConversationVisibleToViewer`): a foreign worker is addressable exactly
 * when its title is legible here. A thread stays private until its owner shares
 * it, and "seeing a sibling listed here grants no access to what it said" stays
 * true for every redacted row.
 */
async function listWorkspaceWorkers({
  workspaceId,
  callerConversationId,
  actor,
}: {
  workspaceId: string;
  callerConversationId: string;
  actor: AccessActor;
}): Promise<SessionWorkspaceListing> {
  const store = await getAgentSessionStore();
  const [row, workerRows, shells] = await Promise.all([
    store.findById(workspaceId),
    db
      .select({
        conversationId: conversations.id,
        title: conversations.title,
        agentPageId: conversations.contextId,
        type: conversations.type,
        agentTitle: pages.title,
        ownerId: conversations.userId,
        isShared: conversations.isShared,
      })
      // MEMBERSHIP IS THE JOIN — the node that binds the thread says which
      // workspace holds it and whether it is on screen, in one row.
      .from(agentWorkspaceNodes)
      .innerJoin(conversations, eq(conversations.id, agentWorkspaceNodes.targetId))
      .leftJoin(pages, eq(pages.id, conversations.contextId))
      .where(
        and(
          eq(agentWorkspaceNodes.rootId, workspaceId),
          eq(agentWorkspaceNodes.targetKind, 'chat'),
          eq(conversations.isActive, true),
          // A thread the human took OFF THE GRID is gone from their pane
          // surface — `list_sessions` must agree, or an agent keeps seeing
          // (and dispatching to) a sibling the user believes they closed. It
          // is the node's own `parentId` now, so the tool's listing and the
          // grid cannot disagree about which threads are showing.
          isNotNull(agentWorkspaceNodes.parentId),
        ),
      )
      .orderBy(desc(conversations.createdAt))
      .limit(MAX_SESSION_CONVERSATIONS),
    getSessionShellStore().then((shellStore) => shellStore.list(workspaceId)),
  ]);

  // An env-bound session reads its sandbox off the ENV's row (its own Sprite
  // columns are CHECK-forbidden to hold anything), so resolve the env before
  // classifying — otherwise `list_sessions` reports every live environment as
  // 'none' and an agent concludes it has no machine.
  const env = row?.envId ? await (await getDriveEnvStore()).findById(row.envId) : null;

  // Its shells all run where the conversation's own id runs, so that id is
  // their environment's address, named as the directory names it.
  const ownFacts = row?.envId && shells.length > 0 ? await findSessionEnvironmentFacts(row.envId) : null;
  const environment = { id: callerConversationId, label: ownFacts ? sessionEnvironmentLabel(ownFacts) : OWN_SANDBOX_LABEL };

  const asksFirst = env?.substrate === 'local' && shells.length > 0 && (await assistantIsAskedFirst(actor.userId, callerConversationId, env.id));

  const viewablePageIds = await viewableAgentPages(
    actor,
    workerRows.map((worker) => ({ ownerId: worker.ownerId, agentPageId: conversationPageId({ type: worker.type, contextId: worker.agentPageId }) })),
  );

  return {
    sandbox: row ? deriveSandboxStatus(row, env) : 'none',
    workers: workerRows.map((worker) => ({
      sessionId: worker.conversationId,
      name:
        redactConversationTitleForViewer({
          viewerId: actor.userId,
          // A vanished workspace row (FK-nulled edge) has no owner to grant
          // through — the empty id matches nobody, so the rule fails CLOSED.
          workspaceOwnerId: row?.ownerId ?? '',
          conversation: {
            ownerId: worker.ownerId,
            isShared: worker.isShared,
            viewerCanViewPage: viewerCanViewPageOf({ type: worker.type, contextId: worker.agentPageId }, viewablePageIds),
            title: worker.title,
          },
        }) ?? '',
      agent: listedAgent(
        namedAgentPage({
          viewerId: actor.userId,
          ownerId: worker.ownerId,
          agentPageId: conversationPageId({ type: worker.type, contextId: worker.agentPageId }),
          viewablePageIds,
        }).agentPageId,
        worker.agentTitle,
      ),
      isCaller: worker.conversationId === callerConversationId,
    })),
    shells: shells.map((shell) => ({
      shellId: shell.id,
      name: shell.name,
      createdAt: shell.createdAt.toISOString(),
      environment,
      ...(asksFirst && !terminalOpenToAssistants(shell.openedBy) && { unavailable: TERMINAL_OPENED_BY_OWNER }),
    })),
  };
}

/**
 * ALL the caller's active workspaces (their newest
 * `MAX_ACTIVE_WORKSPACES_PER_OWNER` slice, same as the sidebar — which is all
 * of them, see below) with each one's workers — the discovery half of
 * resource-addressed orchestration: every worker id here is addressable by
 * the verbs from anywhere, and every workspaceId is a valid `spawn_session`
 * `workspace` target. Composed from the SAME primitives the sidebar uses
 * (`listSessions` + `listSessionConversationsBulk`), never a second query
 * shape; agent labels resolved in one batched lookup.
 *
 * Owned, and separately ACCESSIBLE: every row is decided by
 * `decideAgentSessionAccess`, the same one gate `listSharedWorkspaces` and the
 * routes run, because owning a workspace in a drive you have been removed from
 * does not entitle you to it. See the comment on the filter.
 */
async function listOwnWorkspaces({
  actor,
  excludeWorkspaceId,
  callerConversationId,
}: {
  actor: AccessActor;
  callerConversationId?: string;
  excludeWorkspaceId?: string;
}): Promise<OwnWorkspaceSummary[]> {
  const { userId } = actor;
  // The exclusion runs AFTER `listSessions`' own listing cap, not as a
  // query-level filter before it — deliberately, not an oversight: a
  // pre-cap exclusion would need a new filter shape on the shared store
  // (`AgentSessionListFilter`) for a scenario that cannot occur. The store's
  // `.limit()` and the spawn ceiling are the SAME
  // `MAX_ACTIVE_WORKSPACES_PER_OWNER` constant (contract.ts), and the
  // ceiling is STRUCTURAL (`createIfUnderLimit`'s atomic count-and-insert) —
  // no owner can ever HAVE more active workspaces than one listing shows, so
  // `listSessions` never actually truncates here and this filter can never
  // drop a workspace that a pre-cap exclusion would have backfilled (review
  // finding — CodeRabbit; the two-constants coupling this used to lean on is
  // now one constant, pinned by session-list-limit-invariant.test.ts). If
  // the cap ever stops being structural, revisit this filter's ordering.
  const owned = (await listSessions({ ownerId: userId })).filter(
    (session) => session.workspaceId !== excludeWorkspaceId,
  );

  // OWNERSHIP IS NOT ACCESS (review finding — MAJOR, `list_sessions`).
  //
  // This listing filtered on `ownerId` alone, which made it the one
  // session-surface read with no access predicate — `listSharedWorkspaces`
  // below runs `decideAgentSessionAccess` per row, and so does every route.
  // The decision is explicit that the gate binds the OWNER too ("losing the
  // drive loses its working contexts"), so an owner removed from a drive was
  // refused the detail view by `list_sessions`' own revocation re-check and
  // then handed the same workspace one field over, under `otherWorkspaces`.
  // One documented rule, enforced in one branch and waived in its sibling.
  //
  // The SAME one decision, never a second predicate. Membership resolves once
  // per distinct drive rather than per workspace, since an owner's workspaces
  // cluster into few drives; a global-assistant workspace (`driveId` null) is
  // owner-only by construction and needs no lookup at all.
  const driveIds = [...new Set(owned.flatMap((s) => (s.driveId ? [s.driveId] : [])))];
  const membershipByDrive = new Map(
    await Promise.all(
      driveIds.map(
        async (driveId) => [driveId, await resolveDriveMembership({ actor, driveId })] as const,
      ),
    ),
  );
  const ordinarilyVisible = owned.filter(
    (session) =>
      decideAgentSessionAccess({
        requesterId: userId,
        session: { ownerId: session.ownerId, driveId: session.driveId },
        // Absent from the map only if `driveId` is null, which the decision
        // handles on its own branch; `null` there would deny.
        driveMembership: session.driveId ? membershipByDrive.get(session.driveId) ?? null : null,
      }).allowed,
  );
  const sessions = await filterAssistantWorkspaces(actor, callerConversationId, ordinarilyVisible);
  if (sessions.length === 0) return [];

  const workersBySession = await listSessionConversationsBulk(sessions.map((s) => s.workspaceId), actor);
  const agentTitles = await resolveAgentTitles(workersBySession);

  return sessions.map((session) => ({
    workspaceId: session.workspaceId,
    name: session.name,
    driveId: session.driveId,
    sandbox: session.sandboxStatus,
    workers: (workersBySession.get(session.workspaceId) ?? []).map((worker) => ({
      sessionId: worker.conversationId,
      name: worker.title ?? '',
      agent: listedAgent(worker.agentPageId, worker.agentPageId === null ? null : agentTitles.get(worker.agentPageId)),
    })),
  }));
}

/** The agent of a listed worker; null when it has none, or none this caller may be told. */
function listedAgent(agentId: string | null, title: string | null | undefined): { agentId: string; title: string } | null {
  return agentId === null ? null : { agentId, title: title ?? '' };
}

/** The one batched agent-label lookup both cross-workspace listings share. */
async function resolveAgentTitles(
  workersBySession: Awaited<ReturnType<typeof listSessionConversationsBulk>>,
): Promise<Map<string, string>> {
  const agentPageIds = [
    ...new Set(
      [...workersBySession.values()].flat().flatMap((w) => (w.agentPageId ? [w.agentPageId] : [])),
    ),
  ];
  const agentTitles = new Map<string, string>();
  if (agentPageIds.length > 0) {
    const agentRows = await db
      .select({ id: pages.id, title: pages.title })
      .from(pages)
      .where(inArray(pages.id, agentPageIds));
    for (const row of agentRows) agentTitles.set(row.id, row.title);
  }
  return agentTitles;
}

/**
 * The most SHARED workspaces (other members' sessions in drives the caller
 * belongs to) one `list_sessions` call reports. The caller's OWN set needs
 * no such bound — `MAX_ACTIVE_WORKSPACES_PER_OWNER` is a structural spawn
 * ceiling, so a listing can never truncate it — but the member-visible set
 * has no structural ceiling behind it (N members × their own caps), so this
 * cap is a REAL truncation bound: newest activity first, the rest silently
 * beyond the horizon. Sized to the same figure as the own-set cap
 * (`MAX_ACTIVE_WORKSPACES_PER_OWNER`) so one listing's total stays
 * model-context-shaped.
 */
const MAX_MEMBER_VISIBLE_WORKSPACES = 100;

/**
 * Workspaces the caller can ACCESS as a drive member without owning them —
 * the discovery HALF of the spawn gate, restoring symmetry PR #2336 flagged:
 * `spawn_session`'s explicit-`workspaceId` path admits any caller
 * `checkSessionAccess` allows (owner OR drive member), while discovery only
 * enumerated owned workspaces — so a member could target a shared workspace
 * by id but never learn the id from `list_sessions`.
 *
 * Per-row access is decided by the SAME one pure decision the spawn gate
 * uses — `decideAgentSessionAccess`, fed by the same `resolveDriveMembership`
 * gather (`checkAccessForSubject`'s exact composition) — never a second
 * predicate. Candidate drives come from the caller's drive relationships
 * (`getDriveIdsForUser`, deliberately over-broad: it includes
 * page-permission-only drives whose membership resolves to `'none'`, which
 * the decision then denies — an over-broad candidate set filtered by the one
 * real gate beats a hand-rolled narrower query that could drift from it).
 *
 * Worker rows come from the same `listSessionConversationsBulk` primitive as
 * every other listing, with titles routed through the ONE redaction rule
 * (`redactConversationTitleForViewer`): the caller sees their own and
 * deliberately-shared titles; another member's private thread keeps its row
 * (activity — the orchestration signal) as `(private thread)`, and is
 * not addressable by the verbs either — same predicate, one answer.
 * Bounded by {@link MAX_MEMBER_VISIBLE_WORKSPACES} (see its doc).
 */
async function listSharedWorkspaces({
  actor,
  excludeWorkspaceId,
  callerConversationId,
}: {
  actor: AccessActor;
  callerConversationId?: string;
  excludeWorkspaceId?: string;
}): Promise<SharedWorkspaceSummary[]> {
  const { userId } = actor;
  const candidateDriveIds = await getDriveIdsForUser(actor);
  if (candidateDriveIds.length === 0) return [];

  const memberships = await Promise.all(
    candidateDriveIds.map(async (driveId) => ({
      driveId,
      membership: await resolveDriveMembership({ actor, driveId }),
    })),
  );

  const sessionsPerDrive = await Promise.all(
    memberships
      .filter(({ membership }) => membership !== 'none')
      .map(async ({ driveId, membership }) => {
        // The ownerless `{ driveId }` filter: every ACTIVE session in the
        // drive, any owner — the sidebar's own store primitive, its per-query
        // cap included.
        const sessions = await listSessions({ driveId });
        return sessions.filter(
          (session) =>
            // The caller's own sessions belong to the OWN listing; the
            // current workspace is the top-level detail view.
            session.ownerId !== userId &&
            session.workspaceId !== excludeWorkspaceId &&
            // THE gate — the same pure decision `checkSessionAccess` applies
            // on spawn_session's explicit-workspaceId path.
            decideAgentSessionAccess({
              requesterId: userId,
              session: { ownerId: session.ownerId, driveId: session.driveId },
              driveMembership: membership,
            }).allowed,
        );
      }),
  );

  const visible = await filterAssistantWorkspaces(actor, callerConversationId, sessionsPerDrive.flat());
  const shared = visible
    .sort((a, b) => {
      // Newest activity first, nulls last, then newest created — the store's
      // own listing order, re-established across the merged drives.
      const activity = (b.lastActiveAt ?? '').localeCompare(a.lastActiveAt ?? '');
      return activity !== 0 ? activity : b.createdAt.localeCompare(a.createdAt);
    })
    .slice(0, MAX_MEMBER_VISIBLE_WORKSPACES);
  if (shared.length === 0) return [];

  const workersBySession = await listSessionConversationsBulk(shared.map((s) => s.workspaceId), actor);
  const agentTitles = await resolveAgentTitles(workersBySession);

  return shared.map((session) => ({
    workspaceId: session.workspaceId,
    name: session.name,
    // Non-null by construction: only drive-scoped sessions pass the filter
    // (a global-assistant session is owner-only, and own rows are excluded).
    driveId: session.driveId ?? '',
    sandbox: session.sandboxStatus,
    workers: (workersBySession.get(session.workspaceId) ?? []).map((worker) => ({
      sessionId: worker.conversationId,
      name:
        redactConversationTitleForViewer({
          viewerId: userId,
          workspaceOwnerId: session.ownerId,
          conversation: {
            ownerId: worker.ownerId,
            isShared: worker.isShared,
            viewerCanViewPage: worker.viewerCanViewPage,
            title: worker.title,
          },
        }) ?? '',
      agent: listedAgent(worker.agentPageId, worker.agentPageId === null ? null : agentTitles.get(worker.agentPageId)),
      lastActiveAt: worker.lastMessageAt?.toISOString() ?? null,
    })),
  }));
}

/**
 * A worker's recent turns, oldest-last-N first.
 *
 * ONE conversation-scoped query since the message-table merge (Phase 4 / D6 —
 * reader cutover). The old `agentPageId === null` branch picked the TABLE, not
 * the rows: `messages` for global-assistant threads, `chat_messages` for
 * page-anchored ones. With one table the branch has nothing left to decide —
 * `conversationId` alone selects the thread (cuid2, globally unique), and a
 * page conversation's page is `conversations.contextId`, already implied.
 *
 * GLOBAL THREADS GAIN THE `pending` MAPPING. Only the page branch carried
 * `status === 'streaming' ⇒ pending`; the global branch did not even select
 * `status`, so a turn still being generated was handed to the model as a
 * completed, empty message. Both now report it honestly. This is a deliberate
 * behaviour change on global threads and the one intended non-parity in this
 * reader.
 */
async function readSessionTranscript(input: {
  conversationId: string;
  agentPageId: string | null;
  limit: number;
}): Promise<TranscriptEntry[]> {
  const rows = await db
    .select({
      role: globalMessages.role,
      content: globalMessages.content,
      createdAt: globalMessages.createdAt,
      status: globalMessages.status,
    })
    .from(globalMessages)
    .where(and(eq(globalMessages.conversationId, input.conversationId), eq(globalMessages.isActive, true)))
    .orderBy(desc(globalMessages.createdAt))
    .limit(input.limit);
  return rows.reverse().map((row) => ({
    role: row.role === 'assistant' ? ('assistant' as const) : ('user' as const),
    content: row.content,
    at: row.createdAt,
    // A streaming placeholder is a turn still being generated — reported
    // honestly rather than read as an empty answer.
    ...(row.status === 'streaming' ? { pending: true as const } : {}),
  }));
}

// ---------------------------------------------------------------------------
// The wired deps
// ---------------------------------------------------------------------------

/** Where the person's own assistant could move this conversation, and the words for it. Nothing for a page agent. */
async function whereElse(actor: AccessActor, conversationId: string): Promise<{ hint: string; reachableEnvironments?: ReachableEnvironment[] }> {
  if (!(await resolveUserAssistantIdentity(actor, conversationId))) return { hint: '' };
  const reachableEnvironments = await listSwitchableEnvironments(actor, { conversationId }).catch(() => []);
  return { hint: reachableEnvironments.length > 0 ? SWITCH_ENVIRONMENT_HINT : '', reachableEnvironments };
}

type CallerSessionResolution =
  | { ok: true; session: NonNullable<Awaited<ReturnType<typeof findSessionForConversation>>> }
  | { ok: false; reason: 'no_session' | 'session_limit_reached' | 'not_permitted' | 'assistant_default_unavailable' | 'outside_drives' };

/**
 * Resolve the SESSION a worker would join for a caller conversation — a
 * worker works in its SPAWNER's workspace: same session, same sandbox, same
 * filesystem; that shared context is the point of spawning one.
 *
 * PERMISSION gates minting; workspace lifecycle state never does (issue
 * #2335's product decision — orchestration must work from any surface):
 *
 *  - A bound session is used AS IS, even if ended: ended sessions are
 *    resumable by the lifecycle's own model (ensure fresh-provisions them),
 *    and the worker's claim reopens the listing (`planSessionReopen`).
 *  - An unbound GLOBAL conversation mints a global session — the caller acts
 *    with the user's own authority, which is the whole permission check.
 *  - An unbound PAGE conversation mints a session in ITS AGENT'S drive,
 *    gated by the exact primitives the manual "New session" route enforces:
 *    the agent view check plus `checkAccessForSubject` on the drive. Same
 *    rules, one source of truth — no tool-only policy.
 *
 * Exported for unit tests.
 */
export async function resolveCallerSessionForWorker(
  callerConversationId: string,
  owner: AccessActor,
  /** The run's drive limit, `[]` for none: neither a bound workspace nor a new one may lie outside it. */
  allowedDriveIds: string[] = [],
): Promise<CallerSessionResolution> {
  const ownerId = owner.userId;
  const outside = (driveId: string | null) => !isDriveWithinCredentialScope(allowedDriveIds, driveId);
  const existing = await findSessionForConversation(callerConversationId);
  if (existing) {
    if (outside(existing.driveId ?? null)) return { ok: false, reason: 'outside_drives' };
    // A bound session is used AS IS — but "bound" is not "still allowed". The
    // binding is PERMANENT and drive membership is not, so without this the
    // early return hands a revoked member a worker (and therefore code
    // execution) inside another tenant's live sandbox and filesystem — the
    // richest thing this file can grant, on the one path that used to check
    // nothing. This is the SAME permission decision the explicit-workspaceId
    // branch of `resolveWorkerPlacement` runs, and it is permission-only:
    // `decideAgentSessionAccess` reads owner + drive membership and never
    // lifecycle state, so an ENDED session still resolves here exactly as
    // #2335 requires. Only revocation refuses.
    const access = await checkSessionAccess(owner, existing.id);
    if (!access.allowed) return { ok: false, reason: 'not_permitted' };
    if (await resolveUserAssistantIdentity(owner, callerConversationId) && !(await resolveAssistantWorkspaceAccess(owner, existing, { requireCompute: false })).ok) {
      return { ok: false, reason: 'not_permitted' };
    }
    return { ok: true, session: existing };
  }

  const conversation = await conversationRepository.getConversation(callerConversationId);
  if (!conversation || conversation.userId !== ownerId || !conversation.isActive) {
    return { ok: false, reason: 'no_session' };
  }

  const assistant = await resolveUserAssistantIdentity(owner, callerConversationId);
  if (assistant?.kind === 'classic') {
    if (outside(null)) return { ok: false, reason: 'outside_drives' };
    return mapEnsured(await ensureGlobalSandboxSession(callerConversationId, owner));
  }
  if (assistant?.kind === 'imago') {
    if (outside(assistant.homeDriveId)) return { ok: false, reason: 'outside_drives' };
    return mapEnsured(await ensureDriveSessionForConversation(callerConversationId, owner, assistant.homeDriveId, 'Imago', 'home', { requireHome: true }));
  }

  if (conversation.type === 'page' && conversation.contextId !== null) {
    const agent = await conversationRepository.getAiAgent(conversation.contextId);
    if (!agent) return { ok: false, reason: 'no_session' };
    if (outside(agent.driveId)) return { ok: false, reason: 'outside_drives' };
    if (!(await canUserViewPage(owner, agent.id))) return { ok: false, reason: 'not_permitted' };
    const access = await checkAccessForSubject(owner, {
      ownerId,
      driveId: agent.driveId,
    });
    if (!access.allowed) return { ok: false, reason: 'not_permitted' };
    return mapEnsured(
      await ensureDriveSessionForConversation(
        callerConversationId,
        owner,
        agent.driveId,
        workspaceLabelOf(agent, { isOwnImago: false, inOwnHome: await isOwnHomeDrive(ownerId, agent.driveId) }),
        await autoSessionEnvForAgent(ownerId, agent),
      ),
    );
  }

  // 'client' (API-managed) rows have no in-app viewer — same policy the
  // claim route applies.
  return { ok: false, reason: 'no_session' };
}

/**
 * The env a page agent's auto-created session runs in: its own default env
 * (`agentDefaultEnvId`), else Home only for an agent in the owner's Home drive,
 * else ephemeral. Owned Imago uses account placement before reaching this path. The Home-drive test is a plain read
 * (`isOwnHomeDrive`), so a team-drive spawn never takes the Home path — and
 * never provisions a Home drive for an owner who has none yet.
 */
async function autoSessionEnvForAgent(
  ownerId: string,
  agent: { id: string; driveId: string; defaultEnvId: string | null; sandboxEnabled: boolean },
): Promise<AutoSessionEnv> {
  const own = agentDefaultEnvId(agent);
  if (own) return own;
  return (await isOwnHomeDrive(ownerId, agent.driveId)) ? 'home' : null;
}

function mapEnsured(
  ensured: Awaited<ReturnType<typeof ensureGlobalSandboxSession>>,
): CallerSessionResolution {
  if (ensured.ok) return { ok: true, session: ensured.session };
  return {
    ok: false,
    reason: ensured.reason === 'spawn_failed' ? 'no_session' : ensured.reason,
  };
}

type CreateWorkerSessionFailure = Extract<
  Awaited<ReturnType<SessionToolsDeps['createWorkerSession']>>,
  { ok: false }
>;

const OUTSIDE_RUN_DRIVES = {
  ok: false as const,
  reason: 'not_permitted' as const,
  detail: 'that workspace is outside the drives this run is limited to',
};

/**
 * Resolve WHERE a spawned worker lands — permission-gated, never binding-
 * state-gated (issue #2335). The three `workspace` shapes `createWorkerSession`
 * accepts, isolated into one place so its own body reads as a straight-line
 * pipeline: resolve placement, then create, then map errors.
 */
async function resolveWorkerPlacement(input: {
  workspace: string | undefined;
  callerConversationId: string;
  /** The caller, who owns the worker: every placement gate is asked of their credential. */
  actor: AccessActor;
  agentPageId: string | null;
  /** The calling credential's drive ceiling; `[]` = unscoped. */
  allowedDriveIds: string[];
  /** A label for a workspace this spawn MINTS (`workspace: 'new'`); ignored otherwise. */
  workspaceName?: string | undefined;
  /** `workspace: 'new'` only: an isolated fresh (ephemeral) machine instead of the agent's environment. */
  freshSandbox?: boolean;
}): Promise<
  | { ok: true; workspaceId: string; unwind: (() => Promise<void>) | null }
  | CreateWorkerSessionFailure
> {
  const { workspace, callerConversationId, actor, agentPageId, allowedDriveIds, workspaceName, freshSandbox = false } = input;
  const ownerId = actor.userId;

  if (workspace === undefined) {
    // The caller's own workspace — minted if it has none.
    const resolved = await resolveCallerSessionForWorker(callerConversationId, actor, allowedDriveIds);
    if (!resolved.ok) {
      if (resolved.reason === 'outside_drives') return OUTSIDE_RUN_DRIVES;
      if (resolved.reason === 'assistant_default_unavailable') {
        const { hint, ...reachable } = await whereElse(actor, callerConversationId);
        return {
          ok: false, reason: ASSISTANT_DEFAULT_UNAVAILABLE, detail: ASSISTANT_DEFAULT_UNAVAILABLE_MESSAGE + hint,
          recovery: { kind: 'conversation', conversationId: callerConversationId },
          ...reachable,
        };
      }
      if (resolved.reason === 'session_limit_reached') {
        return { ok: false, reason: 'session_limit_reached', detail: 'You are at your active-session limit — end an existing session first.' };
      }
      if (resolved.reason === 'not_permitted') {
        // For an assistant this is its bound workspace: gone from reach, as `bash` there would say.
        const { hint, ...reachable } = await whereElse(actor, callerConversationId);
        return { ok: false, reason: 'not_permitted', detail: `You are not permitted to start a session for this agent's drive.${hint}`, ...reachable };
      }
      return { ok: false, reason: 'no_session', detail: 'This conversation has no session for a worker to join.' };
    }
    return { ok: true, workspaceId: resolved.session.id, unwind: null };
  }

  if (workspace === 'new') {
    // A fresh workspace — its own grid and conversations, for fan-out that
    // must not share the caller's working context. It lives where its AGENT
    // lives: a page agent's drive, or nowhere (global) — the same derivation
    // the caller-thread minting path uses, gated by the same spawn-access
    // primitive.
    //
    // Its MACHINE, by default, is the agent's environment's — the agent's own
    // default env (Sandbox on), or the account default for the assistants — and
    // it shares that filesystem. A page agent with no environment still gets an
    // ephemeral one (an env must belong to its session's drive). `sandbox:
    // "new"` (`freshSandbox`) is the explicit isolated-machine choice. Same rule
    // as the caller-thread path (`spawnAutoSession`).
    let driveId: string | null = null;
    let env: AutoSessionEnv = 'home';
    let isAssistantTarget = agentPageId === null;
    // The workspace's default label, decided here where the agent row is
    // already in hand rather than fetched a second time below.
    let baseLabel = IMAGO_WORKSPACE_LABEL;
    if (agentPageId !== null) {
      const agent = await conversationRepository.getAiAgent(agentPageId);
      if (!agent) {
        return { ok: false, reason: 'conversation_unavailable', detail: 'That agent is not available.' };
      }
      driveId = agent.driveId;
      isAssistantTarget = Boolean(await findOwnImagoHomeDriveId(ownerId, agent.id));
      baseLabel = workspaceLabelOf(agent, { isOwnImago: isAssistantTarget, inOwnHome: await isOwnHomeDrive(ownerId, agent.driveId) });
      env = isAssistantTarget ? 'home' : await autoSessionEnvForAgent(ownerId, agent);
    }
    if (!isDriveWithinCredentialScope(allowedDriveIds, driveId)) return OUTSIDE_RUN_DRIVES;
    // The explicit isolated-machine choice (`sandbox: "new"`): ephemeral, its
    // own Sprite — what "New sandbox" is in the palette.
    if (freshSandbox) env = null;
    const assistant = await resolveUserAssistantIdentity(actor, callerConversationId);
    if (assistant && (!(await resolveAssistantWorkspaceAccess(actor, { driveId, envId: null })).ok ||
      (env !== 'home' && env !== null && !(await resolveAssistantWorkspaceAccess(actor, { driveId, envId: env }, { requireCompute: false })).ok))) {
      return { ok: false, reason: 'not_permitted', detail: 'You are not permitted to start a workspace there.' };
    }
    const access = await checkAccessForSubject(actor, { ownerId, driveId });
    if (!access.allowed) {
      return { ok: false, reason: 'not_permitted', detail: 'You are not permitted to start a workspace there.' };
    }
    // NAME IT. This path used to pass no name at all, so every workspace an
    // agent minted was born `null` and rendered in the sidebar as the literal
    // fallback "Session" — permanently, since nothing could rename it either.
    // The DEFAULT placement (no `workspace` argument) mints through
    // `ensureConversationSession` instead and is named there, the same way.
    //
    // The model's own label wins and is bounded HERE; a DERIVED one comes back
    // already bounded from the length-aware helper and must not be cut again
    // (cutting it is what collapses "<base> 2" back onto "<base>" at the cap).
    //
    // The uniqueness read is FAIL-SAFE, matching `ensureConversationSession`: a
    // cosmetic suffix must never be the reason a spawn fails. Degrading costs
    // at most a duplicate label (names carry no uniqueness constraint);
    // refusing would cost the workspace.
    let name = workspaceName?.trim();
    if (name) {
      name = name.slice(0, MAX_SESSION_NAME_LENGTH);
    } else {
      const existingNames = await listSessions({ ownerId })
        .then((sessions) => sessions.map((session) => session.name))
        .catch((error) => {
          loggers.ai.warn('createWorkerSession: could not read existing session names for the label', {
            error: error instanceof Error ? error.message : String(error),
          });
          return [] as string[];
        });
      name = nextUniqueSessionName(baseLabel, existingNames);
    }
    const spawned = await spawnAutoSession({
      actor, driveId, env, name,
      ...(assistant && env === 'home' && (isAssistantTarget ? { assistantPlacement: {} } : { requireHome: true })),
    });
    if (!spawned.ok) {
      if (spawned.reason === 'assistant_default_unavailable') {
        return {
          ok: false, reason: ASSISTANT_DEFAULT_UNAVAILABLE, detail: ASSISTANT_DEFAULT_UNAVAILABLE_MESSAGE,
          recovery: { kind: 'worker_workspace', agentPageId, driveId, name },
        };
      }
      return spawned.reason === 'session_limit_reached'
        ? { ok: false, reason: 'session_limit_reached', detail: 'You are at your active-session limit — end an existing session first.' }
        : { ok: false, reason: 'spawn_failed', detail: 'Could not start a new workspace — try again.' };
    }
    // A fresh workspace minted FOR this spawn is unwound if the worker never
    // lands in it — an empty session is the invariant violation the spawn
    // route unwinds the same way.
    const unwind = async () => {
      await endSession(spawned.session.id).catch((cleanupError) => {
        loggers.ai.warn('createWorkerSession: failed to unwind an empty minted workspace', {
          workspaceId: spawned.session.id,
          error: cleanupError instanceof Error ? cleanupError.message : String(cleanupError),
        });
      });
    };
    return { ok: true, workspaceId: spawned.session.id, unwind };
  }

  // An existing workspaceId, gated by the ONE session access decision
  // (`checkSessionAccess` — owner or drive member) AND by the calling
  // credential's ceiling. The access decision asks about the USER; a
  // drive-scoped token is not its user, and PLACEMENT IS A WRITE — spawning a
  // worker into a workspace outside the token's drives would put an agent, and
  // its sandbox reach, somewhere that token was never granted. Refused with the
  // same anti-enumeration answer, so scope leaks nothing membership did not.
  // ONE rule, shared with the tool layer — see `credential-scope.ts` on why this
  // must not be a second implementation. The workspace read is skipped entirely
  // for an unscoped caller, for whom the answer cannot depend on it.
  const withinScope =
    allowedDriveIds.length === 0 ||
    isDriveWithinCredentialScope(allowedDriveIds, (await describeWorkspace(workspace)).workspaceDriveId);
  const access = withinScope ? await checkSessionAccess(actor, workspace) : { allowed: false as const };
  if (!access.allowed || !(await authorizeAssistantWorkspace(actor, callerConversationId, workspace))) {
    // Missing, foreign, and not-a-member all read identically — an
    // id-guessing caller learns nothing.
    return { ok: false, reason: 'workspace_not_found', detail: `There is no workspace "${workspace}" you can use. Call list_sessions to see yours.` };
  }
  return { ok: true, workspaceId: workspace, unwind: null };
}

/**
 * After `createConversationInSession` throws with a freshly-minted,
 * unwindable workspace, determine whether the worker's claim actually
 * COMMITTED despite the throw before tearing anything down.
 *
 * The claim's guarded UPDATE may have committed before this call saw the
 * failure — the exact ambiguous-throw hazard `ensureGlobalSandboxSession`
 * already documents and guards against elsewhere in this file (a connection
 * dropping between a durable autocommit write and its acknowledgment).
 * Unwinding blind on that false negative would end a session the worker is
 * genuinely bound to: a bound-but-ended worker conversation is unreachable
 * forever afterward (nothing will ever claim or list a freshly-minted-then-
 * ended session again), which is worse than the failure this call would
 * otherwise just report.
 *
 * `workerConversationId` was freshly minted by the caller of this dep, so it
 * can only resolve to unbound or to exactly the workspace just minted —
 * never a sibling's, unlike the caller-conversation case this pattern is
 * mirrored from.
 */
async function recoverMintedWorkspaceAfterThrow(
  workerConversationId: string,
  workspaceId: string,
  unwind: () => Promise<void>,
): Promise<{ bound: false } | { bound: true; usedPageId: string | null }> {
  let boundAfterThrow: Awaited<ReturnType<typeof findSessionForConversation>> = null;
  let verificationFailed = false;
  try {
    boundAfterThrow = await findSessionForConversation(workerConversationId);
    if (!boundAfterThrow) {
      await new Promise((resolve) => setTimeout(resolve, 250));
      boundAfterThrow = await findSessionForConversation(workerConversationId);
    }
  } catch (lookupError) {
    verificationFailed = true;
    loggers.ai.warn('createWorkerSession: failed to re-resolve a new worker\'s binding after a claim exception', {
      workerConversationId,
      workspaceId,
      error: lookupError instanceof Error ? lookupError.message : String(lookupError),
    });
  }
  if (!verificationFailed && boundAfterThrow?.id === workspaceId) {
    // The worker is there whether or not its page can be named.
    const worker = await conversationRepository.getConversation(workerConversationId).catch((error: unknown) => {
      loggers.ai.warn('createWorkerSession: could not read the page of a recovered worker', {
        workerConversationId,
        workspaceId,
        error: error instanceof Error ? error.message : String(error),
      });
      return null;
    });
    return { bound: true, usedPageId: worker && conversationPageId(worker) };
  }
  if (!verificationFailed) {
    // Confirmed unbound — safe to unwind the empty workspace.
    await unwind();
  }
  // Verification itself failed: leave the workspace alone rather than gamble
  // — a stray, empty, endable-by-hand workspace is cheap and recoverable;
  // wrongly killing one a worker is bound to is not.
  return { bound: false };
}

/**
 * The workspace facts the worker-verb gates need, from one read.
 *
 *  - `ownerId`: a caller who OWNS the workspace sees and addresses every thread
 *    in it, including other members' private ones — they are the tenant of that
 *    working context.
 *  - `driveId`: where the workspace lives, so a drive-SCOPED credential can be
 *    held to its ceiling. Drive membership is a fact about the USER; a token
 *    confined to some of that user's drives must not reach a worker outside
 *    them just because its owner could (PR review, P1).
 *  - `envId`: the env it runs in, because a Free owner's Home env runs code and
 *    nothing else of theirs does.
 */
async function describeWorkspace(
  workspaceId: string,
): Promise<{ workspaceOwnerId: string | null; workspaceDriveId: string | null; workspaceEnvId: string | null }> {
  const store = await getAgentSessionStore();
  const row = await store.findById(workspaceId);
  return { workspaceOwnerId: row?.ownerId ?? null, workspaceDriveId: row?.driveId ?? null, workspaceEnvId: row?.envId ?? null };
}

async function filterAssistantWorkspaces<T extends { driveId: string | null; envId: string | null }>(
  actor: AccessActor,
  callerConversationId: string | undefined,
  workspaces: T[],
): Promise<T[]> {
  if (!callerConversationId || !workspaces.length || !(await resolveUserAssistantIdentity(actor, callerConversationId))) {
    return workspaces;
  }
  const allowed = await Promise.all(workspaces.map((workspace) => resolveAssistantWorkspaceAccess(actor, workspace, { requireCompute: false })));
  return workspaces.filter((_, index) => allowed[index].ok);
}

// ---------------------------------------------------------------------------
// Shells on a named environment (#3318)
// ---------------------------------------------------------------------------

/**
 * The environment an explicit id names, by THE resolver `bash` uses. A page
 * conversation, a foreign id and an unknown id all refuse in its words.
 */
async function resolveNamedEnvironment(ctx: SandboxActorContext, context: ToolExecutionContext, environmentId: string) {
  return productionResolveEnvironmentTarget({ ctx, actor: toolActor(context), environmentId });
}

/** `bash`'s order at the tool boundary: actor, target, then the gate on the TARGET's payer. */
const resolveShellEnvironment: SessionToolsDeps['resolveShellEnvironment'] = async (context, environmentId) => {
  const ctx = await resolveSandboxActorContext(context);
  if ('error' in ctx) return { ok: false, refusal: { success: false, error: ctx.error, ...(ctx.reason && { reason: ctx.reason }) } };
  const resolved = await resolveNamedEnvironment(ctx, context, environmentId);
  if (!resolved.ok) return { ok: false, refusal: { success: false, error: resolved.error, ...(resolved.reason && { reason: resolved.reason }) } };
  const { gateDriveId, ...payer } = resolved.payer;
  const decision = await productionSandboxGate(
    { ...ctx, homeEnvId: undefined, ...payer, environment: resolved.target, driveId: gateDriveId },
    toolActor(context),
  );
  if (!decision.ok) {
    return {
      ok: false,
      refusal: nameEnvironmentOnResult(resolved.target, {
        success: false as const, error: decision.error, ...(decision.retryAfter && { retryAfter: decision.retryAfter }),
      }),
    };
  }
  return { ok: true, target: resolved.target };
};

/** Why a machine did not start, for the model. One wording for the own sandbox and a named environment. */
function provisionFailureMessage(failure: Extract<Awaited<ReturnType<typeof provisionSessionSandbox>>, { ok: false }>, place: string): string {
  if (isMachineFundingRefusal(failure.detail)) return MACHINE_FUNDING_MESSAGES[failure.detail];
  if (failure.reason === 'denied') return 'You are not authorized to run a sandbox here.';
  const local = failure.reason === 'local_refused' ? localRefusalToToolDenial(failure.refusal) : null;
  return local ? DENIAL_MESSAGES[local] : `Could not provision ${place} (${failure.detail ?? failure.reason}).`;
}

/**
 * Is the workspace on a computer its owner paused? Provisioning lets that
 * through, because a pause is only asked at signing, so a shell would open and
 * never answer.
 */
async function isOnPausedComputer(row: { envId: string | null }): Promise<boolean> {
  return row.envId !== null && Boolean((await (await getDriveEnvStore()).findLocalByEnvId(row.envId))?.pausedAt);
}

function isOwnActiveWorkspace(row: { ownerId: string; endedAt: Date | null }, userId: string): boolean {
  return row.endedAt === null && row.ownerId === userId;
}

const ensureEnvironmentWorkspace: SessionToolsDeps['ensureEnvironmentWorkspace'] = async (context, target) => {
  const actor = toolActor(context);
  // A conversation already running in this environment keeps its shell in its
  // own workspace, where the person is looking. Otherwise: the SAME
  // find-or-spawn `bash` runs through, so both land in one workspace.
  const own = context.conversationId ? await findSessionForConversation(context.conversationId) : null;
  const isCallerWorkspace = own !== null && own.envId === target.id && isOwnActiveWorkspace(own, actor.userId);
  let row = own;
  if (!isCallerWorkspace) {
    const ensured = await ensureEnvironmentSession({ actor, envId: target.id, driveId: target.substrate === 'local' ? null : target.driveId });
    if (!ensured.ok) {
      const refusal = ensured.refusal;
      const local = refusal && !refusal.ok && refusal.reason === 'env_bind_refused' ? localRefusalToToolDenial(refusal.refusal) : null;
      const reason = local ?? (ensured.reason === 'session_limit_reached' ? 'session_limit_reached' : 'provision_failed');
      return { ok: false, error: DENIAL_MESSAGES[reason], reason };
    }
    row = ensured.session;
  }
  if (!row) return { ok: false, error: ENV_UNREACHABLE_MESSAGE };
  if (await isOnPausedComputer(row)) return { ok: false, error: PAUSED_COMPUTER_MESSAGE, reason: 'local_server_denied' };
  const provisioned = await provisionSessionSandbox(row, actor);
  if (!provisioned.ok) return { ok: false, error: provisionFailureMessage(provisioned, 'this environment') };
  return { ok: true, workspaceId: row.id, isCallerWorkspace };
};

/** The actor's own active workspace on an environment, resolved again on every call; null for anything else. */
const findShellEnvironment: SessionToolsDeps['findShellEnvironment'] = async (context, workspaceId) => {
  const row = await findSessionRecord(workspaceId);
  if (!row?.envId || !isOwnActiveWorkspace(row, context.userId)) return null;
  const ctx = await resolveSandboxActorContext(context);
  if ('error' in ctx) return null;
  const resolved = await resolveNamedEnvironment(ctx, context, row.envId);
  return resolved.ok && resolved.target.kind === 'environment' ? resolved.target : null;
};

const listEnvironmentShells: SessionToolsDeps['listEnvironmentShells'] = async (context, excludeWorkspaceId) => {
  if (!context.userId || !context.conversationId) return [];
  const bound = (await listSessions({ ownerId: context.userId })).filter((session) => session.envId && session.workspaceId !== excludeWorkspaceId);
  if (bound.length === 0) return [];
  const shells = await listShellsBulk(bound.map((session) => session.workspaceId));
  const occupied = bound.filter((session) => (shells.get(session.workspaceId) ?? []).length > 0);
  if (occupied.length === 0) return [];
  const ctx = await resolveSandboxActorContext(context);
  // A page conversation reaches no environment at all, so there is nothing to resolve per workspace.
  if ('error' in ctx || !conversationMayReachPersistentEnvironments(ctx.conversationKind ?? 'page')) return [];
  // Once per environment: several workspaces can sit on one.
  const targets = new Map<string, SandboxEnvironmentTarget | null>();
  for (const envId of new Set(occupied.flatMap((session) => (session.envId ? [session.envId] : [])))) {
    const resolved = await resolveNamedEnvironment(ctx, context, envId);
    targets.set(envId, resolved.ok && resolved.target.kind === 'environment' ? resolved.target : null);
  }
  return occupied.flatMap((session) => {
    const target = session.envId ? targets.get(session.envId) : null;
    if (!target) return [];
    return [{
      workspaceId: session.workspaceId,
      target,
      shells: (shells.get(session.workspaceId) ?? []).map(({ shellId, name, createdAt }) => ({ shellId, name, createdAt })),
    }];
  });
};

export function buildSessionToolsDeps(): SessionToolsDeps {
  return {
    findOwnWorkspace: async (conversationId, actor) => {
      const row = await findSessionForConversation(conversationId);
      const assistant = row && await resolveUserAssistantIdentity(actor, conversationId);
      if (row && assistant && !(await resolveAssistantWorkspaceAccess(actor, row, { requireCompute: false })).ok) return null;
      // `driveId` rides along so `list_sessions` can hold the BOUND workspace to
      // the calling credential's ceiling: a conversation's binding can point at
      // a workspace in a different drive than its agent page (spawn_session
      // takes an explicit `workspace` id), so the page-scope check upstream does
      // not cover it.
      // `name` rides along too, so `list_sessions` can report the caller's own
      // workspace label. Coalesced the same way `toAgentSessionDTO` does — a
      // legacy row minted before the agent path named its workspaces still has
      // a null here.
      return row ? { workspaceId: row.id, driveId: row.driveId ?? null, name: row.name ?? '', ...(assistant && { assistantConversationId: conversationId }) } : null;
    },

    // THE session-access decision, wired for the tool surface exactly as the
    // verbs route wires it (security review HIGH 2). Resolving a conversation's
    // binding says the workspace is addressable, never that it is still usable
    // — drive membership can be revoked out from under a permanent binding.
    authorizeAssistantWorkspace,
    checkWorkspaceAccess: (actor, workspaceId) => checkSessionAccess(actor, workspaceId),
    gateLocalShell: async (actor, workspaceId, conversationId) => {
      const workspace = await findSessionRecord(workspaceId);
      if (!workspace?.envId) return { allowed: true };
      const access = await localEnvShellAccess({ envId: workspace.envId, requester: actor });
      if (!access.allowed) return { allowed: false, levelDenied: access.refusal === 'level_denied' };
      if (conversationId && (await assistantIsAskedFirst(actor.userId, conversationId, workspace.envId))) return { allowed: true, asksFirst: true };
      return { allowed: true };
    },
    // The END variant, through the SAME wrapper the verbs route uses — which is
    // where `canRunCode` is already gathered, so routing through it rather than
    // re-deciding here is what keeps the capability gate live without a second
    // wiring for it to drift from.
    checkWorkspaceEndAccess: (actor, workspaceId) => checkSessionEndAccess(actor, workspaceId),

    // Relabel a workspace. Owner-only, and the SAME rule the PATCH route
    // applies, resolved through the same `findSessionRecord` + `renameSession`
    // pair — one rule with two callers, never two implementations that can
    // drift (the discipline `agent-workspace-access.ts` documents).
    //
    // Every refusal collapses to one reason on purpose: a workspace that does
    // not exist, one owned by someone else, and one outside the calling
    // credential's drives must be indistinguishable to the model, or the
    // refusals become an enumeration oracle over workspace ids.
    renameWorkspace: async ({ actor, workspaceId, name, allowedDriveIds }) => {
      const row = await findSessionRecord(workspaceId);
      if (!row) return { ok: false, reason: 'not_found_or_denied' };
      // BOTH gates the route applies, in the same order and for the same
      // reasons — this is the one place the tool surface could have ended up
      // WIDER than the HTTP surface it mirrors (the defect
      // `session-tools-layout-authz.test.ts` was written about).
      //
      // The access decision is not redundant with the ownership check below:
      // it denies even the OWNER once they lose the workspace's drive
      // ("losing the drive loses its working contexts"), and without it a
      // revoked owner could still rename here while every route 404s them.
      const access = await checkSessionAccess(actor, workspaceId);
      if (!access.allowed) return { ok: false, reason: 'not_found_or_denied' };
      // Reached is not the same as yours to relabel — a drive member may use a
      // colleague's workspace and still not get to retitle it in their sidebar.
      // THE SAME decision the PATCH route applies, imported rather than
      // re-implemented, so "one rule with two callers" is literally true.
      if (!decideAgentSessionRenameAccess({ requesterId: actor.userId, session: row }).allowed) {
        return { ok: false, reason: 'not_found_or_denied' };
      }
      // A rename is a WRITE, so the credential ceiling applies exactly as it
      // does to spawn placement: a drive-scoped token must not write to a
      // workspace in a drive it was never granted, however freely its owner
      // may reach it.
      if (!isDriveWithinCredentialScope(allowedDriveIds, row.driveId ?? null)) {
        return { ok: false, reason: 'not_found_or_denied' };
      }
      const dto = await renameSession({ workspaceId, name });
      return dto ? { ok: true, name: dto.name } : { ok: false, reason: 'not_found_or_denied' };
    },
    listWorkspaceWorkers,
    listOwnWorkspaces,
    listSharedWorkspaces,

    findWorker: async (conversationId, actor) => {
      // The wire's "sessionId" is the WORKER's conversation id (what spawn
      // returned) — resolve the conversation, not a workspace row.
      const conversation = await conversationRepository.getConversation(conversationId);
      if (!conversation) return null;
      // A history-deleted worker is not addressable. Load-bearing now that
      // `openOwnSession` authorizes by the RESOURCE alone (ownership +
      // bound + not closed) rather than by workspace membership — the old
      // workspace comparison incidentally masked deleted rows.
      if (!conversation.isActive) return null;
      // MEMBERSHIP, from the tree: which workspace holds this thread, and
      // whether it is on screen there. Two facts off ONE row, where they used
      // to be two columns nothing kept in correspondence.
      const membership = await findChatMembership(db, conversationId);
      return {
        conversationId,
        ownerId: conversation.userId,
        agentPageId: conversationPageId(conversation),
        name: conversation.title ?? '',
        // The WORKSPACE whose tree holds this thread — the membership read,
        // through the node's global chat-target index rather than a column.
        // `openOwnSession` requires it non-null (a plain thread is not a
        // worker) but no longer compares it to the caller's own workspace —
        // worker verbs are resource-addressed (issue #2335 product decision).
        workspaceId: membership?.workspaceId ?? null,
        // The human CLOSED this conversation out of its workspace, so its node
        // is gone. `openOwnSession` refuses on this, so a worker verb can never
        // dispatch new work into, read, or kill a worker the user has already
        // closed.
        //
        // It used to be "the node is parked" — a row that survived the close
        // with a null parent. Closing destroys the node, so the absence of a
        // membership row IS the closed state, which is also why `workspaceId`
        // above goes null in the same breath. A worker verb addressed at a
        // closed thread therefore fails the `workspaceId` gate first; this stays
        // so the answer keeps its own name rather than becoming "never had one".
        isClosed: membership === null,
        // The two facts `isConversationVisibleToViewer` needs to decide whether
        // a NON-owner may address this worker. Carried on the row rather than
        // re-read at the gate so the verbs and the listing weigh the same
        // values, not merely the same rule.
        isShared: conversation.isShared,
        // Asked only where it can decide something: a shared page chat of someone else.
        viewerCanViewPage:
          conversation.isShared && conversation.userId !== actor.userId && conversation.type === 'page' && conversation.contextId !== null
            ? (await getUserAccessLevel(actor, conversation.contextId)) !== null
            : false,
        ...(membership
          ? await describeWorkspace(membership.workspaceId)
          : { workspaceOwnerId: null, workspaceDriveId: null }),
      };
    },

    // The ONE shared open-conversation count (`conversation-cap.ts`) — the
    // same predicate the HTTP creation path's cap enforces, so a closed
    // listing frees its cap slot here too by construction, not by mirroring.
    countOpenConversations: (workspaceId) => countOpenConversations(workspaceId),

    canUseAgent: async (actor, agentPageId) => {
      const page = await db.query.pages.findFirst({
        where: and(eq(pages.id, agentPageId), eq(pages.type, 'AI_CHAT'), eq(pages.isTrashed, false)),
        columns: { id: true },
      });
      if (!page) return false;
      return canUserViewPage(actor, agentPageId);
    },

    describeAgentToolSurface: async (agentPageId) => {
      const page = await db.query.pages.findFirst({
        where: and(eq(pages.id, agentPageId), eq(pages.type, 'AI_CHAT'), eq(pages.isTrashed, false)),
        columns: { enabledTools: true, sandboxEnabled: true, toolExposureMode: true },
      });
      if (!page) return null;
      // Imported at CALL time: `core/ai-tools` builds this very tool family
      // (`buildSessionTools`), so a static import here would close a module
      // cycle through the registry.
      const [{ pageSpaceTools }, surfaceModule] = await Promise.all([
        import('../core/ai-tools'),
        import('../core/agent-tool-surface'),
      ]);
      const surface = surfaceModule.describeAgentToolSurface({
        enabledTools: (page.enabledTools as string[] | null) ?? null,
        sandboxEnabled: Boolean(page.sandboxEnabled),
        toolExposureMode: page.toolExposureMode === 'search' ? 'search' : 'upfront',
        registeredToolNames: Object.keys(filterToolsForPresentation(pageSpaceTools, null)),
      });
      return { ...surface, notes: surfaceModule.formatAgentToolSurfaceNotes(surface) };
    },

    describeWorkerComputeShortfall: async ({ workspaceId, actor, granted }) => {
      // Lazily, for the same cycle reason `describeAgentToolSurface` explains.
      const { SANDBOX_COMPUTE_TOOL_NAMES, BROWSER_TOOL_NAME_SET } = await import('../core/tool-filtering');
      // `null` granted = unrestricted (no allowlist, or a global worker): the
      // whole registry, so compute is certainly in play.
      const computeNames =
        granted === null
          ? [...SANDBOX_COMPUTE_TOOL_NAMES]
          : granted.filter((name) => SANDBOX_COMPUTE_TOOL_NAMES.has(name));
      if (computeNames.length === 0) return null;

      // The SAME question the worker's own turn will ask
      // (`resolveSandboxToolEligibilityForConversation` → `canRunCodeForSession`),
      // asked of the workspace it actually landed in and answered with the same
      // inputs, so this predicts rather than guesses.
      const { workspaceOwnerId, workspaceDriveId, workspaceEnvId } = await describeWorkspace(workspaceId);
      const payer = { actor, driveId: workspaceDriveId, ownerId: workspaceOwnerId ?? actor.userId };
      if (await canRunCodeForSession({ ...payer, envId: workspaceEnvId })) {
        // A Free payer's Home runs code but not the browser (`filterToolsForSandboxTier`'s
        // `'home'`), so an allowlist that names browser tools is still cut short there.
        const browserNames = granted?.filter((name) => BROWSER_TOOL_NAME_SET.has(name)) ?? [];
        if (browserNames.length === 0 || (await canRunCodeForSession(payer))) return null;
        return (
          `This worker can run code in this workspace but will NOT be granted its browser tools (${browserNames.join(', ')}): ` +
          "the workspace owner's plan covers only their Home environment."
        );
      }

      // The OUTCOME, not a diagnosis. `canRunCode` folds together the deployment
      // kill switch, the payer's tier and the requester's own role in that
      // drive; naming one of them here would be a guess dressed as a reason —
      // which is the failure mode this whole PR is about.
      return (
        'This worker landed in a workspace that will NOT grant it the compute tools ' +
        `(${computeNames.slice(0, 6).join(', ')}${computeNames.length > 6 ? ', …' : ''}) ` +
        'however its agent is configured — code execution there is refused for this actor, by the ' +
        'deployment switch, the workspace owner\'s plan, or your role in that drive. Session and ' +
        'page tools are unaffected. Spawning into a workspace where you can already run code is ' +
        'what changes it.'
      );
    },

    createWorkerSession: async ({ conversationId, callerConversationId, actor, agentPageId, name, workspace, allowedDriveIds, workspaceName, freshSandbox }) => {
      const ownerId = actor.userId;
      // `workspaceName` must be forwarded, not just accepted: this destructure
      // is an explicit field list, so a new input silently vanishes here
      // otherwise — which is exactly what happened on the first cut, leaving
      // `spawn_session`'s workspaceName inert while every type still checked.
      const placement = await resolveWorkerPlacement({ workspace, callerConversationId, actor, agentPageId, allowedDriveIds, workspaceName, freshSandbox });
      if (!placement.ok) return placement;
      const { workspaceId, unwind } = placement;

      const landed = (usedPageId: string | null) =>
        ({ ok: true as const, workspaceId, ...(agentPageId === null && usedPageId !== null && { assistantPageId: usedPageId }) });
      try {
        const { agentPageId: usedPageId } = await createConversationInSession({
          conversationId,
          actor,
          agentPageId,
          workspaceId,
          // The spawning conversation shares this grid when the worker lands in
          // the caller's own workspace — never evicted by its own spawn.
          excludeTargetId: callerConversationId,
          // The worker's label, written AT BIRTH onto the conversation row —
          // it is what the sidebar and list_sessions display (codex review,
          // P2: the old path reported the name in the tool response and then
          // discarded it).
          title: name,
          countAs: { at: 'agent-tool', caller: AGENT_CALLER },
        });
        return landed(usedPageId);
      } catch (error) {
        if (unwind) {
          const recovered = await recoverMintedWorkspaceAfterThrow(conversationId, workspaceId, unwind);
          if (recovered.bound) return landed(recovered.usedPageId);
        }
        // A FIXED message per known cause, never the raw driver/error string
        // (issue #2262 finding 3): a database error's text is an internal
        // implementation detail, not something a model should read or repeat.
        // The real error is logged server-side for whoever debugs the denial.
        if (error instanceof SessionFullError) {
          return { ok: false, reason: 'session_full', detail: 'This session already has its maximum number of conversations.' };
        }
        if (error instanceof AgentNotInSessionDriveError) {
          return { ok: false, reason: 'conversation_unavailable', detail: 'That agent belongs to a different drive than this session.' };
        }
        // ConversationUnavailableError is logged too — it is deliberately
        // generic toward the CALLER, which is exactly why the server log must
        // say which gate refused (issue #2335: excluding it here meant a
        // deterministic denial left no trace anywhere). The logger serializes
        // only name/message/stack, so the wrapped cause is surfaced in the
        // metadata explicitly.
        const cause = error instanceof Error && error.cause instanceof Error ? error.cause : undefined;
        loggers.ai.error('createWorkerSession: could not create the worker conversation', error instanceof Error ? error : undefined, {
          conversationId,
          callerConversationId,
          ownerId,
          ...(cause ? { cause: `${cause.name}: ${cause.message}` } : {}),
        });
        return { ok: false, reason: 'conversation_unavailable', detail: 'That conversation id is not available.' };
      }
    },

    // The layout family's two seams (issue #2208). The read is the SAME atomic
    // snapshot the `/nodes` GET serves, so a model and a browser never see
    // different names — or different trees — for the same workspace; the write
    // is the same single writer behind that route.
    readPaneGrid: async (workspaceId, viewer, source) => {
      if (!(await authorizeGridSource(source, viewer))) return null;
      const snapshot = await readWorkspaceNodes(workspaceId, viewer);
      if (!hasGridSource(snapshot.nodes, source)) return null;
      // Titles ride BESIDE the tree because they are authority and the tree is
      // not; the model is one viewer, so they are folded back in here for it.
      const titles = new Map(snapshot.targets.map((target) => [`${target.kind}:${target.id}`, target.title]));
      return {
        nodes: snapshot.nodes.map((node) => {
          const target = node.nodeType === 'pane' ? node.target : null;
          return {
            nodeId: node.id,
            nodeType: node.nodeType,
            parentId: node.parentId,
            position: node.position,
            axis: node.nodeType === 'pane' ? null : node.axis,
            kind: target?.kind ?? null,
            targetId: target?.id ?? null,
            // A target the viewer may not name resolves to nothing, and the
            // node still renders — refusing to resolve is deliberately
            // indistinguishable from "gone".
            name: target === null ? '' : titles.get(`${target.kind}:${target.id}`) ?? '',
            fraction: node.nodeType === 'root' ? null : node.fraction ?? null,
          };
        }),
      };
    },

    // The model names a COMMAND; the server compiles it against the tree it
    // holds under the lock. A command whose target id no longer exists is
    // refused by the algebra, never clamped into something else.
    applyLayoutCommand: async ({ workspaceId, actor, command, source }) => {
      if (!(await authorizeGridSource(source, actor))) return { ok: false, reason: 'source_unavailable' };
      const run = layoutCommand(command);
      return applyLayoutCommandForWorkspace({
        workspaceId,
        actor,
        run: (nodes) => hasGridSource(nodes, source)
          ? run(nodes)
          : { ok: false, code: 'unknown_node', detail: 'The source pane no longer holds the conversation' },
      });
    },

    dispatch: dispatchThroughChatPipeline,

    readTranscript: readSessionTranscript,

    conversationRanOnManagedKey,

    killWorker: async ({ conversationId, streamOwnerId, actingUserId }) => {
      // Abort as the STREAM'S OWNER, not the caller.
      //
      // `abortConversationStreams` filters `ai_stream_sessions` by user id and
      // re-checks ownership per abort — deliberately stricter than the takeover's,
      // so an explicit user Stop can never reach someone else's generation. That
      // is right for a Stop button and wrong here: once the END decision has
      // authorized a drive admin to stop another member's worker, aborting as the
      // ADMIN would match zero rows and report success while the worker kept
      // running. Authorization happened before this call; this names the rows.
      //
      // A CROSS-MEMBER stop is the one outcome nobody is told about: the worker's
      // owner sees only an aborted stream, and the abort itself is recorded under
      // THEIR id (above), so the row cannot say who did it. Record the acting
      // user here — it is the only place both identities are in hand (PR review).
      //
      // Through `audit()` rather than the ordinary logger, because this is a
      // cross-user ADMINISTRATIVE action: the audit pipeline dual-writes to the
      // tamper-evident `security_audit_log`, which is what makes the event
      // survive log rotation and show up in audit queries and exports. A plain
      // `loggers.ai.warn` reaches neither, and on the default console
      // destination may not be retained at all (PR review, #2423).
      //
      // AFTER the abort, and carrying its OUTCOME. Recording first would write
      // "terminated" into a tamper-evident log whose whole value is that it does
      // not say things that did not happen — and the abort's failure is
      // swallowed here (the return below is `ok: true` either way, deliberately:
      // the conversation and transcript survive regardless). A failed
      // cross-member stop is not a non-event, though — an admin reaching into
      // another member's worker is worth a row whichever way it lands — so the
      // two outcomes get two event types rather than one type and one silence
      // (PR review, #2423).
      const aborted = await abortConversationStreams({ conversationId, userId: streamOwnerId })
        .then(() => true)
        .catch(() => false);
      if (actingUserId !== streamOwnerId) {
        audit({
          eventType: aborted ? 'admin.session.terminate.success' : 'admin.session.terminate.failure',
          // The ACTOR is the subject of an audit row, always — the owner rides
          // in details, so "what did this admin do" is one indexed query.
          userId: actingUserId,
          resourceType: 'agent_worker',
          resourceId: conversationId,
          details: { workerOwnerId: streamOwnerId },
          // Authorized (`checkWorkspaceEndAccess` cleared it upstream) but
          // cross-user, so it warns rather than informs: worth a look, not an
          // alarm. `audit()` picks the level off this threshold.
          riskScore: 0.5,
        });
      }
      // Deliberately NO sandbox teardown: a worker works in its SPAWNER's
      // workspace, so tearing "its" sandbox down would destroy a working context
      // that is not this worker's to release.
      return { ok: true, spriteTornDown: false };
    },

    ensureOwnSessionSandbox: async ({ conversationId, actor, agentPageId }) => {
      void agentPageId;
      const row = await findSessionForConversation(conversationId);
      if (!row) {
        return { ok: false, error: "This conversation has no session — open it inside a session to use shells." };
      }
      if (await resolveUserAssistantIdentity(actor, conversationId) && !(await resolveAssistantWorkspaceAccess(actor, row)).ok) {
        const { hint, ...reachable } = await whereElse(actor, conversationId);
        return { ok: false, error: `This assistant can no longer use the bound environment. Check its drive access and machine visibility.${hint}`, ...reachable };
      }
      if (await isOnPausedComputer(row)) {
        const { hint, ...reachable } = await whereElse(actor, conversationId);
        return { ok: false, error: PAUSED_COMPUTER_MESSAGE + hint, ...reachable };
      }
      const provisioned = await provisionSessionSandbox(row, actor);
      if (!provisioned.ok) {
        const { hint, ...reachable } = provisioned.reason === 'local_refused' ? await whereElse(actor, conversationId) : { hint: '' };
        return { ok: false, error: provisionFailureMessage(provisioned, "this session's sandbox") + hint, ...reachable };
      }
      return { ok: true };
    },

    resolveShellEnvironment,
    ensureEnvironmentWorkspace,
    findShellEnvironment,
    listEnvironmentShells,

    spawnShell: async ({ conversationId, actor, name, workspaceId }) => {
      if (workspaceId !== undefined) {
        const spawned = await spawnShell({ workspaceId, owner: actor, name });
        return spawned.ok ? { ok: true, shell: spawned.shell, panes: spawned.panes } : { ok: false, reason: spawned.reason };
      }
      // The pure layer hands the CALLER's conversation id; shells hang off the
      // WORKSPACE, so resolve the working context first.
      const session = await findSessionForConversation(conversationId);
      if (!session || (await resolveUserAssistantIdentity(actor, conversationId) &&
        !(await resolveAssistantWorkspaceAccess(actor, session)).ok)) {
        return { ok: false, reason: 'no_session' };
      }
      const spawned = await spawnShell({ workspaceId: session.id, owner: actor, name });
      if (!spawned.ok) return { ok: false, reason: spawned.reason };
      return { ok: true, shell: spawned.shell, panes: spawned.panes };
    },

    findShell: async (shellId) => {
      const store = await getSessionShellStore();
      const row = await store.findById(shellId);
      if (!row) return null;
      return {
        shellId: row.id,
        workspaceId: row.workspaceId,
        name: row.name,
        openedBy: row.openedBy,
        ...(row.coldTail !== null || row.coldTailHasOutput
          ? {
              cold: {
                tail: row.coldTail ?? '',
                at: row.coldTailAt ?? new Date(0),
                hasOutput: row.coldTailHasOutput,
              },
            }
          : {}),
      };
    },

    killShell: async ({ shellId, actor }) => {
      const killed = await killShellById({ shellId, actor });
      if (!killed.ok) return { ok: false, reason: killed.reason };
      return { ok: true, killed: killed.killed, panes: killed.panes };
    },

    shellIo: createShellIo(realtimeShellIoTransport),

    newId: createId,
  };
}

/** Production session + shell tools, fully wired. Registered behind the CODE_EXECUTION kill-switch. */
export function buildSessionTools() {
  return createSessionTools(buildSessionToolsDeps());
}
