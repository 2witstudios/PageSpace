import type { db } from '@pagespace/db/db';
import { eq } from '@pagespace/db/operators';
import { conversations, messages } from '@pagespace/db/schema/conversations';
import { dropUndoneFromSummary } from './compaction-repository';
import { compactionScopeOf } from './compaction-scope';

/**
 * Change one stored chat message with `write`, and take it out of its chat's summaries, both in `tx`.
 *
 * The chat's row is locked first, then the message, then the summaries: the order an undo, a delete and a send take.
 */
export async function changeSummarisedMessage<T>(
  tx: Pick<typeof db, 'select' | 'insert' | 'update'>,
  messageId: string,
  write: () => Promise<T>,
): Promise<T> {
  const [message] = await tx
    .select({ conversationId: messages.conversationId, createdAt: messages.createdAt })
    .from(messages)
    .where(eq(messages.id, messageId))
    .limit(1);
  const [chat] = message
    ? await tx
        .select({ type: conversations.type, contextId: conversations.contextId, agentPageId: conversations.agentPageId })
        .from(conversations)
        .where(eq(conversations.id, message.conversationId))
        .for('update')
    : [];
  const result = await write();
  // A summary cannot exist without its chat's row.
  if (message && chat) await dropUndoneFromSummary(tx, message.conversationId, compactionScopeOf(chat), message.createdAt);
  return result;
}
