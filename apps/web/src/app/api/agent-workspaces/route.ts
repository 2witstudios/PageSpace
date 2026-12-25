import { ASSISTANT_DEFAULT_UNAVAILABLE, ASSISTANT_DEFAULT_UNAVAILABLE_MESSAGE } from '@pagespace/lib/drive-envs/env-contract';
/**
 * Agent Workspaces API — ONE flat route family (`/api/agent-workspaces/**`),
 * deliberately NOT nested under page-agents/conversations: a workspace is a
 * DRIVE-level working context hosting many conversations (contract.ts
 * invariant 1), so no single agent or conversation exists to nest it under.
 * Auth derives from the workspace row's drive.
 *
 * The `route: 'agent-sessions'` value in the audit details below is
 * DELIBERATELY not renamed: audit rows are an append-only record and existing
 * queries/alerts match on that literal. Renaming it would split one route's
 * history into two names — which is a different failure from the one this
 * epic's rename fixes.
 *
 * GET ?driveId=<id> | (none = mine)
 *   → { sessions: [{ …AgentSessionDTO, shells: ShellDTO[], conversations, rev, nodes, targets }] }
 *
 * A DRIVE-SCOPED credential (a scoped MCP key / OAuth token) gets a narrower
 * answer: only sessions in drives its OWN principal permissions can view, and
 * the session DTOs alone — `shells`/`conversations`/`nodes`/`targets` empty at
 * `rev: 0`. The child reads resolve as the owning user, and a key restricted by
 * an explicit role must not receive its owner's conversation titles or tree
 * targets (PR #2653 review P1). The CLI/SDK need only the DTO fields.
 * POST { driveId, agentPageId, name?, firstThing? }
 *   → 201 { session, conversationId } | { session, shellId, shellName } — spawn (see below)
 *
 * Every listing is scoped to the REQUESTER's own sessions (`ownerId` rides
 * every filter): `driveId` narrows *where*, never *whose*. Open to every
 * authenticated user — sessions/chat/panes are free; only the sandbox
 * itself (real cloud compute) is tier-gated, inside `canRunCode` /
 * `CODE_EXECUTION` further down the call chain, not at this listing level.
 */

import { findOwnImagoHomeDriveId } from '@/lib/ai/core/imago-agent-context';
import { NextResponse } from 'next/server';
import {
  authenticateRequestWithOptions,
  isAuthError,
  canPrincipalViewPage,
  getPrincipalDriveAccessLevel,
  isDriveScopedPrincipal,
} from '@/lib/auth';
import { conversationRepository, type AiAgent } from '@/lib/repositories/conversation-repository';
import { auditRequest } from '@pagespace/lib/audit/audit-log';
import { loggers } from '@pagespace/lib/logging/logger-config';
import { createId } from '@paralleldrive/cuid2';
import {
  checkAccessForSubject,
  claimConversationInSession,
  countActiveSessionsForOwner,
  createConversationInSession,
  endSession,
  findSessionRecord,
  listSessions,
  listSessionConversationsBulk,
  MAX_ACTIVE_SESSIONS_PER_OWNER,
  agentDefaultEnvId,
  isOwnHomeDrive,
  provisionSessionSandbox,
  spawnAutoSession,
  spawnSession,
  toSessionDTOWithEnv,
  type AgentSessionListFilter,
} from '@/lib/agent-workspaces/agent-workspaces-runtime';
import { listShellsBulk, spawnShell } from '@/lib/agent-workspaces/workspace-shells-runtime';
import { findWorkspaceOfConversation, checkSessionAccess } from '@/lib/agent-workspaces/agent-workspaces-runtime';
import { AGENT_WORKSPACE_LABEL, workspaceLabelOf } from '@/lib/agent-workspaces/workspace-label';
import { readWorkspaceNodesBulk } from '@/lib/agent-workspaces/workspace-node-runtime';
import { sessionQuotaExceeded } from '@/lib/agent-workspaces/quota-response';
import { isWorkspaceInCredentialScope } from '@/lib/agent-workspaces/credential-scope';
import {
  MAX_SESSION_NAME_LENGTH,
  nextUniqueSessionName,
} from '@pagespace/lib/agent-workspaces/session-contract';
import type { LocalEnvRefusal } from '@pagespace/lib/services/drive-envs/local-env-gate';
import { MACHINE_FUNDING_MESSAGES, isMachineFundingRefusal } from '@pagespace/lib/billing/machine-funding';
import { sandboxTierIneligibleMessage } from '@pagespace/lib/billing/sandbox-eligibility';
import { ORG_LAPSED_MESSAGE } from '@pagespace/lib/organizations/status-core';
import { actorFromAuth } from '@/lib/auth/request-actor';
import { callerOf } from '@/lib/monitoring/conversation-use';

/** C1: how a LOCAL env's typed bind refusal maps to a status. Policy ⇒ 403, machine state ⇒ 409. */
const LOCAL_BIND_REFUSAL_STATUS = {
  flag_disabled: 403,
  code_exec_denied: 403,
  bind_policy: 403,
  not_local: 409,
  revoked: 409,
  not_connected: 409,
  substrate_unsupported: 409,
  // The machine's state as PageSpace configured it (GA wave 1): allowed
  // to bind, but its server policy permits no operation. 409, not 403 — the
  // actor is not refused, the environment is not ready.
  no_server_ops: 409,
} as const satisfies Record<LocalEnvRefusal, number>;

/**
 * The one bind refusal worth spelling out. It states the FACT and names the
 * API field; it does not point at a settings page, because none exists yet —
 * wave 3 of the GA container builds it and restores the pointer then (Codex
 * P1 on #2582: a message must not direct a person to a page that is not there).
 */
const NO_SERVER_OPS_MESSAGE =
  'This computer\'s owner has not given it an access level yet, so a session on it could do nothing. '
  + 'Only the owner can change that, under Drive settings → Environments (/d/{driveId}/settings/environments): choose Files only, Ask me or Full access for the machine.';

/**
 * The `canPrincipalViewPage` gate every agent-permission check in this route
 * shares — same denial shape, same audit payload, whether the agent came
 * from the ordinary mint path's `agentPageId` or a claim's own conversation
 * row. Factored out because this exact check→audit→403 sequence appeared
 * verbatim at two call sites in this file (review finding — reuse pass).
 * Returns the ready 403 response on denial, or `null` when the caller may
 * proceed.
 */
async function denyIfCannotViewAgent(
  request: Request,
  auth: Parameters<typeof canPrincipalViewPage>[0],
  agentPageId: string,
): Promise<NextResponse | null> {
  const canView = await canPrincipalViewPage(auth, agentPageId);
  if (canView) return null;
  auditRequest(request, {
    eventType: 'authz.access.denied',
    userId: auth.userId,
    resourceType: 'page_agent_conversation',
    resourceId: agentPageId,
    details: { reason: 'no_view_permission', method: 'POST', route: 'agent-sessions' },
    riskScore: 0.5,
  });
  return NextResponse.json({ error: 'Insufficient permissions to use this agent' }, { status: 403 });
}

// The listing is token-readable so the CLI/SDK can find a workspace to exec in;
// a token only ever sees the workspaces inside its own drive scope (below).
const AUTH_OPTIONS_READ = { allow: ['session', 'mcp'] as const, requireCSRF: false };
const AUTH_OPTIONS_WRITE = { allow: ['session'] as const, requireCSRF: true };

export async function GET(request: Request) {
  const auth = await authenticateRequestWithOptions(request, AUTH_OPTIONS_READ);
  if (isAuthError(auth)) return auth.error;
  const actor = actorFromAuth(auth);

  const url = new URL(request.url);
  const driveId = url.searchParams.get('driveId');

  // No agent filter exists any more: a session hosts conversations with MANY
  // agents, so "an agent's sessions" is not a real relation to query.
  const filter: AgentSessionListFilter =
    driveId !== null && driveId.length > 0
      ? { driveId, ownerId: auth.userId }
      : { ownerId: auth.userId };

  try {
    const inScope = (await listSessions(filter)).filter((session) =>
      isWorkspaceInCredentialScope(auth, session.driveId),
    );

    if (isDriveScopedPrincipal(auth)) {
      // Every in-scope session has a drive (a driveless one is out of every
      // drive scope). One principal read per DISTINCT drive, not per session.
      const driveIds = [...new Set(inScope.flatMap((session) => (session.driveId ? [session.driveId] : [])))];
      const viewable = new Set<string>();
      await Promise.all(
        driveIds.map(async (id) => {
          if ((await getPrincipalDriveAccessLevel(auth, id))?.canView) viewable.add(id);
        }),
      );
      const sessions = inScope
        .filter((session) => session.driveId !== null && viewable.has(session.driveId))
        .map((session) => ({ ...session, shells: [], conversations: [], rev: 0, nodes: [], targets: [] }));
      return NextResponse.json({ sessions });
    }

    const sessions = inScope;
    // Children in THREE bulk queries, however many sessions listed — this is
    // polled by every open sidebar, and the per-session shape was 1+2N
    // queries per poll (review M4).
    const workspaceIds = sessions.map((session) => session.workspaceId);
    const [shellsBySession, conversationsBySession, nodesBySession] = await Promise.all([
      listShellsBulk(workspaceIds),
      listSessionConversationsBulk(workspaceIds, actor),
      // THE NODE TREE, one per listed session — the sidebar's own source now
      // that it renders the live tree out of the store instead of a polled
      // grid snapshot. One statement for one workspace and for fifty, and the
      // titles are resolved once per viewer beside the nodes, never inside
      // them.
      readWorkspaceNodesBulk(workspaceIds, actor),
    ]);
    const withChildren = sessions.map((session) => {
      // Every workspace ASKED FOR has an entry; this fallback covers only a
      // session that vanished between `listSessions` and the node read. An
      // empty tree at rev 0 is the honest answer for it, and the same one a
      // never-written workspace gets — the client seats both identically.
      const tree = nodesBySession.get(session.workspaceId) ?? { rev: 0, nodes: [], targets: [] };
      return {
        ...session,
        shells: shellsBySession.get(session.workspaceId) ?? [],
        // THE list of threads in this workspace, and there is nothing left to
        // annotate it with (issue #2373). Membership IS the node row, so each
        // entry carries its `nodeId` — read off the same row that decided the
        // thread is here at all.
        //
        // `annotateConversationsWithPanes` existed to reconcile this listing
        // with a separate grid, and it is deleted rather than ported: a listing
        // and a grid that come from one table cannot disagree, so there is no
        // correspondence left to maintain. Every entry here is on screen, which
        // is why the `attached` boolean that used to ride beside `nodeId` is
        // gone too: a thread in this list is in the tree, and the tree is what
        // the grid draws.
        conversations: conversationsBySession.get(session.workspaceId) ?? [],
        // THE TREE. `{rev, nodes, targets}` — the same shape `GET
        // /[workspaceId]/nodes` answers, so the sidebar's seat and a pane
        // surface's own read are one function on the client, not two.
        rev: tree.rev,
        nodes: tree.nodes,
        targets: tree.targets,
      };
    });
    return NextResponse.json({ sessions: withChildren });
  } catch (error) {
    loggers.api.error(
      'Agent sessions list failed',
      error instanceof Error ? error : undefined,
      { driveId },
    );
    return NextResponse.json({ error: 'Failed to list agent sessions' }, { status: 500 });
  }
}

/**
 * POST → 201 { session, conversationId } | { session, shellId } — SPAWN a session.
 *
 * One act, per the lifecycle invariant: a session is born with its first
 * thing, so this creates the workspace row AND that first thing already bound
 * to it. Three shapes:
 *
 * - `{ driveId, agentPageId }` — a DRIVE session, first conversation with that
 *   drive agent.
 * - `{ driveId }` (`agentPageId` null/omitted) — a DRIVE session whose first
 *   conversation is the assistant instead of a specific agent. The
 *   conversation and access layers don't care whether a null-agent
 *   conversation's session has a drive (`createConversationInSession`'s
 *   `agentPageId: null` branch and `decideAgentSessionAccess` both key only
 *   on `driveId`) — a drive session can already host such a conversation via
 *   the split-pane picker, this just allows it as the FIRST thing too.
 * - `{}` (both null/omitted) — a GLOBAL-ASSISTANT session: no drive, first
 *   conversation is a `type: 'global'` assistant thread. Owner-only by the
 *   access decision (there is no drive whose membership could admit anyone
 *   else).
 *
 * `firstThing: 'shell'` swaps the first-conversation act for a first-shell
 * one: the session's first thing is a shell instead, reusing the exact
 * sandbox-provisioning + shell-spawn logic the shells route uses
 * (`provisionSessionSandbox` + `spawnShell`) rather than reimplementing it.
 *
 * `firstThing: 'claim', conversationId` swaps it again for claiming an
 * EXISTING, never-session-bound conversation the caller owns as the
 * session's first thing, instead of minting a brand-new one —
 * `claimConversationInSession` (`claim-conversation-in-workspace.ts`), which
 * ADMITS the thread — one node in `agent_workspace_nodes`, which is what
 * membership is. It used to write `conversations.workspaceId`, a column
 * migration 0256 dropped. `driveId`/`agentPageId`
 * are derived from the claimed row itself (a `type: 'page'` row's own agent;
 * a `type: 'global'` row takes the caller's `driveId`, same three-shape
 * ambiguity as the ordinary mint path below) — a caller-supplied
 * `agentPageId` alongside `firstThing: 'claim'` is refused outright.
 *
 * Omitted/anything else behaves exactly as before — the conversation path.
 *
 * Only one shape is refused outright: an `agentPageId` without a `driveId` is
 * unresolvable (which drive's agent?) — UNLESS `firstThing: 'shell'` or
 * `'claim'`, neither of which take an `agentPageId` from the caller at all.
 *
 * A blank/omitted `name` is not left null: it is auto-derived from the spawn
 * target (the agent's title, "Shell", or "Global Assistant") and made unique
 * among the owner's own existing session names before the row is inserted.
 *
 * Spawn itself is instant and free: NO sandbox is provisioned for the
 * conversation path. `firstThing: 'shell'` is the exception — opening a shell
 * always needs a live sandbox, so this branch provisions eagerly instead of
 * waiting for the first tool call.
 *
 * Access: the same pure decision every session surface uses, applied to the
 * row-to-be — drive membership + code-execution for a drive session, owner +
 * code-execution for a global one.
 */

/**
 * Resolve the effective `envId` for a spawn/claim targeting a page agent —
 * shared by the direct-mint branch and the `firstThing: 'claim'` branch below,
 * which each independently look up the same kind of agent via
 * `conversationRepository.getAiAgent`.
 *
 * Falls back to the agent's own `defaultEnvId` when the caller truly said
 * nothing (the field is OMITTED, not sent as explicit `null` — see the
 * comment on `envIdWasProvided` above) — "didn't specify" means "use my
 * default," not "force ephemeral." An explicit `envId` in the request
 * (including explicit `null`, the palette's own ephemeral override) always
 * wins; this only fires when the caller sent nothing, so every caller that
 * resolves an agent through this route (palette, claim, any future MCP/API
 * tool) gets the agent's Settings-screen default without having to know it
 * exists.
 *
 * Also gated on the agent's OWN `sandboxEnabled`, live — not just at the
 * moment the default was assigned (review — chatgpt-codex-connector, PR
 * #2513): a stored `defaultEnvId` is deliberately inert data while Sandbox is
 * off (see the settings-route comment on the same field), and a spawn-time
 * fallback that ignored the current switch would silently place a session in
 * that persistent environment the instant the field exists, regardless of
 * whether the owner ever re-enabled Sandbox.
 */
function applyAgentDefaultEnv(
  envId: string | null,
  envIdWasProvided: boolean,
  agent: Pick<AiAgent, 'sandboxEnabled' | 'defaultEnvId'>,
): string | null {
  if (!envIdWasProvided && envId === null) return agentDefaultEnvId(agent);
  return envId;
}
/**
 * A LOCAL environment is somebody's computer, and the only way an agent can do
 * anything there is through its sandbox tools. An agent with its sandbox
 * switched off would get a session bound to a machine it has no means of
 * touching, so that bind is refused here. The palette never offers it either,
 * but the route is the guarantee. Cloud environments are unaffected: they are
 * where a session nobody chose a place for already goes.
 */
async function refuseLocalEnvForSandboxlessAgent(
  envId: string | null,
  agent: Pick<AiAgent, 'sandboxEnabled'>,
): Promise<NextResponse | null> {
  if (envId === null || agent.sandboxEnabled) return null;
  const { getDriveEnvStore } = await import('@/lib/drive-envs/drive-envs-runtime');
  const env = await (await getDriveEnvStore()).findById(envId);
  if (env?.substrate !== 'local') return null;
  return NextResponse.json(
    {
      error: "This agent has its sandbox switched off, so it can't run anything on a local environment. Turn on Sandbox in the agent's settings, or start the session somewhere else.",
      reason: 'agent_sandbox_disabled',
    },
    { status: 409 },
  );
}

export async function POST(request: Request) {
  const auth = await authenticateRequestWithOptions(request, AUTH_OPTIONS_WRITE);
  if (isAuthError(auth)) return auth.error;
  const actor = actorFromAuth(auth);

  let body: {
    driveId?: unknown;
    envId?: unknown;
    useHomeForSession?: unknown;
    agentPageId?: unknown;
    name?: unknown;
    firstThing?: unknown;
    conversationId?: unknown;
  } = {};
  try {
    body = await request.json();
  } catch {
    // Body is required — a spawn names its drive and agent.
  }
  let driveId = typeof body.driveId === 'string' && body.driveId.length > 0 ? body.driveId : null;
  const agentPageId =
    typeof body.agentPageId === 'string' && body.agentPageId.length > 0 ? body.agentPageId : null;
  // The environment to run inside, when one is named. The spawn palette now
  // offers it ("in <env name>", beside the ephemeral default), so this is a
  // live field rather than the dark one #2441 landed.
  // It is NOT validated in this route: whether the env exists and belongs to
  // `driveId` is `spawnAgentSession`'s check, made there so every future caller
  // inherits it rather than each one re-deriving it.
  //
  // OMITTED vs explicit `null` now mean different things (review — chatgpt-
  // codex-connector, PR #2513): omitted is "caller has no opinion," which
  // falls back below to the target agent's own `defaultEnvId` when it has
  // one. Explicit `null` is "New sandbox," the palette's own override for an
  // agent that already has a default — and must NOT be reinterpreted as "no
  // opinion," or selecting the ephemeral option for such an agent would
  // silently spawn into its persistent env instead.
  const envIdWasProvided = Object.prototype.hasOwnProperty.call(body, 'envId');
  let envId = typeof body.envId === 'string' && body.envId.length > 0 ? body.envId : null;
  const rawName = typeof body.name === 'string' ? body.name.trim() : '';
  const wantsShellFirst = body.firstThing === 'shell';
  const wantsClaim = body.firstThing === 'claim';
  const claimConversationId =
    typeof body.conversationId === 'string' && body.conversationId.length > 0 ? body.conversationId : null;

  if (wantsClaim && claimConversationId === null) {
    return NextResponse.json(
      { error: 'A claim needs the conversation to claim' },
      { status: 400 },
    );
  }
  if (wantsClaim && agentPageId !== null) {
    // The agent is a property of the CLAIMED ROW, not the request — derived
    // below from the conversation itself, never taken from the caller.
    return NextResponse.json(
      { error: 'An agent cannot be supplied when claiming an existing conversation' },
      { status: 400 },
    );
  }

  if (!wantsShellFirst && !wantsClaim && driveId === null && agentPageId !== null) {
    // The only truly unresolvable shape: an agent without its drive. Every
    // other combination is valid — both-present (drive session with that
    // agent), drive-only (drive session, assistant-first), and both-null
    // (global-assistant session). A shell-first spawn needs no agent, and a
    // claim's agent (if any) is derived from the claimed row, so both are
    // exempt from this check entirely.
    return NextResponse.json(
      { error: 'An agent needs its drive to start a session' },
      { status: 400 },
    );
  }

  // The agent, when one is being spawned into — a blank `name` derives from it
  // (see below). Captured here rather than re-fetched, since the lookup already
  // happened for validation.
  let namedAgent: AiAgent | null = null;
  // The claimed conversation's own title/type, for name derivation below —
  // only ever set on the `wantsClaim` path.
  let claimTitle: string | null = null;
  let claimIsShared = false;
  let claimIsGlobal = false;
  let imagoHomeDriveId: string | null = null;

  if (wantsClaim) {
    // conversationId is non-null here (validated above); TS can't see that
    // through the closure, so re-derive a narrowed local.
    const conversationId = claimConversationId as string;
    const row = await conversationRepository.getConversation(conversationId);
    if (!row || row.userId !== auth.userId || !row.isActive) {
      // Uniform "not found" whether the id never existed, belongs to someone
      // else, or was history-deleted — an id-guessing caller learns nothing.
      return NextResponse.json({ error: 'Conversation not found' }, { status: 404 });
    }
    // MEMBERSHIP, from the tree — one lookup on the node table's global
    // chat-target index. An ADVISORY preflight: the claim's own decision asks
    // the same question, and the unique index settles the racing case, so this
    // exists to answer the ordinary one before a workspace row is minted.
    const existingWorkspaceId = await findWorkspaceOfConversation(conversationId);
    if (existingWorkspaceId !== null) {
      // NAME the owning workspace — but only one the caller can actually open.
      // This refusal carries its own remedy: the caller wanted this
      // conversation opened in a workspace and one already exists, so the
      // client selects straight into it rather than treating the conflict as a
      // dead end and ejecting to /dashboard.
      //
      // Owning the CONVERSATION is not access to the WORKSPACE holding it.
      // Any accepted drive member may create their own conversation inside
      // another member's drive session (`decideAgentSessionAccess` grants by
      // drive membership, not session ownership), and that membership can
      // lapse while conversation ownership never does. The 404 above proves
      // only "this conversation is yours" — so the id goes through the same
      // centralized gate every other workspace route uses, and is simply
      // omitted when it does not pass. The listing route already masks
      // `workspaceId` in exactly this situation (see `maskOrDrop`); this keeps
      // the two consistent instead of letting the 409 disclose what the
      // listing deliberately hides. Reported by review on #2386.
      const access = await checkSessionAccess(actor, existingWorkspaceId);
      return NextResponse.json(
        {
          error: 'That conversation already belongs to a session',
          ...(access.allowed ? { workspaceId: existingWorkspaceId } : {}),
        },
        { status: 409 },
      );
    }
    claimTitle = row.title;
    claimIsShared = row.isShared;

    if (row.type === 'page') {
      if (!row.contextId) {
        return NextResponse.json({ error: 'Conversation not found' }, { status: 404 });
      }
      const agent = await conversationRepository.getAiAgent(row.contextId);
      if (!agent) {
        return NextResponse.json({ error: 'AI agent not found' }, { status: 404 });
      }
      // The drive is DERIVED from the agent, never taken from the body — a
      // caller-supplied drive that disagrees is refused rather than
      // silently overridden.
      if (driveId !== null && driveId !== agent.driveId) {
        return NextResponse.json(
          { error: "That conversation's agent belongs to a different drive" },
          { status: 400 },
        );
      }
      driveId = agent.driveId;
      const denied = await denyIfCannotViewAgent(request, auth, row.contextId);
      if (denied) return denied;
      namedAgent = agent;
      // Same default-env resolution as the direct-mint branch below — a
      // claimed page conversation's agent is exactly as entitled to its
      // configured default as a freshly minted one (review — chatgpt-codex-
      // connector, PR #2513: this branch resolves the same kind of agent but
      // previously never applied the fallback at all).
      imagoHomeDriveId = await findOwnImagoHomeDriveId(actor.userId, row.contextId);
      if (imagoHomeDriveId === null) {
        envId = applyAgentDefaultEnv(envId, envIdWasProvided, agent);
        const sandboxless = await refuseLocalEnvForSandboxlessAgent(envId, agent);
        if (sandboxless) return sandboxless;
      }
    } else if (row.type === 'global') {
      claimIsGlobal = true;
      // History supplies the viewed drive even for an unbound Classic thread.
      // Only an explicit environment selection makes it a placement choice.
      if (!envIdWasProvided) driveId = null;
    } else {
      // 'client' (API-managed) rows have no in-app viewer and can't be
      // claimed — same policy `resolveNavigationTarget` already applies.
      return NextResponse.json({ error: 'That conversation is not available' }, { status: 409 });
    }
  }

  if (agentPageId !== null && driveId !== null) {
    // The same checks the conversation routes make, BEFORE any row is minted
    // (review M6): the page must BE an agent, the requester must be allowed
    // to see it, and it must live in the drive being spawned into — the
    // central binding gate would refuse the mismatch anyway, but failing here
    // means no session row is created and then rolled back.
    const agent = await conversationRepository.getAiAgent(agentPageId);
    if (!agent) {
      return NextResponse.json({ error: 'AI agent not found' }, { status: 404 });
    }
    if (agent.driveId !== driveId) {
      return NextResponse.json(
        { error: 'That agent belongs to a different drive than this session' },
        { status: 400 },
      );
    }
    const denied = await denyIfCannotViewAgent(request, auth, agentPageId);
    if (denied) return denied;
    namedAgent = agent;
    imagoHomeDriveId = await findOwnImagoHomeDriveId(actor.userId, agentPageId);
    if (imagoHomeDriveId === null) {
      envId = applyAgentDefaultEnv(envId, envIdWasProvided, agent);
      const sandboxless = await refuseLocalEnvForSandboxlessAgent(envId, agent);
      if (sandboxless) return sandboxless;
    }
  }

  // Advisory fast-path only (review #2261/2): count-then-branch here is
  // TOCTOU-racy on its own — N concurrent POSTs could all read under the
  // ceiling — so it exists to skip the agent lookups below for the OBVIOUS
  // over-limit case. `spawnSession` enforces the ceiling ATOMICALLY (a
  // per-owner advisory lock around the count-and-insert in the store), and is
  // the authoritative check the `spawned.reason === 'session_limit_reached'`
  // branch below maps.
  const activeCount = await countActiveSessionsForOwner(auth.userId);
  if (activeCount >= MAX_ACTIVE_SESSIONS_PER_OWNER) {
    return sessionQuotaExceeded(request, auth.userId, null, 'agent-sessions', {
      message: `You have ${activeCount} active sessions — end some before starting more.`,
    });
  }

  const access = await checkAccessForSubject(actor, {
    ownerId: auth.userId,
    driveId,
  });
  if (!access.allowed) {
    auditRequest(request, {
      eventType: 'authz.access.denied',
      userId: auth.userId,
      resourceType: 'agent_session',
      resourceId: driveId ?? 'global',
      details: { reason: access.reason, method: 'POST', route: 'agent-sessions' },
      riskScore: 0.5,
    });
    return NextResponse.json(
      { error: driveId ? 'You cannot start a session in this drive' : 'You cannot start an assistant session' },
      { status: 403 },
    );
  }

  const isAssistant = !wantsShellFirst && (imagoHomeDriveId !== null || claimIsGlobal || (agentPageId === null && !wantsClaim));
  const useHomeForSession = body.useHomeForSession === true;
  if (useHomeForSession && (!isAssistant || envIdWasProvided)) {
    return NextResponse.json({ error: 'Choose one assistant environment.' }, { status: 400 });
  }

  if (imagoHomeDriveId !== null && envId !== null) {
    const { resolveAssistantEnvironment } = await import('@/lib/drive-envs/assistant-environment-policy');
    const target = await resolveAssistantEnvironment(actor, envId);
    if (!target) {
      return NextResponse.json({ error: 'That environment is unavailable to this assistant' }, { status: 403 });
    }
    // For an owned built-in page the request drive identifies Imago, while a
    // managed target owns the session and its payer.
    if (imagoHomeDriveId !== null && target.substrate === 'sprite') driveId = target.driveId;
  }

  const mayUseImplicitEnvironment = !envIdWasProvided && envId === null;
  // A new Classic workspace created for a specific team drive keeps that
  // explicit drive placement. A history claim already discarded viewed-drive focus.
  const targetsHome = mayUseImplicitEnvironment &&
    (imagoHomeDriveId !== null || driveId === null || await isOwnHomeDrive(auth.userId, driveId));
  const usesAssistantDefault = isAssistant && mayUseImplicitEnvironment && (targetsHome || useHomeForSession);
  const defaultsToHome = !usesAssistantDefault && targetsHome;

  /** Read at most once, so that the session goes where its name was chosen for. */
  let savedDefaultEnvId: string | null | undefined;
  // Whether only the person reads the session's name: it is in their own Home, or in no drive.
  const isNamedForOwnerOnly = async (): Promise<boolean> => {
    if (defaultsToHome || (usesAssistantDefault && useHomeForSession)) return true;
    let sessionDriveId = driveId;
    if (usesAssistantDefault) {
      const { readAssistantEnvironmentDefault } = await import('@/lib/drive-envs/assistant-environment-default');
      savedDefaultEnvId = await readAssistantEnvironmentDefault(auth.userId);
      if (savedDefaultEnvId === null) return true;
      const { resolveAssistantEnvironment } = await import('@/lib/drive-envs/assistant-environment-policy');
      const preferred = await resolveAssistantEnvironment(actor, savedDefaultEnvId);
      if (preferred === null) return false;
      sessionDriveId = preferred.substrate === 'local' ? null : preferred.driveId;
    }
    return sessionDriveId === null || isOwnHomeDrive(auth.userId, sessionDriveId);
  };

  // A label, never an address — but still bounded: it is stored, listed and
  // rendered everywhere the session appears. Blank/omitted does not stay
  // null: it is derived from the spawn target and made unique among the
  // owner's own existing session names, so the sidebar never renders the
  // literal fallback "Session" for a spawn that went through this route.
  let name: string;
  if (rawName.length > 0) {
    name = rawName.slice(0, MAX_SESSION_NAME_LENGTH);
  } else {
    const agentLabel = async () => namedAgent === null ? AGENT_WORKSPACE_LABEL : workspaceLabelOf(namedAgent, {
      isOwnImago: imagoHomeDriveId !== null,
      inOwnHome: await isOwnHomeDrive(auth.userId, namedAgent.driveId),
    });
    // Everyone in a shared drive reads the name of a session in it. A chat's title is for those who may read the chat:
    // its author, and for a shared one the people its agent's page is open to.
    const claimedChatLabel = async () => {
      const title = claimTitle?.trim();
      const isForTheDrive = claimIsShared && namedAgent !== null && imagoHomeDriveId === null && !namedAgent.isPrivate;
      return title && (isForTheDrive || (await isNamedForOwnerOnly())) ? title : '';
    };
    const baseLabel = wantsShellFirst
      ? 'Shell'
      : wantsClaim
        // A page claim with no title anywhere must fall back to 'Agent', not
        // 'Imago' — that terminal fallback is for the GLOBAL
        // claim case only (review finding — CodeRabbit: a titleless page
        // claim was misnaming a drive-scoped session after the assistant).
        ? (await claimedChatLabel() || (claimIsGlobal ? 'Imago' : await agentLabel()))
        : agentPageId !== null
          ? await agentLabel()
          : 'Imago';
    const existingSessions = await listSessions({ ownerId: auth.userId });
    const existingNames = existingSessions.map((session) => session.name);
    // No `.slice` here: the helper is length-aware and already returns a
    // bounded name. Truncating afterwards is what destroys its uniqueness
    // suffix when the base is at the cap.
    name = nextUniqueSessionName(baseLabel, existingNames);
  }

  const spawned = usesAssistantDefault
    ? await spawnAutoSession({ actor, driveId, env: 'home', name, assistantPlacement: { environmentId: useHomeForSession ? null : savedDefaultEnvId } })
    : defaultsToHome
      ? await spawnAutoSession({ actor, driveId, env: 'home', name })
      : await spawnSession({ actor, driveId, envId, name });
  if (!spawned.ok) {
    if (spawned.reason === ASSISTANT_DEFAULT_UNAVAILABLE) {
      return NextResponse.json({ error: ASSISTANT_DEFAULT_UNAVAILABLE_MESSAGE, reason: spawned.reason }, { status: 409 });
    }
    if (spawned.reason === 'session_limit_reached') {
      // The atomic backstop caught what the pre-check above missed — a
      // concurrent spawn landed between the pre-check and here.
      return sessionQuotaExceeded(request, auth.userId, null, 'agent-sessions', {
        message: 'You have reached your active session limit — end some before starting more.',
      });
    }
    if (spawned.reason === 'env_not_found') {
      // 404 covers both "no such env" and "an env in another drive" — the
      // service collapses them deliberately, so that a caller who cannot see a
      // drive cannot enumerate its environments through this endpoint either.
      return NextResponse.json({ error: 'Environment not found' }, { status: 404 });
    }
    if (spawned.reason === 'env_bind_refused') {
      // A LOCAL env refused the bind at the server (C1). Policy refusals are the
      // actor's problem (403); state refusals are the machine's (409).
      auditRequest(request, {
        eventType: 'authz.access.denied',
        userId: auth.userId,
        resourceType: 'drive_env',
        resourceId: envId ?? undefined,
        details: { route: 'agent-sessions', operation: 'spawn', refusal: spawned.refusal, ...(spawned.cause ? { cause: spawned.cause } : {}) },
        riskScore: 0.4,
      });
      return NextResponse.json(
        {
          error: spawned.refusal === 'no_server_ops' ? NO_SERVER_OPS_MESSAGE : 'This environment refused the session',
          reason: spawned.reason,
          refusal: spawned.refusal,
        },
        { status: LOCAL_BIND_REFUSAL_STATUS[spawned.refusal] },
      );
    }
    loggers.api.error('Agent session spawn failed', undefined, { driveId, detail: spawned.detail });
    return NextResponse.json({ error: useHomeForSession ? 'Could not start a session in Home' : 'Could not start a session', reason: spawned.reason }, { status: 502 });
  }

  if (wantsShellFirst) {
    // The first shell — same provisioning + spawn pair the shells route uses
    // (`[workspaceId]/shells/route.ts` POST, lines 88-167): a shell always
    // needs a live sandbox, so unlike the conversation path this provisions
    // eagerly rather than waiting for the first tool call.
    const provisioned = await provisionSessionSandbox(spawned.session, actor);
    if (!provisioned.ok) {
      await endSession(spawned.session.id).catch(() => {});
      // A plan-limit refusal is not an infrastructure failure — same split the
      // shells route draws (`[workspaceId]/shells/route.ts` POST): a live-sandbox
      // quota denial gets the actionable 429, not a generic 502.
      if (provisioned.reason === 'denied' && provisioned.denial === 'session_limit_reached') {
        return sessionQuotaExceeded(request, auth.userId, spawned.session.id, 'agent-sessions', {
          reasonCode: provisioned.detail,
        });
      }
      if (provisioned.reason === 'denied') {
        // The provisioner's own authorization refused — an entitlement fact,
        // not an infrastructure failure, so it must not read as a 502. Since
        // the session surface opened to every drive member, a free-tier payer
        // legitimately reaches this shell-first path; name the plan gate.
        auditRequest(request, {
          eventType: 'authz.access.denied',
          userId: auth.userId,
          resourceType: 'agent_session',
          resourceId: spawned.session.id,
          details: {
            reason: provisioned.denial ?? 'denied',
            ...(provisioned.detail ? { detail: provisioned.detail } : {}),
            method: 'POST',
            route: 'agent-sessions',
          },
          riskScore: 0.5,
        });
        // SEAT-9: a lapsed org's sandbox is paused until billing is reactivated.
        if (provisioned.detail === 'org_lapsed') {
          return NextResponse.json({ error: ORG_LAPSED_MESSAGE, code: 'org_lapsed' }, { status: 402 });
        }
        if (isMachineFundingRefusal(provisioned.detail)) {
          return NextResponse.json({ error: MACHINE_FUNDING_MESSAGES[provisioned.detail], code: provisioned.detail }, { status: 402 });
        }
        return NextResponse.json(
          {
            error:
              provisioned.detail === 'tier_ineligible'
                ? sandboxTierIneligibleMessage('Running the agent sandbox requires a Pro plan or above')
                : 'You cannot open a terminal in this drive',
          },
          { status: 403 },
        );
      }
      loggers.api.error(
        'Agent session spawn: first shell sandbox provision failed',
        undefined,
        { workspaceId: spawned.session.id, reason: provisioned.reason },
      );
      return NextResponse.json({ error: 'Could not start a session' }, { status: 502 });
    }

    const shellSpawned = await spawnShell({ workspaceId: spawned.session.id, owner: actor });
    if (!shellSpawned.ok) {
      // The session row exists but its first shell failed: end it rather than
      // leave an empty workspace the model says cannot exist.
      await endSession(spawned.session.id).catch(() => {});
      loggers.api.error(
        'Agent session spawn: first shell failed',
        undefined,
        { workspaceId: spawned.session.id, reason: shellSpawned.reason },
      );
      return NextResponse.json({ error: 'Could not start a session' }, { status: 502 });
    }

    auditRequest(request, {
      eventType: 'data.write',
      userId: auth.userId,
      resourceType: 'agent_session',
      resourceId: spawned.session.id,
      details: { op: 'spawn_session', driveId, agentPageId: null, shellId: shellSpawned.shell.shellId },
    });

    // spawned.session is the PRE-provision row — provisioning just flipped its
    // sandbox state, so refetch rather than report the stale 'none' status a
    // caller would otherwise read off the DTO it just successfully spawned.
    const provisionedSession = (await findSessionRecord(spawned.session.id)) ?? spawned.session;

    return NextResponse.json(
      {
        session: await toSessionDTOWithEnv(provisionedSession),
        shellId: shellSpawned.shell.shellId,
        shellName: shellSpawned.shell.name,
      },
      { status: 201 },
    );
  }

  if (wantsClaim) {
    // The first thing is an EXISTING conversation, not a new one — claim it
    // into the just-spawned session instead of minting a fresh row. Response
    // shape is deliberately identical to the ordinary mint path below, so
    // the client has one success handler for both.
    const conversationId = claimConversationId as string;
    const outcome = await claimConversationInSession({
      conversationId,
      actor,
      workspaceId: spawned.session.id,
    });
    if (outcome !== 'claimed' && outcome !== 'already_in_session') {
      // The session row exists but its first (claimed) conversation failed:
      // end it rather than leave an empty workspace the model says cannot
      // exist. `session_full` is unreachable by construction (a session that
      // was just spawned has zero conversations) — folded into the generic
      // refusal rather than special-cased.
      await endSession(spawned.session.id).catch(() => {});
      if (outcome === 'cross_drive_denied') {
        loggers.api.error(
          'Agent session spawn: claim of first conversation failed (cross-drive)',
          undefined,
          { workspaceId: spawned.session.id, conversationId },
        );
        return NextResponse.json({ error: 'That conversation is not available' }, { status: 400 });
      }
      if (outcome === 'not_found') {
        // The preflight above already refused every non-racy cause of
        // `not_found` (missing, foreign, inactive, already bound elsewhere)
        // with its own 409/404 — reaching it HERE means the identical
        // condition changed underneath us in the gap between that read and
        // this atomic claim (most likely: another request claimed it first).
        // Same conflict, same status the preflight gives it — not a server
        // fault, so not 502.
        //
        // If the cause WAS the likely one, the winning workspace exists now,
        // so name it for the same reason the preflight does — the client opens
        // it instead of dead-ending — behind the same access gate, since
        // owning the conversation is not access to whatever workspace won the
        // race. Best effort throughout: any other cause of `not_found` finds
        // nothing here, and a workspace the caller cannot open is simply not
        // named, degrading to the plain refusal this always was.
        const raceWinnerWorkspaceId = await findWorkspaceOfConversation(conversationId).catch(() => null);
        const raceWinnerOpenable =
          raceWinnerWorkspaceId !== null &&
          (await checkSessionAccess(actor, raceWinnerWorkspaceId).then(
            (a) => a.allowed,
            () => false,
          ));
        return NextResponse.json(
          {
            error: 'That conversation is no longer available to claim',
            ...(raceWinnerOpenable ? { workspaceId: raceWinnerWorkspaceId } : {}),
          },
          { status: 409 },
        );
      }
      loggers.api.error(
        'Agent session spawn: claim of first conversation failed',
        undefined,
        { workspaceId: spawned.session.id, conversationId, outcome },
      );
      return NextResponse.json({ error: 'Could not start a session' }, { status: 502 });
    }

    auditRequest(request, {
      eventType: 'data.write',
      userId: auth.userId,
      resourceType: 'agent_session',
      resourceId: spawned.session.id,
      details: { op: 'spawn_session', claimed: true, driveId, conversationId },
    });

    return NextResponse.json(
      { session: await toSessionDTOWithEnv(spawned.session), conversationId },
      { status: 201 },
    );
  }

  // The first conversation — the session is never empty. Created through the
  // squat-guarded path, already bound to the session.
  const conversationId = createId();
  let usedPageId: string | null;
  try {
    ({ agentPageId: usedPageId } = await createConversationInSession({
      conversationId,
      actor,
      agentPageId,
      workspaceId: spawned.session.id,
      countAs: { at: 'new-workspace', caller: callerOf(request) },
    }));
  } catch (error) {
    // The session row exists but its first conversation failed: end it rather
    // than leave an empty workspace the model says cannot exist.
    await endSession(spawned.session.id).catch(() => {});
    loggers.api.error(
      'Agent session spawn: first conversation failed',
      error instanceof Error ? error : undefined,
      { workspaceId: spawned.session.id },
    );
    return NextResponse.json({ error: 'Could not start a session' }, { status: 502 });
  }

  auditRequest(request, {
    eventType: 'data.write',
    userId: auth.userId,
    resourceType: 'agent_session',
    resourceId: spawned.session.id,
    details: { op: 'spawn_session', driveId, agentPageId: usedPageId, conversationId },
  });

  return NextResponse.json(
    { session: await toSessionDTOWithEnv(spawned.session), conversationId, agentPageId: usedPageId },
    { status: 201 },
  );
}
