import { getBatchPagePermissions } from '@pagespace/lib/permissions/permissions';
import type { AccessActor } from '@pagespace/lib/permissions/access-actor';

/**
 * Which of these chats' agent pages the viewer may view, in one batch however many chats are listed.
 * The viewer's own chats are left out: their owner is always told the agent, so nothing has to be asked.
 * A page in the trash counts as `canAccessConversation` counts it: by the access held on it.
 */
export async function viewableAgentPages(
  viewer: AccessActor,
  chats: Iterable<{ ownerId: string; agentPageId: string | null }>,
): Promise<ReadonlySet<string>> {
  const ids = new Set<string>();
  for (const chat of chats) {
    if (chat.agentPageId !== null && chat.ownerId !== viewer.userId) ids.add(chat.agentPageId);
  }
  if (ids.size === 0) return ids;
  const permissions = await getBatchPagePermissions(viewer, [...ids], undefined, { trashedToo: true });
  return new Set([...ids].filter((id) => permissions.get(id)?.canView === true));
}

/** Whether a chat can be seen through its page: only a page chat is shared that way. */
export function viewerCanViewPageOf(
  chat: { type: string; contextId: string | null },
  viewablePageIds: ReadonlySet<string>,
): boolean {
  return chat.type === 'page' && chat.contextId !== null && viewablePageIds.has(chat.contextId);
}
