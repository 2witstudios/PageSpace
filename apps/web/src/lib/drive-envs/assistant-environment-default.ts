import { db } from '@pagespace/db/db';
import { and, eq } from '@pagespace/db/operators';
import { drives } from '@pagespace/db/schema/core';
import { globalAssistantConfig } from '@pagespace/db/schema/integrations';
import { environmentsDecision } from '@pagespace/lib/organizations/org-action-decisions';
import { getDrivePolicies } from '@pagespace/lib/organizations/policy-reader';
import type { AccessActor } from '@pagespace/lib/permissions/access-actor';
import { resolveAssistantEnvironment } from './assistant-environment-policy';
import { gateLocalEnvBind, getDriveEnvStore } from './drive-envs-runtime';

export async function readAssistantEnvironmentDefault(userId: string): Promise<string | null> {
  const [config] = await db.select({ id: globalAssistantConfig.defaultEnvironmentId })
    .from(globalAssistantConfig).where(eq(globalAssistantConfig.userId, userId)).limit(1);
  return config?.id ?? null;
}

export async function writeAssistantEnvironmentDefault(userId: string, defaultEnvironmentId: string | null) {
  await db.insert(globalAssistantConfig).values({ userId, defaultEnvironmentId })
    .onConflictDoUpdate({
      target: globalAssistantConfig.userId,
      set: { defaultEnvironmentId, updatedAt: new Date() },
    });
}

export async function allowsPersistentEnvironments(driveId: string) {
  return environmentsDecision((await getDrivePolicies(driveId))?.policies ?? null).ok;
}

export async function resolveEligibleAssistantDefault(
  actor: AccessActor,
  environmentId: string,
  origin: Parameters<typeof resolveAssistantEnvironment>[2] = {},
) {
  const env = await resolveAssistantEnvironment(actor, environmentId, origin);
  if (!env) return null;
  const [drive, allowed] = await Promise.all([
    db.query.drives.findFirst({ where: and(eq(drives.id, env.driveId), eq(drives.isTrashed, false)), columns: { id: true } }),
    allowsPersistentEnvironments(env.driveId),
  ]);
  if (!drive || !allowed) return null;
  if (env.substrate === 'local') {
    const machine = await (await getDriveEnvStore()).findLocalByEnvId(env.id);
    if (!machine || machine.pausedAt !== null || !(await gateLocalEnvBind({ requester: actor, envId: env.id })).ok) return null;
  }
  return env;
}
