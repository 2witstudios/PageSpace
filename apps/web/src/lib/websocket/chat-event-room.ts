import { pageRoom, userSessionsRoom } from '@pagespace/lib/realtime/rooms';
import type { ConversationEventScope } from './conversation-events';

/**
 * The one room a `chat:*` event about a conversation goes to: the page room when the
 * conversation is shared through its page, otherwise the owner's own directory room, which
 * every one of their tabs and devices is always in.
 */
export const chatEventRoom = (
  channelId: string,
  conversation: { ownerId: string; isShared: boolean; scope: ConversationEventScope },
): string =>
  conversation.isShared && conversation.scope.kind === 'page'
    ? pageRoom(channelId)
    : userSessionsRoom(conversation.ownerId);
