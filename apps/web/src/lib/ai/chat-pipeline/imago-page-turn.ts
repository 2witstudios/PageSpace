/**
 * A chat on the person's own Imago page that arrives by `POST /api/ai/global/[id]/messages`.
 *
 * That URL names a conversation and no page, and a browser tab may still use it for a chat that is on the Imago page.
 * Such a turn is a page turn: this finds the chat, and writes the body `runPageChatTurn` reads.
 *
 * Only the owner's active chat on their OWN Imago page qualifies, or a new chat that belongs there. Any other chat,
 * someone else's or another page's, gives null and goes on to the global strategy, which answers it as it does an
 * unknown id.
 */
import { conversationRepository } from '@/lib/repositories/conversation-repository';
import { pageForNewAssistantChat } from '@/lib/conversations/new-assistant-chat';
import { isNewConversationId } from '@/lib/repositories/resolve-or-create-conversation';
import { findOwnImagoHomeDriveId } from '@/lib/ai/core/imago-agent-context';

/** The conversation a request to the global URL is for: the body's, and the URL's for a caller that sends none. */
export function globalUrlConversationId(body: { conversationId?: unknown }, urlConversationId: string | undefined): string {
  return typeof body.conversationId === 'string' && body.conversationId.length > 0
    ? body.conversationId
    : urlConversationId ?? '';
}

/**
 * The page `conversationId` is on, when it is `userId`'s active chat on their own Imago page; else null. With `mayStart`,
 * an id no chat has yet is a new chat, and its page is the one a new chat belongs on.
 */
export async function ownImagoPageOf(userId: string, conversationId: string, mayStart = false): Promise<string | null> {
  if (!conversationId) return null;
  const conversation = await conversationRepository.getConversation(conversationId);
  if (conversation === null && mayStart && isNewConversationId(conversationId)) return pageForNewAssistantChat(userId, 'first-message');
  return ownImagoPageOfChat(userId, conversation);
}

type ChatRow = Awaited<ReturnType<typeof conversationRepository.getConversation>>;

/** The same answer for a chat already read. */
export async function ownImagoPageOfChat(userId: string, conversation: ChatRow): Promise<string | null> {
  if (
    !conversation || conversation.type !== 'page' || !conversation.contextId
    || conversation.userId !== userId || !conversation.isActive
  ) return null;
  return (await findOwnImagoHomeDriveId(userId, conversation.contextId)) ? conversation.contextId : null;
}

/**
 * What the global URL accepts, as a page turn's body. Named field by field, so that a field only the page URL reads
 * (`pageContext`, a location the client claims) cannot come in by this one. Not the model: Imago runs on the
 * person's saved one, whichever URL it is reached by.
 */
const CARRIED_FIELDS = [
  'contextRef', 'presentation', 'isReadOnly', 'webSearchEnabled', 'imageGenEnabled', 'showPageTree', 'mcpTools',
] as const;

export function toImagoPageBody(body: Record<string, unknown>, chatId: string, conversationId: string): Record<string, unknown> {
  return {
    ...Object.fromEntries(CARRIED_FIELDS.filter((field) => field in body).map((field) => [field, body[field]])),
    chatId,
    conversationId,
  };
}
