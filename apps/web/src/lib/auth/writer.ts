import { useCallback } from 'react';
import { useAuthStore } from '@/stores/useAuthStore';
import { usePageViewerId } from '@/imago/lib/auth/reload-for-new-person';
import { writerGuard } from './session-end';

/**
 * Call the answer when text is written; what that answers says, as it is sent, whether the request still goes out as its
 * writer. The writer is whoever the page was loaded for, or in classic whoever the session named or the page showed.
 */
export function useWriterGuard(): () => () => boolean {
  const viewerId = usePageViewerId();
  return useCallback(() => writerGuard(viewerId, useAuthStore.getState().user?.id ?? null), [viewerId]);
}
