import type { UIMessage } from 'ai';
import type { ConversationMessage } from './message-types';

/**
 * Whether a message is the viewer's own: their right-aligned primary bubble, with no name over it.
 *
 * Decided by account id, never by name (an agent picks its own display name). A stored row carries
 * its author's `userId`; a remote broadcast is stamped with it on arrival (`withRemoteAuthor`). A
 * message with no `userId` field at all is the send this tab composed (the optimistic message),
 * so it is the viewer's. A `null` author is a deleted account: someone else's.
 */
export const isOwnMessage = (
  message: Pick<ConversationMessage, 'role' | 'userId'>,
  viewerId: string | null | undefined,
): boolean => {
  if (message.role !== 'user') return false;
  if (message.userId === undefined) return true;
  return viewerId != null && message.userId === viewerId;
};

/**
 * A user message broadcast by another tab carries no author of its own (it is the sender's
 * client-side message); `triggeredBy` on the event says who sent it.
 */
export const withRemoteAuthor = (
  message: UIMessage,
  triggeredBy: { readonly userId: string; readonly displayName: string },
): ConversationMessage => {
  const authored: ConversationMessage = message;
  return { ...authored, userId: triggeredBy.userId, userName: authored.userName ?? triggeredBy.displayName };
};
