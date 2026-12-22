import type { UIMessage } from 'ai';
import { wasComposedHere } from '@/imago/retained/stores/conversationMessages/composedHere';
import type { ConversationMessage } from './message-types';

/**
 * Whether a message is the viewer's own: their right-aligned primary bubble, with no name over it.
 *
 * Decided by account id, never by name (an agent picks its own display name). A stored row carries
 * its author's `userId`, as does every live event for it; a legacy broadcast is stamped with it on
 * arrival (`withRemoteAuthor`). A message with no author at all is the viewer's only when this tab
 * composed it (`wasComposedHere`): a collaborator's message can arrive without one too.
 *
 * Until the viewer is known (auth still loading) no message is called someone else's: the viewer's
 * own words would otherwise flash under a stranger's name and neutral bubble.
 */
export const isOwnMessage = (
  message: Pick<ConversationMessage, 'id' | 'role' | 'userId'>,
  viewerId: string | null | undefined,
): boolean => {
  if (message.role !== 'user') return false;
  if (viewerId == null) return true;
  if (message.userId === undefined) return wasComposedHere(message.id);
  return message.userId === viewerId;
};

/**
 * A user message broadcast by another tab carries no author of its own: it is the sender's
 * client-side message. `triggeredBy` on the event, which the server fills in, says who sent it and
 * marks an agent sender. It wins over anything the message itself claims, so a sender cannot
 * dress their words up under someone else's name.
 */
export const withRemoteAuthor = (
  message: UIMessage,
  triggeredBy: { readonly userId: string; readonly displayName: string; readonly accountType?: string },
): ConversationMessage => {
  const authored: ConversationMessage = message;
  return {
    ...authored,
    userId: triggeredBy.userId,
    userName: triggeredBy.displayName,
    // From the server's `triggeredBy` only: an account type the message itself claims is dropped.
    userAccountType: triggeredBy.accountType === 'agent' ? 'agent' : undefined,
  };
};
