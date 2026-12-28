/**
 * The realtime tier's binding of the dev-preview access gather — the SAME
 * `resolvePreviewTarget` the web tier's HTTP proxy runs, wired to this
 * process's stores and Sprite SDK, so the WebSocket half of the proxy cannot
 * authorize differently from the HTTP half.
 */

import { db } from '@pagespace/db/db';
import { eq } from '@pagespace/db/operators';
import { drives } from '@pagespace/db/schema/core';
import { canPayerRunCode, canRunCode } from '@pagespace/lib/services/sandbox/can-run-code';
import { sessionService } from '@pagespace/lib/auth/session-service';
import { getSandboxSessionSecret } from '@pagespace/lib/services/sandbox/machine-session-manager';
import { resolveDriveMembership } from '@pagespace/lib/services/agent-workspaces/agent-workspace-tenant';
import { createDbAgentSessionStore } from '@pagespace/lib/services/agent-workspaces/agent-workspaces-store';
import { createDbDriveEnvStore } from '@pagespace/lib/services/drive-envs/drive-envs-store';
import { createSpritesSandboxClient, createSpriteHandleCache } from '@pagespace/lib/services/sandbox/sandbox-client/sprites';
import { createSpriteSandboxHost } from '@pagespace/lib/services/sandbox/sandbox-client/sprite-sandbox-host';
import type { SandboxHost } from '@pagespace/lib/services/sandbox/sandbox-host';
import { isDevPreviewEnabled } from '@pagespace/lib/services/sandbox/preview/dev-preview-env';
import { createDbDevPreviewStore, type DevPreviewStore } from '@pagespace/lib/services/sandbox/preview/dev-preview-store';
import type { PreviewAccessDeps } from '@pagespace/lib/services/sandbox/preview/preview-access';
import { createPreviewPayerGate } from '@pagespace/lib/services/sandbox/preview/preview-payer-gate';
import { derivePreviewCookieKey } from '@pagespace/lib/services/sandbox/preview/preview-grant';
import type { DevPreviewHolderRef } from '@pagespace/lib/services/sandbox/preview/dev-preview-core';
import { resolveLiveSandboxId } from '@pagespace/lib/services/agent-workspaces/workspace-status';
import { machineActivityMeter } from '@pagespace/lib/services/sandbox/activity/activity-meter';
import { getRealtimeSpritesSdk } from '../terminal/realtime-sprites-client';

let previewStore: DevPreviewStore | null = null;
export function getRealtimePreviewStore(): DevPreviewStore {
  previewStore ??= createDbDevPreviewStore();
  return previewStore;
}

/** One control-plane read per connect — the same per-connect cache the shell bridge applies. */
export async function createConnectScopedSandboxHost(): Promise<SandboxHost> {
  const sdk = createSpriteHandleCache(await getRealtimeSpritesSdk());
  return createSpriteSandboxHost({ sdk, client: createSpritesSandboxClient({ sdk }) });
}

export function getRealtimePreviewCookieKey(): Buffer {
  return derivePreviewCookieKey(getSandboxSessionSecret());
}

const sessionStorePromise = createDbAgentSessionStore();
const envStorePromise = createDbDriveEnvStore();

/** One per process: the gather asks it at each upgrade, and every open socket again while it lives. */
export const checkRealtimePreviewPayer = createPreviewPayerGate({
  check: ({ driveId, ownerId, envId }) => canPayerRunCode({ driveId: driveId ?? undefined, ownerId, envId }),
});

export function buildRealtimePreviewAccessDeps(): PreviewAccessDeps {
  return {
    findSession: async (workspaceId) => {
      const row = await (await sessionStorePromise).findById(workspaceId);
      if (!row) return null;
      const { id, ownerId, driveId, envId, sandboxId, spriteTornDownAt, endedAt } = row;
      return { id, ownerId, driveId, envId, sandboxId, spriteTornDownAt, endedAt };
    },
    findEnv: async (envId) => {
      const row = await (await envStorePromise).findById(envId);
      if (!row) return null;
      const { id, driveId, substrate, sandboxId, spriteTornDownAt } = row;
      return { id, driveId, substrate, sandboxId, spriteTornDownAt };
    },
    resolveDriveMembership,
    resolveDrivePayer: async (driveId) => {
      const [drive] = await db.select({ ownerId: drives.ownerId }).from(drives).where(eq(drives.id, driveId)).limit(1);
      return drive ? { payerId: drive.ownerId } : null;
    },
    canRunCode: ({ actor, driveId, ownerId, envId }) => canRunCode({ actor, driveId: driveId ?? undefined, ownerId, envId, startsMachine: true, requestOrigin: 'user' }),
    canPayerRunCode: checkRealtimePreviewPayer,
    fundPreview: (place) => machineActivityMeter().fund('preview', place),
    // The cookie's minting session, as the actor (its ceremony evidence) every drive's org sign-in policy is asked of.
    loadSessionActor: ({ sessionId, userId }) => sessionService.loadUsableSessionActor(sessionId, userId),
    attach: async (sandboxId) => {
      try {
        return await (await createConnectScopedSandboxHost()).attach({ sandboxId });
      } catch {
        // A failed host construction (no SDK, wrong Node) is "no sprite
        // reachable" to the gather, exactly like a failed attach.
        return null;
      }
    },
    previewStore: getRealtimePreviewStore(),
    featureEnabled: isDevPreviewEnabled,
    now: () => new Date(),
  };
}

/** The holder's live sprite from its own row — what the detection registry watches. Never a caller's claim. */
export async function resolveHolderSandboxId(holder: DevPreviewHolderRef): Promise<string | null> {
  if (holder.kind === 'env') {
    const env = await (await envStorePromise).findById(holder.id);
    return env === null || env.substrate !== 'sprite' ? null : resolveLiveSandboxId({ sandboxId: env.sandboxId, spriteTornDownAt: env.spriteTornDownAt }, null);
  }
  const session = await (await sessionStorePromise).findById(holder.id);
  if (!session || session.endedAt !== null) return null;
  const env = session.envId === null ? null : await (await envStorePromise).findById(session.envId);
  if (session.envId !== null && env === null) return null;
  return resolveLiveSandboxId(session, env);
}
