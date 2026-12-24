/**
 * WHICH PAGE A CONVERSATION IS ON, AND WHOSE DRIVE ITS CALLS RUN IN (SPEND-7).
 *
 * The one rule behind every way of spending in a conversation: a typed message (which page a chat belongs to), a side
 * question, a voice call, read-aloud, and the source the composer shows before any of them.
 *
 * Pure: the caller passes the read of a page's drive.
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

export type ConversationSession =
  | { kind: 'drive'; driveId: string }
  /** A conversation with no drive of its own: a global one, or one that names no page or drive. */
  | { kind: 'none' }
  /** It is on a page that cannot be read, so its drive is not known. */
  | { kind: 'unreadable' };

/** The drive a conversation's calls run in: never the drive an API conversation was created for, but its agent's. */
export async function conversationSession(
  conversation: ConversationPlace,
  loadPageDriveId: (pageId: string) => Promise<string | null | undefined>,
): Promise<ConversationSession> {
  if (conversation.type === 'drive') return conversation.contextId ? { kind: 'drive', driveId: conversation.contextId } : { kind: 'none' };
  const pageId = conversationPageId(conversation);
  if (!pageId) return { kind: 'none' };
  const driveId = await loadPageDriveId(pageId);
  return driveId ? { kind: 'drive', driveId } : { kind: 'unreadable' };
}
