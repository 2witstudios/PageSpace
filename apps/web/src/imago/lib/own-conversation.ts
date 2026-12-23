import 'server-only';
import { db } from '@pagespace/db/db';
import { and, eq, inArray } from '@pagespace/db/operators';
import { conversations } from '@pagespace/db/schema/conversations';
import { pages } from '@pagespace/db/schema/core';
import type { AccessActor } from '@pagespace/lib/permissions/access-actor';
import { getBatchPagePermissions } from '@pagespace/lib/permissions/permissions';

/** The page of the agent a conversation is with. */
export type ConversationAgent = { readonly pageId: string; readonly driveId: string };

/**
 * A conversation the viewer owns and can open, with its agent (null: the Global Assistant's).
 * Null for every other id: missing, deleted, somebody else's, and one with an agent the viewer
 * can no longer see are one answer.
 */
export async function findOwnConversation(
  actor: AccessActor,
  conversationId: string,
): Promise<{ readonly agent: ConversationAgent | null } | null> {
  const [row] = await db
    .select({ type: conversations.type, pageId: pages.id, driveId: pages.driveId })
    .from(conversations)
    .leftJoin(pages, and(eq(pages.id, conversations.contextId), eq(conversations.type, 'page')))
    .where(and(
      eq(conversations.id, conversationId),
      eq(conversations.userId, actor.userId),
      eq(conversations.isActive, true),
      // 'client' conversations are managed through the API and have no screen.
      inArray(conversations.type, ['global', 'page']),
    ))
    .limit(1);
  if (row === undefined) return null;
  if (row.type === 'global') return { agent: null };
  if (row.pageId === null || row.driveId === null) return null;
  const canView = (await getBatchPagePermissions(actor, [row.pageId])).get(row.pageId)?.canView === true;
  return canView ? { agent: { pageId: row.pageId, driveId: row.driveId } } : null;
}
