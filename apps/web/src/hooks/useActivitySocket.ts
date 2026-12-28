import { useCallback, useEffect, useRef } from 'react';
import {
  DRIVE_ACTIVITY_ROOM,
  PAGE_ACTIVITY_ROOM,
  useDriveRoom,
  useRoom,
  useSocketEvent,
} from '@/imago/realtime/realtime-provider';
import type { ActivityEventPayload } from '@/imago/retained-adapters/ui-contracts';

export type ActivityContext = 'drive' | 'page';

interface UseActivitySocketOptions {
  context: ActivityContext;
  contextId: string | null;
  onActivityLogged: () => void;
  driveId?: string | null;
  pageId?: string | null;
}

/**
 * Hook that listens for activity events and triggers a callback when activities are logged.
 * Joins the appropriate activity room based on context and debounces rapid events.
 * A reconnect triggers it too: activity logged while the socket was down is never sent again.
 */
export function useActivitySocket({
  context,
  contextId,
  onActivityLogged,
  driveId,
  pageId,
}: UseActivitySocketOptions): void {
  const debounceRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  const onActivityLoggedRef = useRef(onActivityLogged);
  onActivityLoggedRef.current = onActivityLogged;

  const debouncedRefetch = useCallback(() => {
    clearTimeout(debounceRef.current);
    debounceRef.current = setTimeout(() => {
      onActivityLoggedRef.current();
    }, 300); // 300ms client-side debounce (server already debounces at 500ms)
  }, []);
  useEffect(() => () => clearTimeout(debounceRef.current), []);

  useRoom(context === 'drive' ? DRIVE_ACTIVITY_ROOM : PAGE_ACTIVITY_ROOM, contextId);
  useDriveRoom(driveId ?? null);

  useSocketEvent('connect', () => {
    if (contextId) debouncedRefetch();
  });

  // Validate payload context before refetching
  useSocketEvent('activity:logged', (payload: ActivityEventPayload) => {
    if (!contextId || (context === 'drive' ? payload.driveId : payload.pageId) !== contextId) return;
    debouncedRefetch();
  });

  // Page-level events via the drive room are a reliable secondary trigger.
  // page:content-updated fires synchronously after applyPageMutation commits, so by the
  // time the client receives it the activity record is already queryable.
  const handlePageEvent = (event: { pageId?: string }) => {
    if (!driveId) return;
    // In page context, only react to events for this specific page
    if (pageId && event.pageId && event.pageId !== pageId) return;
    debouncedRefetch();
  };
  useSocketEvent('page:content-updated', handlePageEvent);
  useSocketEvent('page:updated', handlePageEvent);
}
