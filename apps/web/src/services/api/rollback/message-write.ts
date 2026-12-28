import { eq } from '@pagespace/db/operators';
import { channelMessageRepository } from '@pagespace/lib/services/channel-message-repository';
import { changeSummarisedMessage } from '@/lib/ai/core/compaction/change-message';
import type { RollbackDeps } from './deps';
import type { ConversationTableSelection } from './page-mutation-plan';
import type { MessageChange } from './rollback-plans';

/**
 * Writes what an undo or redo does to a message. A channel message is written as its own routes write it, so its
 * thread's reply count and the other half of a reply also sent to the channel follow.
 *
 * An AI chat message is written past `messageRepository`, so its conversation's `rev` stays as it was and open panes are
 * not told. The guard in `messages-write-site-classification.test.ts` does not see that, as the table is a variable here.
 */
export async function writeMessage(
  deps: RollbackDeps,
  { table, isChannel }: ConversationTableSelection,
  messageId: string,
  change: MessageChange
): Promise<void> {
  if (!isChannel) {
    await changeSummarisedMessage(deps.db, messageId, () => deps.db.update(table).set(change).where(eq(table.id, messageId)));
  } else if ('content' in change) {
    await channelMessageRepository.updateChannelMessageContent({ messageId, ...change }, deps.db);
  } else if (change.isActive) {
    await channelMessageRepository.restoreChannelMessage(messageId, deps.db);
  } else {
    await channelMessageRepository.softDeleteChannelMessage(messageId, deps.db);
  }
}
