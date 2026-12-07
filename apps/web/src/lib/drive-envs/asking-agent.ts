import { conversationPageId, type ConversationPageSubject } from '@pagespace/lib/conversations/conversation-page';

/**
 * WHICH ASSISTANT IS ASKING (LEN-13, LEN-14) — the one answer both places that
 * decide a request give, so they cannot disagree about which agent a request
 * belongs to:
 *
 *   null        the global assistant — "Your assistant" in an exception;
 *   a page id   a conversation on that agent page;
 *   undefined   a conversation no exception can name (a drive chat, an API
 *               thread with no page).
 *
 * WHERE REACH IS DECIDED (`assistant-environment-policy.ts`) reads it from the
 * conversation a turn names, or from the page a tool call already knows; WHERE
 * A GRANT IS SIGNED (`bridge-client.ts`) reads it from the conversation the
 * grant will name — never from a caller's say-so.
 *
 * THE BUILT-IN IMAGO IS "YOUR ASSISTANT" (ADR 0007). Imago replaces the global
 * assistant one for one, but it runs as a PAGE conversation: its row names the
 * owner's Imago page. Read as an ordinary page agent, the global exception —
 * the one the settings row calls "Your assistant" — never reached it, and an
 * owner who cut their assistant off had cut off only the Classic one. So the
 * requester's own built-in Imago page is answered as the global assistant, in
 * both places. Anyone else's Imago page, and every other page, is a page.
 *
 * FAIL CLOSED. A missing row, a read that fails, a page conversation that names
 * no page, and a built-in-assistant lookup that fails all THROW: none of them
 * is "no exception", and each caller refuses the request rather than decide
 * past it.
 */
export interface BuiltInAssistantLookup {
  /** The requester — whose built-in assistant pages count. */
  readonly userId: string;
  /** Whether `pageId` is that requester's built-in assistant page. A rejection is not "no": it propagates. */
  readonly isBuiltInAssistantPage: (pageId: string, userId: string) => Promise<boolean>;
}

export async function askingAgentForConversation(
  conversationId: string,
  getConversation: (conversationId: string) => Promise<ConversationPageSubject | null>,
  builtIn?: BuiltInAssistantLookup,
): Promise<string | null | undefined> {
  const conversation = await getConversation(conversationId);
  if (!conversation) throw new Error(`Conversation ${conversationId} was not found while resolving which agent is asking`);
  if (conversation.type === 'global') return null;
  // Which column names the page is defined once, for every page-scoped route alike.
  const pageId = conversationPageId(conversation);
  if (pageId === null && conversation.type === 'page') throw new Error(`Page conversation ${conversationId} names no page, so its agent cannot be resolved`);
  if (pageId === null) return undefined;
  if (builtIn !== undefined && (await builtIn.isBuiltInAssistantPage(pageId, builtIn.userId))) return null;
  return pageId;
}

/**
 * Whether `pageId` is `userId`'s own built-in Imago page — the assistant that
 * stands in for the global one. The pointer is the user's (`user_builtin_agents`
 * keyed on the user), so nobody else's Imago page is ever named by it.
 */
export async function isRequestersBuiltInAssistantPage(pageId: string, userId: string): Promise<boolean> {
  const { findOwnImagoHomeDriveId } = await import('@/lib/ai/core/imago-agent-context');
  return (await findOwnImagoHomeDriveId(userId, pageId)) !== null;
}

/** The production lookup: the conversation's own row, and the requester's built-in assistant page. */
export function askingAgentInProduction(conversationId: string, userId: string): Promise<string | null | undefined> {
  return askingAgentForConversation(
    conversationId,
    async (id) => {
      const { conversationRepository } = await import('@/lib/repositories/conversation-repository');
      return conversationRepository.getConversation(id);
    },
    { userId, isBuiltInAssistantPage: isRequestersBuiltInAssistantPage },
  );
}
