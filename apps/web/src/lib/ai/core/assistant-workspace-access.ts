import type { AccessActor } from '@pagespace/lib/permissions/access-actor';
import { findSessionRecord } from '@/lib/agent-workspaces/agent-workspaces-runtime';
import { resolveAssistantWorkspaceAccess } from '@/lib/drive-envs/assistant-environment-policy';
import { resolveUserAssistantIdentity } from './user-assistant-identity';

export async function authorizeAssistantWorkspace(
  actor: AccessActor,
  conversationId: string,
  workspaceId: string,
  requireCompute = false,
): Promise<boolean> {
  if (!(await resolveUserAssistantIdentity(actor, conversationId))) return true;
  const workspace = await findSessionRecord(workspaceId);
  return workspace !== null && (await resolveAssistantWorkspaceAccess(actor, workspace, { requireCompute })).ok;
}
