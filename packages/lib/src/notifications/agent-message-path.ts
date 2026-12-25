import { imagoAddress, imagoConversationPath } from '../imago/imago-routes';

const str = (value: unknown): string | null => (typeof value === 'string' && value.length > 0 ? value : null);

/**
 * Where an AGENT_MESSAGE opens (SLP-2.1): the agent's conversation at the message. One builder
 * for every surface, so they can never disagree. A Global Assistant conversation (no agent page)
 * opens at `/c/<conversation>?messageId=<message>`; with no usable id, home. Client-safe: no I/O, no server imports.
 *
 * This is Imago's own path, for its router: the bell, a card, a desktop notification, a push tap.
 */
export function agentMessageImagoPath(metadata: Record<string, unknown>): string {
  const agentPageId = str(metadata.agentPageId);
  const conversationId = str(metadata.conversationId);
  const messageId = str(metadata.messageId);
  if (!agentPageId) return imagoConversationPath(conversationId, messageId) ?? '/';
  const query = new URLSearchParams();
  if (conversationId) query.set('conversationId', conversationId);
  if (messageId) query.set('messageId', messageId);
  const search = query.toString();
  return `/p/${encodeURIComponent(agentPageId)}${search ? `?${search}` : ''}`;
}

/** The same place as a browser address, for an email link. */
export const agentMessagePath = (metadata: Record<string, unknown>): string => imagoAddress(agentMessageImagoPath(metadata));
