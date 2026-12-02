import { imagoExcludedDriveIds } from '@pagespace/lib/agents/imago-reach';
import { decideEnvReach } from '@pagespace/lib/env-bridge/decide-env-reach';
import { canRunCode } from '@pagespace/lib/services/sandbox/can-run-code';
import { isLocalEnvsEnabled } from '@pagespace/lib/services/drive-envs/local-envs-enabled';
import type { AccessActor } from '@pagespace/lib/permissions/access-actor';

export type AssistantEnvironmentOrigin = { requestOrigin?: 'user' | 'agent'; agentPageId?: string };

export async function resolveAssistantEnvironment(
  actor: AccessActor,
  environmentId: string,
  origin: AssistantEnvironmentOrigin = {},
) {
  const { getDriveEnvStore, resolveDriveEnvPayer } = await import('./drive-envs-runtime');
  const store = await getDriveEnvStore();
  const env = await store.findById(environmentId);
  if (!env || (await imagoExcludedDriveIds(actor.userId, [env.driveId])).has(env.driveId)) return null;

  if (env.substrate === 'local' && !isLocalEnvsEnabled()) return null;
  const local = env.substrate === 'local' ? await store.findLocalByEnvId(env.id) : null;
  if (local?.revokedAt) return null;
  const mayRunCodeInEnvDrive = env.substrate === 'sprite' && (await canRunCode({
    actor, driveId: env.driveId, requestOrigin: origin.requestOrigin ?? 'user', agentPageId: origin.agentPageId,
  })).ok;
  const verdict = decideEnvReach({
    actorId: actor.userId,
    conversationKind: 'global',
    mayRunCodeInEnvDrive,
    env: { substrate: env.substrate, visibleToGlobalAssistant: env.visibleToGlobalAssistant, ownerId: local?.ownerId ?? null },
  });
  if (!verdict.ok) return null;
  const payer = await resolveDriveEnvPayer(env.driveId);
  if (!payer) return null;
  if (env.substrate === 'local' && !(await canRunCode({
    actor, ownerId: payer.payerId, requestOrigin: origin.requestOrigin ?? 'user', agentPageId: origin.agentPageId,
  })).ok) return null;
  return { id: env.id, label: local?.label ?? env.name, substrate: env.substrate, driveId: env.driveId, payer };
}
