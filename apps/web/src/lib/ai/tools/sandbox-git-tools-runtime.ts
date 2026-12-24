/**
 * Production wiring for the agent git/GitHub tools.
 *
 * Mirrors sandbox-tools-runtime.ts: binds the pure factory (createSandboxGitTools)
 * to the real DB-backed token resolver and the session-anchored sandbox
 * acquisition (shared with bash/readFile/writeFile — one acquire path, one CAS).
 * The @fly/sprites SDK is never statically imported — see the comment in
 * sandbox-tools-runtime.ts for why.
 */

import type { Tool } from 'ai';
import { db } from '@pagespace/db/db';
import { defaultBuildEnv, type SandboxRunDeps } from '@pagespace/lib/services/sandbox/tool-runners';
import { resolveGitHubTokenForSandbox } from '@pagespace/lib/services/sandbox/github-token';
import type { GitSandboxRunDeps } from '@pagespace/lib/services/sandbox/git-tool-runners';
import {
  buildRealSandboxRunDeps,
  resolveSandboxActorContext,
  productionResolveEnvironmentTarget,
  productionSandboxGate,
} from './sandbox-tools-runtime';
import { createSandboxGitTools } from './sandbox-git-tools';
import type { SandboxGate } from './sandbox-tools';
import { gateSandboxToolCall } from '@pagespace/lib/services/sandbox/tool-gate';
import { conversationMayReachPersistentEnvironments } from '@pagespace/lib/env-bridge/decide-env-reach';
import { imagoExcludedDriveIds } from '@pagespace/lib/agents/imago-reach';
import { loggers } from '@pagespace/lib/logging/logger-config';
import type { AccessActor } from '@pagespace/lib/permissions/access-actor';

function buildGitSandboxRunDeps(actor: AccessActor): GitSandboxRunDeps {
  const base: SandboxRunDeps = buildRealSandboxRunDeps({ actor });
  return {
    ...base,
    buildEnv: defaultBuildEnv,
    resolveGitHubToken: (userId: string) =>
      resolveGitHubTokenForSandbox({ userId, db }),
  };
}

/**
 * May this caller use the API-only GitHub tools here? Every check the sandbox gate makes about the PERSON, the agent,
 * the drive and its organization, and the drives they keep the assistant out of (which the environment resolver
 * checks for the other tools). It asks nothing about a machine: not which one, whether it is up, or whether it is busy.
 */
export const productionGitHubApiGate: SandboxGate = async (ctx, actor) => {
  if (actor.userId !== ctx.userId) return { ok: false, reason: 'error', error: 'GitHub access could not be authorized.' };
  if (ctx.driveId && conversationMayReachPersistentEnvironments(ctx.conversationKind ?? 'page')) {
    const excluded = await imagoExcludedDriveIds(actor.userId, [ctx.driveId]);
    if (excluded.has(ctx.driveId)) {
      return { ok: false, reason: 'no_drive_access', error: 'The person keeps their assistant out of the drive this conversation works in.' };
    }
  }
  const decision = await gateSandboxToolCall({
    actor,
    machineless: true,
    driveId: ctx.driveId,
    ownerId: ctx.ownerId,
    tenantId: ctx.tenantId,
    requestOrigin: ctx.requestOrigin,
    agentPageId: ctx.agentPageId,
    tier: ctx.tier,
  });
  if (!decision.ok) {
    loggers.ai.warn('GitHub API tool denied', { reason: decision.reason, conversationId: ctx.conversationId, turnId: ctx.turnId });
  }
  return decision;
};

export function buildGitSandboxTools(): Record<string, Tool> {
  return createSandboxGitTools({
    gitRunDeps: buildGitSandboxRunDeps,
    resolveContext: resolveSandboxActorContext,
    resolveEnvironment: productionResolveEnvironmentTarget,
    gate: productionSandboxGate,
    gateApi: productionGitHubApiGate,
  });
}
