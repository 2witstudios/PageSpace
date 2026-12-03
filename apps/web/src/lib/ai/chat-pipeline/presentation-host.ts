import type { AccessActor } from '@pagespace/lib/permissions/access-actor';
import { checkSessionAccess } from '@/lib/agent-workspaces/agent-workspaces-runtime';
import { db } from '@pagespace/db/db';
import { and, eq } from '@pagespace/db/operators';
import { agentWorkspaceNodes } from '@pagespace/db/schema/agent-workspace-nodes';
import { conversations } from '@pagespace/db/schema/conversations';
import { canUserEditPage } from '@pagespace/lib/permissions/permissions';
import { canAccessConversation } from '@pagespace/lib/permissions/conversation-access';
import { pagePresentationRequest } from '@pagespace/lib/client-safe';
import { authorizeAssistantWorkspace } from '../core/assistant-workspace-access';
import type { GridTurnSource, PresentationHost } from '../core/presentation-policy';

export async function authorizeGridSource(source: GridTurnSource, actor: AccessActor): Promise<boolean> {
  const { workspaceId, nodeId, conversationId } = source;
  const [row] = await db.select({
    userId: conversations.userId,
    type: conversations.type,
    contextId: conversations.contextId,
    agentPageId: conversations.agentPageId,
    isShared: conversations.isShared,
  }).from(agentWorkspaceNodes)
    .innerJoin(conversations, eq(conversations.id, agentWorkspaceNodes.targetId))
    .where(and(eq(agentWorkspaceNodes.rootId, workspaceId), eq(agentWorkspaceNodes.id, nodeId),
      eq(agentWorkspaceNodes.nodeType, 'pane'), eq(agentWorkspaceNodes.targetKind, 'chat'),
      eq(conversations.id, conversationId), eq(conversations.isActive, true))).limit(1);
  if (!row || !(await checkSessionAccess(actor, workspaceId)).allowed || !(await canAccessConversation(actor, row))) return false;
  if (!(await authorizeAssistantWorkspace(actor, conversationId, workspaceId))) return false;
  const agentPageId = row.type === 'client' ? row.agentPageId : row.type === 'page' ? row.contextId : null;
  return agentPageId === null || await canUserEditPage(actor, agentPageId);
}

export async function resolvePresentationHost(input: unknown, conversationId: string, actor: AccessActor): Promise<PresentationHost> {
  const parsed = pagePresentationRequest.safeParse(input);
  if (!parsed.success) return null;
  const { grid } = parsed.data;
  return { grid: grid && await authorizeGridSource({ ...grid, conversationId }, actor) ? grid : null };
}
