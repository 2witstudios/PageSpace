import { toast } from 'sonner';

import { openInImagoChat, uncoverStage } from '@/imago/retained-adapters/open-in-imago-chat';
import type { ClaimableFallback } from '@/components/agents/resolveNavigationTarget';
import type { SpawnRefusal } from '@/components/agents/spawn-refusal';

/**
 * Where a past conversation opens when no session can hold it (too many sessions, or it sits in
 * a session of a drive the viewer has left): an agent's on the agent's page, one of the viewer's
 * assistant chats in Imago's own chat, which needs only its ownership. Returns the address to go to, null when
 * there is none.
 *
 * Only a full QUOTA is worth interrupting for, since the viewer can end a session; any other
 * refusal still opens the conversation, so it says nothing.
 */
export function openWithoutSession(fallback: ClaimableFallback, refusal: SpawnRefusal): string | null {
  if (refusal.kind === 'quota') {
    toast.error('Opened without a session', { description: refusal.message });
  }
  // The address may be the one already open (a phone's drawer over that chat).
  if (fallback.kind !== 'unavailable') uncoverStage();
  switch (fallback.kind) {
    case 'page':
      return `/dashboard/${fallback.driveId}/${fallback.pageId}?conversationId=${encodeURIComponent(fallback.conversationId)}`;
    case 'imago':
      openInImagoChat({
        sessionId: null, conversationId: fallback.conversationId, agentId: fallback.agentId, driveId: fallback.driveId, isReadOnly: false,
      });
      return fallback.driveId ? `/dashboard/${fallback.driveId}` : '/dashboard';
    case 'unavailable':
      return null;
  }
}
