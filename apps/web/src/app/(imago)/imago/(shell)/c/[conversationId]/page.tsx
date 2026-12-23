import type { ReactNode } from 'react';
import { isPlainId } from '@pagespace/lib/imago/imago-routes';
import { getHomeDrive } from '@pagespace/lib/services/drive-service';
import { getViewer } from '@/imago/lib/auth/get-viewer';
import { findOwnConversation } from '@/imago/lib/own-conversation';
import { redirect } from '@/imago/routing/redirect';
import { OpenConversation } from '@/imago/ui/tools/agents/open-conversation';

type Props = {
  readonly params: Promise<{ conversationId: string }>;
  readonly searchParams: Promise<{ drive?: string | string[] }>;
};

/**
 * Where a link that knows only a conversation's id lands: classic's /dashboard?c=<id> and a
 * Global Assistant notification (IMX-4.6). It opens the conversation in the Console. An id the
 * viewer cannot open, whatever the reason, opens the drive the link named, or Home. Like
 * /p/<page>, it is a way in: the address is replaced as soon as the conversation is found.
 */
export default async function ConversationLink({ params, searchParams }: Props): Promise<ReactNode> {
  const viewer = await getViewer();
  const [{ conversationId }, { drive }] = await Promise.all([params, searchParams]);
  const otherwise = typeof drive === 'string' && isPlainId(drive) ? `/${drive}` : '/';
  const conversation = await findOwnConversation(viewer.actor, conversationId);
  if (conversation === null) redirect(otherwise);
  const home = await getHomeDrive(viewer.userId);
  // The index gives such a viewer their Home drive.
  if (home === null) redirect('/');
  return (
    <OpenConversation
      key={conversationId}
      homeDriveId={home.id}
      conversationId={conversationId}
      agent={conversation.agent}
      otherwise={otherwise}
    />
  );
}
