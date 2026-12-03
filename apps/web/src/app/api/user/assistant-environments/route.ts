import { NextResponse } from 'next/server';
import { z } from 'zod';
import { db } from '@pagespace/db/db';
import { inArray } from '@pagespace/db/operators';
import { drives } from '@pagespace/db/schema/core';
import { imagoExcludedDriveIds } from '@pagespace/lib/agents/imago-reach';
import { auditRequest } from '@pagespace/lib/audit/audit-log';
import type { AssistantEnvironmentSettings, AssistantEnvironmentSettingsRow } from '@pagespace/lib/drive-envs/env-contract';
import { loggers } from '@pagespace/lib/logging/logger-config';
import { isLocalMachineOwner } from '@pagespace/lib/permissions/local-environment-access';
import { getHomeDrive } from '@pagespace/lib/services/drive-service';
import { provisionHomeDriveIfNeeded } from '@pagespace/lib/onboarding/home-drive';
import { isLocalEnvsEnabled } from '@pagespace/lib/services/drive-envs/local-envs-enabled';
import { authenticateRequestWithOptions, isAuthError, isPrincipalDriveOwnerOrAdmin } from '@/lib/auth';
import { actorFromAuth, deniedResponse } from '@/lib/auth/request-actor';
import {
  allowsPersistentEnvironments,
  readAssistantEnvironmentDefault,
  resolveEligibleAssistantDefault,
  writeAssistantEnvironmentDefault,
} from '@/lib/drive-envs/assistant-environment-default';
import { listGlobalAssistantEnvironments } from '@/lib/drive-envs/assistant-environment-policy';
import { getDriveEnvStore, readEnvDTO, revokeEnv } from '@/lib/drive-envs/drive-envs-runtime';

const headers = { 'Cache-Control': 'no-store' };
const preference = z.strictObject({ environmentId: z.string().min(1).max(128).nullable() });

export async function GET(request: Request) {
  try {
    const auth = await authenticateRequestWithOptions(request, { allow: ['session'], requireCSRF: false });
    if (isAuthError(auth)) return auth.error;
    const actor = actorFromAuth(auth);
    const localEnabled = isLocalEnvsEnabled();
    const store = await getDriveEnvStore();
    const [defaultEnvironmentId, home, reachable, managed, machines] = await Promise.all([
      readAssistantEnvironmentDefault(auth.userId),
      getHomeDrive(auth.userId),
      listGlobalAssistantEnvironments(actor),
      store.listSpriteEnvsInUserDrives(auth.userId),
      localEnabled ? store.listLocalByOwner(auth.userId) : [],
    ]);
    // Repair the personal Home drive for an already authenticated account. This
    // does not establish sign-in or verify an email for domain auto-join.
    const homeDriveId = home?.id ?? (await provisionHomeDriveIfNeeded(auth.userId)).driveId;
    const [homeAllowed, homeExcluded] = await Promise.all([
      allowsPersistentEnvironments(homeDriveId),
      imagoExcludedDriveIds(auth.userId, [homeDriveId]),
    ]);
    const reachableIds = new Set(reachable.map(({ id }) => id));
    const visibleManaged = managed.filter((env) => reachableIds.has(env.id) || (env.isHome && env.driveId === homeDriveId));
    const driveIds = [...new Set([...visibleManaged, ...machines.map(({ env }) => env)].map(({ driveId }) => driveId))];
    const driveMetadata = await Promise.all(driveIds.map(async (driveId) => ({
      driveId,
      canManageDrive: await isPrincipalDriveOwnerOrAdmin(auth, driveId),
    })));
    // Only display a drive name for cloud environments already visible to this caller.
    const namedDriveIds = [...new Set(visibleManaged.map(({ driveId }) => driveId))];
    const names = namedDriveIds.length ? await db.select({ id: drives.id, name: drives.name })
      .from(drives).where(inArray(drives.id, namedDriveIds)) : [];
    const driveNames = new Map(names.map(({ id, name }) => [id, name]));
    const canManage = new Map(driveMetadata.map(({ driveId, canManageDrive }) => [driveId, canManageDrive]));
    const rows = [
      ...visibleManaged.map((env) => ({ env, revoked: false })),
      ...machines.map(({ env, local }) => ({ env, revoked: local.revokedAt !== null })),
    ];
    const environments = await Promise.all(rows.map(async ({ env, revoked }): Promise<AssistantEnvironmentSettingsRow> => ({
      env: await readEnvDTO(env),
      driveName: driveNames.get(env.driveId) ?? null,
      canManageDrive: canManage.get(env.driveId) === true,
      revoked,
      selectable: !revoked && reachableIds.has(env.id) && Boolean(await resolveEligibleAssistantDefault(actor, env.id)),
    })));
    return Response.json({
      defaultEnvironmentId, homeDriveId, homeAvailable: homeAllowed && !homeExcluded.has(homeDriveId), localEnabled, environments,
    } satisfies AssistantEnvironmentSettings, { headers });
  } catch (error) {
    loggers.api.error('Failed to read assistant environments', error instanceof Error ? error : new Error(String(error)));
    return Response.json({ error: 'Could not load environments.' }, { status: 500, headers });
  }
}

export async function PUT(request: Request) {
  try {
    const auth = await authenticateRequestWithOptions(request, { allow: ['session'], requireCSRF: true });
    if (isAuthError(auth)) return auth.error;
    const parsed = preference.safeParse(await request.json().catch(() => null));
    if (!parsed.success) return Response.json({ error: 'Choose an environment or Home.' }, { status: 400, headers });

    const { environmentId } = parsed.data;
    const actor = actorFromAuth(auth);
    if (environmentId !== null && !await resolveEligibleAssistantDefault(actor, environmentId)) {
      const env = await (await getDriveEnvStore()).findById(environmentId);
      const fallback = NextResponse.json({ error: 'That environment is unavailable for new assistant sessions.' }, { status: 409, headers });
      // Managed environments authorize through the drive. Local machine control
      // is owner-scoped, including for owners who have left the drive.
      if (env?.substrate !== 'sprite') return fallback;
      const response = await deniedResponse(actor, env.driveId, fallback);
      response.headers.set('Cache-Control', headers['Cache-Control']);
      return response;
    }
    await writeAssistantEnvironmentDefault(auth.userId, environmentId);
    auditRequest(request, {
      eventType: 'data.write', userId: auth.userId, resourceType: 'drive_env', resourceId: environmentId ?? auth.userId,
      details: { route: 'assistant-environments', operation: 'set_default' },
    });
    return Response.json({ defaultEnvironmentId: environmentId }, { headers });
  } catch (error) {
    loggers.api.error('Failed to set the assistant environment default', error instanceof Error ? error : new Error(String(error)));
    return Response.json({ error: 'Could not save the default environment.' }, { status: 500, headers });
  }
}

/** Revoke the caller's own enrolled machine, including one in a drive they have left. */
export async function DELETE(request: Request) {
  try {
    const auth = await authenticateRequestWithOptions(request, { allow: ['session'], requireCSRF: true });
    if (isAuthError(auth)) return auth.error;
    if (!isLocalEnvsEnabled()) return Response.json({ error: 'Local environments are unavailable.' }, { status: 404, headers });
    const environmentId = new URL(request.url).searchParams.get('environmentId');
    const parsed = z.string().min(1).max(128).safeParse(environmentId);
    if (!parsed.success) return Response.json({ error: 'Choose a machine.' }, { status: 400, headers });
    const machine = await (await getDriveEnvStore()).findLocalByEnvId(parsed.data);
    if (!machine || !isLocalMachineOwner(auth.userId, machine)) {
      return Response.json({ error: 'Machine unavailable.' }, { status: 404, headers });
    }
    const result = await revokeEnv({ envId: parsed.data, reason: 'owner_revoked' });
    if (!result.ok) return Response.json({ error: 'Machine unavailable.' }, { status: 404, headers });
    auditRequest(request, {
      eventType: 'auth.token.revoked', userId: auth.userId, resourceType: 'drive_env', resourceId: parsed.data,
      details: { route: 'assistant-environments', operation: 'revoke_machine', ...result },
    });
    return Response.json({ revoked: true }, { headers });
  } catch (error) {
    loggers.api.error('Failed to revoke assistant machine', error instanceof Error ? error : new Error(String(error)));
    return Response.json({ error: 'Could not revoke the machine.' }, { status: 500, headers });
  }
}
