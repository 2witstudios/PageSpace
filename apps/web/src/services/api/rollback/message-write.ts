import { eq } from '@pagespace/db/operators';
import { messages } from '@pagespace/db/schema/conversations';
import { channelMessageRepository } from '@pagespace/lib/services/channel-message-repository';
import { changeSummarisedMessage } from '@/lib/ai/core/compaction/change-message';
import type { RollbackDeps } from './deps';
import type { MessageChange } from './rollback-plans';

/**
 * Writes what an undo or redo does to a message. A channel message is written as its own routes write it, so its
 * thread's reply count and the other half of a reply also sent to the channel follow.
 */
export async function writeMessage(deps: RollbackDeps, isChannel: boolean, messageId: string, change: MessageChange): Promise<void> {
  if (!isChannel) {
    await changeSummarisedMessage(deps.db, messageId, () => deps.db.update(messages).set(change).where(eq(messages.id, messageId)));
  } else if ('content' in change) {
    await channelMessageRepository.updateChannelMessageContent({ messageId, ...change }, deps.db);
  } else if (change.isActive) {
    await channelMessageRepository.restoreChannelMessage(messageId, deps.db);
  } else {
    await channelMessageRepository.softDeleteChannelMessage(messageId, deps.db);
  }
}
