/**
 * Where an AGENT_MESSAGE opens (SLP-2.1) in the web app: the agent's conversation at the message.
 * One builder for every surface — the bell, the toast, the desktop notification, a push tap and
 * the email link — so they can never disagree. A Global Assistant conversation (no agent page)
 * opens the dashboard assistant on that conversation. Client-safe: no I/O, no server imports.
 */
export function agentMessagePath(metadata: Record<string, unknown>): string {
  const str = (value: unknown): string | null => (typeof value === 'string' && value.length > 0 ? value : null);
  const conversationId = str(metadata.conversationId);
  const messageId = str(metadata.messageId);
  const agentPageId = str(metadata.agentPageId);
  const driveId = str(metadata.driveId);
  const query = new URLSearchParams();
  if (agentPageId && driveId) {
    if (conversationId) query.set('conversationId', conversationId);
    if (messageId) query.set('messageId', messageId);
    const search = query.toString();
    return `/dashboard/${encodeURIComponent(driveId)}/${encodeURIComponent(agentPageId)}${search ? `?${search}` : ''}`;
  }
  if (conversationId) query.set('c', conversationId);
  if (messageId) query.set('messageId', messageId);
  const search = query.toString();
  return `/dashboard${search ? `?${search}` : ''}`;
}

/**
 * The same place from the Imago app: `/p/<agent>` (basePath-relative) with the conversation and
 * message. A Global Assistant conversation has no Imago home (Imago replaced the Global Assistant,
 * whose conversations live in classic), so it hands off to classic's path — the caller sees it
 * with {@link isClassicPath} and navigates there outside the /imago basePath.
 */
export function agentMessageImagoPath(metadata: Record<string, unknown>): string {
  const str = (value: unknown): string | null => (typeof value === 'string' && value.length > 0 ? value : null);
  const agentPageId = str(metadata.agentPageId);
  if (!agentPageId) return agentMessagePath(metadata);
  const query = new URLSearchParams();
  const conversationId = str(metadata.conversationId);
  const messageId = str(metadata.messageId);
  if (conversationId) query.set('conversationId', conversationId);
  if (messageId) query.set('messageId', messageId);
  const search = query.toString();
  return `/p/${encodeURIComponent(agentPageId)}${search ? `?${search}` : ''}`;
}

/** True for a classic route (outside Imago's basePath), which needs a full navigation from Imago. */
export function isClassicPath(href: string): boolean {
  return href === '/dashboard' || href.startsWith('/dashboard/') || href.startsWith('/dashboard?');
}
