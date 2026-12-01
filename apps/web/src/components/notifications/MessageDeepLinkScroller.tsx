'use client';

import { useCallback } from 'react';
import { useSearchParams } from 'next/navigation';
import { useScrollToMessage } from '@/hooks/useScrollToMessage';

/**
 * Reads `?messageId=` (an AGENT_MESSAGE notification's deep link, SLP-2.1) on any dashboard
 * route, scrolls that chat message into view once it renders, and then drops the param so a
 * refresh does not jump back to it.
 */
export function MessageDeepLinkScroller() {
  const messageId = useSearchParams().get('messageId');
  const consume = useCallback(() => {
    const url = new URL(window.location.href);
    if (!url.searchParams.has('messageId')) return;
    url.searchParams.delete('messageId');
    window.history.replaceState({}, '', url.toString());
  }, []);
  useScrollToMessage(messageId, consume);
  return null;
}
