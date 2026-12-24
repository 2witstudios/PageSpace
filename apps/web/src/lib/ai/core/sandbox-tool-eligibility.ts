/**
 * Whether the sandbox COMPUTE tool families should be REGISTERED for this
 * request — a UX gate, not the security boundary (that's `canRunCode`,
 * re-checked at call time by the tool-gate/runner chain). Without this, a
 * request would see bash/git tool definitions that hard-fail the moment
 * they're called, and the GitHub OAuth integration tools would stay wrongly
 * suppressed (their suppression keys on sandbox git tool NAMES being present
 * in the resolved set, regardless of whether those tools would actually
 * work).
 *
 * ACTOR-AWARE via the same centralized capability provisioning enforces
 * (review #2326, codex round 9): exposure delegates to `canRunCodeForSession`
 * — kill switch, the PAYER's tier (drive owner, else the session/request
 * owner — the same rule billing/quota apply, so a free-tier member of a
 * Pro-owned drive still passes the tier leg), AND the requester's own drive
 * edit access. Payer tier alone advertised bash/git to viewer-role members
 * whose every call then died at `canRunCode`'s drive-role check.
 */

import { canRunCodeForSession } from '@pagespace/lib/services/agent-workspaces/agent-workspace-tenant';
import { imagoExcludedDriveIds } from '@pagespace/lib/agents/imago-reach';
import { resolveUserAssistantIdentity } from './user-assistant-identity';
import { isFreeHomeComputeEnabled } from '@pagespace/lib/billing/sandbox-eligibility';
import { isCodeExecutionEnabled } from '@pagespace/lib/services/sandbox/can-run-code';
import type { SandboxToolEligibility } from './tool-filtering';
import type { AccessActor } from '@pagespace/lib/permissions/access-actor';

/**
 * What a session's payer covers: every compute tool, only the ones that run in
 * their Home env (`'home'`, a Free payer in it), or none. The plan is asked
 * first without naming the env, so a paid payer costs no second check.
 */
async function eligibilityForSession(
  session: { driveId: string | null; ownerId: string; envId: string | null },
  actor: AccessActor,
): Promise<SandboxToolEligibility> {
  const { driveId, ownerId, envId } = session;
  if (await canRunCodeForSession({ actor, driveId, ownerId })) return true;
  return envId !== null && (await canRunCodeForSession({ actor, driveId, ownerId, envId })) ? 'home' : false;
}

/** `driveId`: the agent page's own drive (null for the global assistant). */
export async function resolveSandboxToolEligibility(
  driveId: string | null,
  actor: AccessActor,
): Promise<boolean> {
  return canRunCodeForSession({ actor, driveId, ownerId: actor.userId });
}

/** Expose compute when the bound workspace or an authorized alternate target is eligible. */
export async function resolveSandboxToolEligibilityForConversation(
  conversationId: string | undefined,
  surface: 'page' | 'global' | { imagoHomeDriveId: string },
  actor: AccessActor,
): Promise<SandboxToolEligibility> {
  const { findSessionForConversation } = await import('@/lib/agent-workspaces/agent-workspaces-runtime');
  const session = conversationId ? await findSessionForConversation(conversationId) : null;
  const assistant = surface !== 'page' ? await resolveUserAssistantIdentity(actor, conversationId) : null;
  if (!assistant) return session ? eligibilityForSession(session, actor) : false;

  const { listGlobalAssistantEnvironments } = await import('@/lib/drive-envs/drive-envs-runtime');
  const { resolveAssistantEnvironment } = await import('@/lib/drive-envs/assistant-environment-policy');
  if (session?.envId) {
    // The conversation names the asking agent (LEN-13): reach is decided for that one, as the signing step decides it.
    const bound = await resolveAssistantEnvironment(actor, session.envId, { conversationId });
    if (bound) return bound.homeEnvId ? 'home' : true;
  } else {
    const driveId = session ? session.driveId : assistant.kind === 'imago' ? assistant.homeDriveId : null;
    const excluded = driveId && (await imagoExcludedDriveIds(actor.userId, [driveId])).has(driveId);
    if (!excluded && await canRunCodeForSession({ actor, driveId, ownerId: session?.ownerId ?? actor.userId })) return true;
    // Nothing is bound yet: the first sandbox call creates or opens the person's own Home env, which every plan includes unless the operator turned Free's off.
    if (!excluded && !session && isCodeExecutionEnabled() && isFreeHomeComputeEnabled()) return 'home';
  }
  const environments = await listGlobalAssistantEnvironments(actor, { conversationId });
  if (environments.length === 0) return false;
  return environments.every((env) => env.homeEnvId !== undefined) ? 'home' : true;
}
