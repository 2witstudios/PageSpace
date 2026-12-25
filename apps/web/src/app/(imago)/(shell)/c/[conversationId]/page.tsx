import type { ReactNode } from 'react';
import { isPlainId } from '@pagespace/lib/imago/imago-routes';
import { provisionHomeDriveIfNeeded } from '@pagespace/lib/onboarding/home-drive';
import { getHomeDrive } from '@pagespace/lib/services/drive-service';
import { getViewer } from '@/imago/lib/auth/get-viewer';
import { keepSignInMarker } from '@/imago/lib/auth/sign-in-marker';
import { findOwnConversation } from '@/imago/lib/own-conversation';
import { redirect } from '@/imago/routing/redirect';
import { LoadInFull } from '@/imago/ui/tools/agents/load-in-full';
import { OpenConversation } from '@/imago/ui/tools/agents/open-conversation';

type Props = {
  readonly params: Promise<{ conversationId: string }>;
  readonly searchParams: Promise<{ drive?: string | string[]; messageId?: string | string[]; auth?: string | string[] }>;
};

/**
 * Where a link that knows only a conversation's id lands: classic's /dashboard?c=<id> and a
 * notification from the person's assistant (IMX-4.6). It opens the conversation in the Console. An id the
 * viewer cannot open, whatever the reason, opens the drive the link named, or Home. Like
 * /p/<page>, it is a way in: the address is replaced as soon as the conversation is found.
 */
export default async function ConversationLink({ params, searchParams }: Props): Promise<ReactNode> {
  const viewer = await getViewer();
  const [{ conversationId }, query] = await Promise.all([params, searchParams]);
  const { drive } = query;
  const messageId = typeof query.messageId === 'string' && isPlainId(query.messageId) ? query.messageId : null;
  const otherwise = typeof drive === 'string' && isPlainId(drive) ? `/${drive}` : '/';
  const conversation = await findOwnConversation(viewer.actor, conversationId);
  if (conversation === null) redirect(keepSignInMarker(otherwise, query));
  const home = await getHomeDrive(viewer.userId);
  if (home === null) {
    // No Home yet: give it here, as /d does, then load the address again in full. The shell
    // around this page was drawn without a Home, and a redirect followed inside Imago keeps it.
    await provisionHomeDriveIfNeeded(viewer.userId);
    const kept = [otherwise === '/' ? '' : `drive=${drive}`, messageId === null ? '' : `messageId=${messageId}`].filter(Boolean).join('&');
    return <LoadInFull address={`/c/${encodeURIComponent(conversationId)}${kept ? `?${kept}` : ''}`} />;
  }
  return (
    <OpenConversation
      key={conversationId}
      homeDriveId={home.id}
      conversationId={conversationId}
      agent={conversation.agent}
      messageId={messageId}
      otherwise={otherwise}
    />
  );
}
