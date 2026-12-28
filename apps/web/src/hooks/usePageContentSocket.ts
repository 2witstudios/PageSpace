/**
 * usePageContentSocket - Subscribe to page content updates via Socket.IO
 *
 * This hook ensures page views receive real-time content updates even when
 * the page is in a different drive than the one displayed in the page tree.
 *
 * Problem it solves:
 * - Page events are broadcast per-drive: `drive:${driveId}`
 * - The page tree only subscribes to the currently-viewed drive
 * - If a user views a page from Drive B while the tree shows Drive A,
 *   content updates won't be received
 *
 * Solution:
 * - Page views independently join their page's drive room
 * - Server validates membership via getUserDriveAccess() - tenant isolation preserved
 * - This is SEPARATE from usePageTreeSocket which handles tree updates
 */

import { useDriveRoom, useSocketEvent, useSocketId, useSocketReconnected } from '@/imago/realtime/realtime-provider';
import type { PageEventPayload } from '@/imago/retained-adapters/ui-contracts';

export interface UsePageContentSocketOptions {
  /**
   * Called when this page's content was updated, and after every reconnect: an update sent
   * while the socket was down is never sent again. It must not replace unsaved text
   * (useDocument's updateContentFromServer does not).
   */
  onContentUpdated: () => void;
  /** Whether to listen for updates (defaults to true) */
  enabled?: boolean;
}

/**
 * Hook to subscribe to a page's drive room for content updates. Like every listener in a drive
 * room it never leaves it: the tree, the calendar and the access guard share it (see useDriveRoom).
 *
 * @param pageId - The page ID to listen for updates
 * @param driveId - The drive ID to join (for receiving events)
 * @param options - Configuration options including the update callback
 */
export function usePageContentSocket(
  pageId: string | undefined,
  driveId: string | undefined,
  { onContentUpdated, enabled = true }: UsePageContentSocketOptions
): void {
  const active = enabled && !!pageId && !!driveId;
  const ownSocketId = useSocketId();

  useDriveRoom(active ? driveId : null);

  useSocketReconnected(() => {
    if (active) onContentUpdated();
  });

  useSocketEvent('page:content-updated', (eventData: PageEventPayload) => {
    if (!active || eventData.pageId !== pageId) return;
    // Skip events from this socket to prevent loops
    if (eventData.socketId && eventData.socketId === ownSocketId()) return;
    onContentUpdated();
  });
}
