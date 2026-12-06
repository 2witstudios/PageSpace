import { imagoExcludedDriveIds } from '@pagespace/lib/agents/imago-reach';
import { decideEnvReach } from '@pagespace/lib/env-bridge/decide-env-reach';
import { canRunCode } from '@pagespace/lib/services/sandbox/can-run-code';
import { isLocalEnvsEnabled } from '@pagespace/lib/services/drive-envs/local-envs-enabled';
import type { DriveEnvLocalRecord, DriveEnvRecord } from '@pagespace/lib/services/drive-envs/drive-envs-store';
import type { AccessActor } from '@pagespace/lib/permissions/access-actor';
import { agentExceptionFor, parseAgentExceptions } from '@pagespace/lib/env-bridge/agent-exceptions';
import { isLocalMachineOwner } from '@pagespace/lib/permissions/local-environment-access';
import { conversationPageId } from '@pagespace/lib/conversations/conversation-page';

/**
 * WHO is asking. A caller that runs a page agent's turn knows the conversation
 * and not the page: it names `conversationId`, and the page is read from the
 * conversation's row — the same resolution the signing chokepoint makes, so the
 * two cannot disagree about which agent a request belongs to. `agentPageId` is
 * for a caller that already knows the page. Neither: the global assistant's
 * own, conversation-less reads (a settings page, a listing).
 */
type AssistantEnvironmentOrigin = { requestOrigin?: 'user' | 'agent'; agentPageId?: string; conversationId?: string | null };

function oncePerKey<T>(read: (key: string) => Promise<T>) {
  const reads = new Map<string, Promise<T>>();
  return (key: string) => {
    const existing = reads.get(key);
    if (existing) return existing;
    const next = read(key);
    reads.set(key, next);
    return next;
  };
}

/** Share facts within a discovery read. Each execution or Allow creates a fresh policy. */
async function createEnvironmentPolicy(actor: AccessActor, origin: AssistantEnvironmentOrigin, driveIds: readonly string[]) {
  const { resolveDriveEnvPayer } = await import('./drive-envs-runtime');
  const excluded = await imagoExcludedDriveIds(actor.userId, driveIds);
  // WHICH AGENT (LEN-13), decided once per policy. A conversation that cannot be read is not "no
  // exception": reach is then refused for any computer that carries exceptions (a review found
  // that a page agent the owner cut off still got the computer's name and the approval tool,
  // because this read the GLOBAL exception for every caller that omitted the page).
  let agentPageId: string | null | undefined = origin.agentPageId;
  let agentUnresolved = false;
  if (agentPageId === undefined && origin.conversationId) {
    try {
      const { conversationRepository } = await import('@/lib/repositories/conversation-repository');
      const conversation = await conversationRepository.getConversation(origin.conversationId);
      if (conversation === null || conversation === undefined) agentUnresolved = true;
      else agentPageId = conversationPageId(conversation);
    } catch {
      agentUnresolved = true;
    }
  }
  const authz = { actor, requestOrigin: origin.requestOrigin ?? 'user', agentPageId: origin.agentPageId };
  const resolvePayer = oncePerKey(resolveDriveEnvPayer);
  const cloudPermission = oncePerKey(async (driveId) => (await canRunCode({ ...authz, driveId })).ok);
  const localPermission = oncePerKey(async (ownerId) => (await canRunCode({ ...authz, ownerId })).ok);

  return async (env: DriveEnvRecord, local: DriveEnvLocalRecord | null) => {
    if (excluded.has(env.driveId) || local?.revokedAt) return null;
    // NO ACCESS (LEN-13): the owner cut this assistant — the global one, or
    // the page this request comes from — off from this computer. No stored
    // list means no exceptions; a list that is present and does not parse
    // grants nothing here: it is refused, not skipped. (An Ask me exception is
    // not reach: it is the per-request mark the signing path puts on the
    // grant, LEN-14.)
    if (local !== null) {
      const exceptions = parseAgentExceptions(local.agentExceptions ?? []);
      // An agent that could not be resolved fails closed exactly where it matters: a computer with
      // no exceptions has no cut-off to match it against.
      if (exceptions === null || (agentUnresolved ? exceptions.length > 0 : agentExceptionFor(exceptions, agentPageId ?? null)?.level === 'no_access')) return null;
    }
    const verdict = decideEnvReach({
      actorId: actor.userId,
      conversationKind: 'global',
      mayRunCodeInEnvDrive: env.substrate === 'sprite' && await cloudPermission(env.driveId),
      env: { substrate: env.substrate, visibleToGlobalAssistant: env.visibleToGlobalAssistant, ownerId: local?.ownerId ?? null },
    });
    if (!verdict.ok) return null;
    const payer = await resolvePayer(env.driveId);
    if (!payer || (env.substrate === 'local' && !await localPermission(payer.payerId))) return null;
    return { id: env.id, label: local?.label ?? env.name, substrate: env.substrate, driveId: env.driveId, payer };
  };
}

export async function resolveAssistantEnvironment(actor: AccessActor, environmentId: string, origin: AssistantEnvironmentOrigin = {}) {
  const { getDriveEnvStore } = await import('./drive-envs-runtime');
  const store = await getDriveEnvStore();
  const env = await store.findById(environmentId);
  if (!env || (env.substrate === 'local' && !isLocalEnvsEnabled())) return null;

  const [local, authorize] = await Promise.all([
    env.substrate === 'local' ? store.findLocalByEnvId(env.id) : null,
    createEnvironmentPolicy(actor, origin, [env.driveId]),
  ]);
  return authorize(env, local);
}

export async function listGlobalAssistantEnvironments(actor: AccessActor, origin: AssistantEnvironmentOrigin = {}) {
  const { getDriveEnvStore } = await import('./drive-envs-runtime');
  const store = await getDriveEnvStore();
  const [local, cloud] = await Promise.all([
    isLocalEnvsEnabled() ? store.listVisibleToGlobalAssistantByOwner(actor.userId) : [],
    store.listSpriteEnvsInUserDrives(actor.userId),
  ]);
  const candidates = [...cloud.map((env) => ({ env, local: null })), ...local];
  if (candidates.length === 0) return [];
  const authorize = await createEnvironmentPolicy(actor, origin, [...new Set(candidates.map(({ env }) => env.driveId))]);
  const environments = [];
  for (const { env, local: machine } of candidates) {
    const resolved = await authorize(env, machine);
    if (resolved) {
      const { id, label, substrate, driveId } = resolved;
      environments.push({ id, label, substrate, driveId });
    }
  }
  return environments;
}

export async function canAssistantUseLocalEnvironment(actor: AccessActor, conversationId: string, environmentId: string): Promise<boolean> {
  const { resolveUserAssistantIdentity } = await import('@/lib/ai/core/user-assistant-identity');
  if (!(await resolveUserAssistantIdentity(actor, conversationId))) return false;
  // The conversation names the agent (LEN-13): reach is decided for THAT agent, as the signing step decides it.
  return (await resolveAssistantEnvironment(actor, environmentId, { conversationId }))?.substrate === 'local';
}

export function environmentMatchesWorkspaceDrive(
  env: Pick<DriveEnvRecord, 'substrate' | 'driveId'>,
  workspaceDriveId: string | null | undefined,
): boolean {
  return env.substrate === 'local' || env.driveId === workspaceDriveId;
}

/** Check the target a persisted workspace will use, including driveless local bindings. */
export async function resolveAssistantWorkspaceAccess(
  actor: AccessActor,
  workspace: { driveId: string | null; envId: string | null },
  origin: AssistantEnvironmentOrigin & { requireCompute?: boolean } = {},
) {
  if (workspace.envId && origin.requireCompute === false) {
    // Chat-only workspace tools retain workspace ACLs and respect the env's actual exclusions.
    const { getDriveEnvStore } = await import('./drive-envs-runtime');
    const store = await getDriveEnvStore();
    const env = await store.findById(workspace.envId);
    if (!env || !environmentMatchesWorkspaceDrive(env, workspace.driveId) ||
      (await imagoExcludedDriveIds(actor.userId, [env.driveId])).has(env.driveId)) return { ok: false as const };
    if (env.substrate === 'local') {
      if (!isLocalEnvsEnabled() || !env.visibleToGlobalAssistant) return { ok: false as const };
      const local = await store.findLocalByEnvId(env.id);
      if (!local || !isLocalMachineOwner(actor.userId, local) || local.revokedAt) return { ok: false as const };
    }
    return { ok: true as const, driveId: env.driveId };
  }
  if (workspace.envId) {
    const env = await resolveAssistantEnvironment(actor, workspace.envId, origin);
    return env && environmentMatchesWorkspaceDrive(env, workspace.driveId)
      ? { ok: true as const, driveId: env.driveId }
      : { ok: false as const };
  }
  if (workspace.driveId && (await imagoExcludedDriveIds(actor.userId, [workspace.driveId])).has(workspace.driveId)) {
    return { ok: false as const };
  }
  return { ok: true as const, driveId: workspace.driveId };
}
