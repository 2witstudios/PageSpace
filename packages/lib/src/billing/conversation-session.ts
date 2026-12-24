/**
 * WHICH PAGE A CONVERSATION IS ON: the one rule for where a typed message belongs, and which agent a voice call runs as.
 */

export interface ConversationPlace {
  /** 'global' | 'page' | 'drive' | 'client'. */
  type: string;
  /** A page for `page`, a drive for `drive` and `client`, null for `global`. */
  contextId: string | null;
  /** The agent page of a conversation created through the API (`client`). */
  agentPageId: string | null;
}

/**
 * The page a conversation is opened and sent in on: its own for a page conversation, its agent's for one created
 * through the API (whose `contextId` is a drive). Null for any other, and for one that names no page.
 */
export function conversationPageId(conversation: ConversationPlace): string | null {
  if (conversation.type === 'page') return conversation.contextId;
  if (conversation.type === 'client') return conversation.agentPageId;
  return null;
}
