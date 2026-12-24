/**
 * Production wiring for `POST /api/agent-workspaces/[workspaceId]/exec` — the
 * token-reachable shell surface the CLI/SDK drive.
 *
 * It is the chat `bash` tool with a different ADDRESS, not a second execution
 * path: the same `productionSandboxGate`, the same `runBashInSandbox`, and the
 * same `buildRealSandboxRunDeps` — only the session resolver is swapped for the
 * row the route already authorized, so provisioning, billing, quota and audit
 * all key on exactly the workspace the caller named.
 */

import { getActorInfo } from '@pagespace/lib/monitoring/activity-logger';
import { resolveHomeEnvId } from '@pagespace/lib/services/drive-envs/home-env';
import {
  runBashInSandbox,
  type BashToolResult,
  type SandboxActorContext,
} from '@pagespace/lib/services/sandbox/tool-runners';
import type { AgentSessionRecord } from '@pagespace/lib/services/agent-workspaces/agent-workspaces-store';
import { buildRealSandboxRunDeps, ownSandboxTarget, productionSandboxGate } from '@/lib/ai/tools/sandbox-tools-runtime';
import type { AccessActor } from '@pagespace/lib/permissions/access-actor';
import { resolveSessionPayer } from './session-payer';

/** The opaque conversation scope key an exec run carries (it has no chat conversation). */
const workspaceExecScopeKey = (workspaceId: string): string => `workspace-exec:${workspaceId}`;

/**
 * The actor context for an exec against `session`, mirroring
 * `createResolveSandboxActorContext`'s BOUND-SESSION branch: the payer is the
 * session's drive owner, or the session's own owner when it is driveless — and
 * the quota tier is the PAYER's, never the acting user's.
 */
export async function resolveWorkspaceExecActorContext(
  session: AgentSessionRecord,
  userId: string,
): Promise<SandboxActorContext | { error: string }> {
  const [payer, actorInfo] = await Promise.all([resolveSessionPayer(session), getActorInfo(userId)]);
  if (!payer) return { error: 'Code execution requires an active drive.' };
  const { payerId, tier } = payer;

  return {
    userId,
    tenantId: payerId,
    ...(session.driveId ? { driveId: session.driveId } : {}),
    ownerId: session.ownerId,
    conversationId: workspaceExecScopeKey(session.id),
    requestOrigin: 'user',
    actorEmail: actorInfo.actorEmail,
    actorDisplayName: actorInfo.actorDisplayName,
    tier,
    homeEnvId: await resolveHomeEnvId({ tier, envId: session.envId, driveId: session.driveId }),
  };
}

type WorkspaceExecResult =
  | BashToolResult
  | { success: false; error: string; reason: string; retryAfter?: number };

/** Gate, then run `command` in the workspace's sandbox (provisioning it on first use). */
export async function execInWorkspace(input: {
  session: AgentSessionRecord;
  ctx: SandboxActorContext;
  /** The requester's credential: the gate and the provisioning re-check both ask code execution of it. */
  actor: AccessActor;
  command: string;
  cwd?: string;
  timeoutMs?: number;
}): Promise<WorkspaceExecResult> {
  const decision = await productionSandboxGate(input.ctx, input.actor);
  if (!decision.ok) {
    return {
      success: false,
      error: decision.error,
      reason: decision.reason,
      ...(decision.retryAfter ? { retryAfter: decision.retryAfter } : {}),
    };
  }
  const { session } = input;
  return runBashInSandbox({
    command: input.command,
    cwd: input.cwd,
    timeoutMs: input.timeoutMs,
    // The workspace's OWN sandbox, named explicitly: `acquireSandbox` has no
    // fallback target (leaf C), and this route addresses the workspace, never
    // a persistent environment.
    ctx: { ...input.ctx, environment: ownSandboxTarget(input.ctx) },
    deps: buildRealSandboxRunDeps({ actor: input.actor, resolveSession: async () => ({ ok: true, session }) }),
  });
}
