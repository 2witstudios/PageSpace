import 'server-only';
import { db } from '@pagespace/db/db';
import { and, eq, inArray } from '@pagespace/db/operators';
import { conversations } from '@pagespace/db/schema/conversations';

/**
 * The agent page of a conversation the viewer owns and Imago can show (null page: the Global
 * Assistant's). Null for every other id: missing, deleted and somebody else's are one answer.
 */
export async function findOwnConversation(
  userId: string,
  conversationId: string,
): Promise<{ readonly agentPageId: string | null } | null> {
  const [row] = await db
    .select({ type: conversations.type, contextId: conversations.contextId })
    .from(conversations)
    .where(and(
      eq(conversations.id, conversationId),
      eq(conversations.userId, userId),
      eq(conversations.isActive, true),
      // 'client' conversations are managed through the API and have no screen.
      inArray(conversations.type, ['global', 'page']),
    ))
    .limit(1);
  if (row === undefined) return null;
  return { agentPageId: row.type === 'page' ? row.contextId : null };
}
