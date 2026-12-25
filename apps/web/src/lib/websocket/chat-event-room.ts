import { parseGlobalChannelId } from '@pagespace/lib/ai/global-channel-id';
import { pageRoom, userSessionsRoom } from '@pagespace/lib/realtime/rooms';
import type { ConversationEventScope } from './conversation-events';

/**
 * The one room a `chat:*` event about a conversation goes to: the page room when the
 * conversation is shared through its page, otherwise the owner's own directory room, which
 * every one of their tabs and devices is always in. A global-assistant channel is already
 * its owner's room and is returned as is.
 */
export const chatEventRoom = (
  channelId: string,
  conversation: { ownerId: string; isShared: boolean; scope: ConversationEventScope },
): string => {
  if (parseGlobalChannelId(channelId) !== null) return channelId;
  return conversation.isShared && conversation.scope.kind === 'page'
    ? pageRoom(channelId)
    : userSessionsRoom(conversation.ownerId);
};
