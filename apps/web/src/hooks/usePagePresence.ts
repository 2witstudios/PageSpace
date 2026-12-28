import { useAuth } from '@/hooks/useAuth';
import { PAGE_PRESENCE, useRoom } from '@/imago/realtime/realtime-provider';

/**
 * Hook that manages page presence - announces when the current user
 * is viewing a page by emitting join/leave events via Socket.IO.
 *
 * Place this in the component that renders when a user is actively viewing a page
 * (e.g., the content header or page view). When the component unmounts (user
 * navigates away), it automatically announces departure. Realtime drops a viewer
 * whose socket disconnects, so useRoom announces them again on every reconnect.
 *
 * Note: Viewer state updates are handled by usePageTreeSocket which listens
 * for presence:page_viewers events on the drive room and updates usePresenceStore.
 *
 * @param pageId - The page being viewed
 */
export function usePagePresence(pageId: string | null | undefined) {
  const { user } = useAuth();
  useRoom(PAGE_PRESENCE, user?.id && pageId ? pageId : null);
}
