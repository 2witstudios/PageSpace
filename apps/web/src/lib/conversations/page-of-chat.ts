/**
 * The page of a chat, for work that was recorded with the chat and not with a page: a wakeup, a watch or a message
 * between agents saved before every chat had one. The chat's own row says where it is now.
 */
import { conversationPageId } from '@pagespace/lib/conversations/conversation-page';
import { conversationRepository } from '@/lib/repositories/conversation-repository';

/** The page `userId`'s chat is on. Null when the chat is gone, is someone else's, or names no page. */
export async function pageOfOwnChat(userId: string, conversationId: string): Promise<string | null> {
  const conversation = await conversationRepository.getConversation(conversationId);
  if (!conversation || !conversation.isActive || conversation.userId !== userId) return null;
  return conversationPageId(conversation);
}
