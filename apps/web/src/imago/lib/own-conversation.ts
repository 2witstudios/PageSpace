import 'server-only';
import { db } from '@pagespace/db/db';
import { and, eq } from '@pagespace/db/operators';
import { conversations } from '@pagespace/db/schema/conversations';
import { pages } from '@pagespace/db/schema/core';
import type { AccessActor } from '@pagespace/lib/permissions/access-actor';
import { getBatchPagePermissions } from '@pagespace/lib/permissions/permissions';

/** The page of the agent a conversation is with. */
export type ConversationAgent = { readonly pageId: string; readonly driveId: string };

/**
 * A conversation the viewer owns and can open, with its agent.
 * Null for every other id: missing, deleted, somebody else's, and one with an agent the viewer
 * can no longer see are one answer.
 */
export async function findOwnConversation(
  actor: AccessActor,
  conversationId: string,
): Promise<{ readonly agent: ConversationAgent } | null> {
  const [row] = await db
    .select({ pageId: pages.id, driveId: pages.driveId })
    .from(conversations)
    .innerJoin(pages, eq(pages.id, conversations.contextId))
    .where(and(
      eq(conversations.id, conversationId),
      eq(conversations.userId, actor.userId),
      eq(conversations.isActive, true),
      // 'client' conversations are managed through the API and have no screen.
      eq(conversations.type, 'page'),
    ))
    .limit(1);
  if (row === undefined) return null;
  const canView = (await getBatchPagePermissions(actor, [row.pageId])).get(row.pageId)?.canView === true;
  return canView ? { agent: { pageId: row.pageId, driveId: row.driveId } } : null;
}
