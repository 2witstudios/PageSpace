import type { ReactNode } from 'react';
import { getHomeDrive } from '@pagespace/lib/services/drive-service';
import { getViewer } from '@/imago/lib/auth/get-viewer';
import { findOwnConversation } from '@/imago/lib/own-conversation';
import { redirect } from '@/imago/routing/redirect';
import { OpenConversation } from '@/imago/ui/tools/agents/open-conversation';

/**
 * Where a link that knows only a conversation's id lands: classic's /dashboard?c=<id> and a
 * Global Assistant notification (IMX-4.6). It opens the conversation in the Console. An id that
 * is missing or somebody else's opens Home, the same answer for both. Like /p/<page>, it is a way
 * in: the address is replaced as soon as the conversation is found.
 */
export default async function ConversationLink({ params }: { params: Promise<{ conversationId: string }> }): Promise<ReactNode> {
  const viewer = await getViewer();
  const { conversationId } = await params;
  const conversation = await findOwnConversation(viewer.userId, conversationId);
  if (conversation === null) redirect('/');
  const home = await getHomeDrive(viewer.userId);
  // The index gives such a viewer their Home drive.
  if (home === null) redirect('/');
  return <OpenConversation homeDriveId={home.id} conversationId={conversationId} agentPageId={conversation.agentPageId} />;
}
