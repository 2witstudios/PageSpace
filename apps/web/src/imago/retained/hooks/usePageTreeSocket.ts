import { useEffect, useCallback, useRef } from 'react';
import { usePageTree } from '@/hooks/usePageTree';
import { useSocket } from './useSocket';
import { PageEventPayload, PresencePageViewersPayload } from '@/imago/retained-adapters/ui-contracts';
import { usePresenceStore } from '@/imago/retained/stores/usePresenceStore';

/**
 * Enhanced version of usePageTree that listens for real-time page events
 * and automatically revalidates the tree when changes occur
 */
export function usePageTreeSocket(driveId?: string, trashView?: boolean) {
  const socket = useSocket();
  const socketId = socket?.id;
  const { 
    tree, 
    isLoading, 
    isError, 
    mutate, 
    updateNode, 
    fetchAndMergeChildren, 
    childLoadingMap, 
    invalidateTree 
  } = usePageTree(driveId, trashView);

  // Track the current drive to avoid unnecessary revalidations
  const currentDriveRef = useRef<string | undefined>(driveId);
  // Track which drive room the socket has joined so we can leave it on drive switch
  const joinedDriveIdRef = useRef<string | null>(null);
  // Track page IDs present in the current tree snapshot for safe granular updates.
  // If an incoming event targets a missing page, we must fall back to full revalidation.
  const treePageIdsRef = useRef<Set<string>>(new Set());
  
  // Debounced revalidation to handle rapid consecutive operations
  const revalidationTimeoutRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  useEffect(() => {
    const ids = new Set<string>();
    const stack = [...tree];

    while (stack.length > 0) {
      const node = stack.pop();
      if (!node) continue;

      ids.add(node.id);

      if (node.children?.length) {
        stack.push(...node.children);
      }
    }

    treePageIdsRef.current = ids;
  }, [tree]);
  
  const debouncedRevalidate = useCallback(() => {
    if (revalidationTimeoutRef.current) {
      clearTimeout(revalidationTimeoutRef.current);
    }
    
    revalidationTimeoutRef.current = setTimeout(() => {
      console.log('🌳 Executing debounced tree revalidation');
      invalidateTree();
    }, 100); // 100ms debounce
  }, [invalidateTree]);

  const handleContentUpdatedEvent = useCallback((eventData: PageEventPayload) => {
    // Skip tree updates for local writes from this exact socket.
    // This prevents update loops and extra paint while typing.
    if (eventData.socketId && socketId && eventData.socketId === socketId) {
      return;
    }

    if (!eventData.pageId) {
      debouncedRevalidate();
      return;
    }

    // Keep strict correctness for events without socket metadata
    // (e.g. server-side or tool-originated updates).
    if (!eventData.socketId) {
      debouncedRevalidate();
      return;
    }

    // If this page isn't in the local tree snapshot, updateNode would no-op.
    // Revalidate to prevent stale sidebar state.
    if (!treePageIdsRef.current.has(eventData.pageId)) {
      debouncedRevalidate();
      return;
    }

    const nodeUpdates: {
      title?: string;
      parentId?: string | null;
      hasChanges?: boolean;
    } = {};

    if (eventData.title !== undefined) {
      nodeUpdates.title = eventData.title;
    }
    if (eventData.parentId !== undefined) {
      nodeUpdates.parentId = eventData.parentId;
    }

    // Mark remote content changes immediately without full tree revalidation.
    nodeUpdates.hasChanges = true;

    updateNode(eventData.pageId, nodeUpdates);
  }, [socketId, updateNode, debouncedRevalidate]);

  // Handle page events
  const handlePageEvent = useCallback((eventData: PageEventPayload) => {
    if (eventData.driveId !== currentDriveRef.current) {
      return;
    }

    console.log(`🚀 SOCKET.IO EVENT: ${eventData.operation} for page "${eventData.title || eventData.pageId}" in drive ${eventData.driveId}`);

    if (eventData.operation === 'content-updated') {
      handleContentUpdatedEvent(eventData);
      return;
    }

    debouncedRevalidate();
  }, [debouncedRevalidate, handleContentUpdatedEvent]);

  // Handle presence viewer updates from the drive room
  const setPageViewers = usePresenceStore((state) => state.setPageViewers);
  const clearAllPresence = usePresenceStore((state) => state.clearAll);
  const handlePresenceUpdate = useCallback((data: PresencePageViewersPayload) => {
    setPageViewers(data.pageId, data.viewers);
  }, [setPageViewers]);

  // Set up Socket.IO listeners for the current drive
  useEffect(() => {
    currentDriveRef.current = driveId;

    if (!socket || !driveId) {
      return;
    }

    console.log('🌳 usePageTreeSocket: Setting up listeners for drive:', driveId);

    const joinDrive = () => {
      if (!socket.connected) return;
      if (joinedDriveIdRef.current && joinedDriveIdRef.current !== driveId) {
        socket.emit('leave_drive', joinedDriveIdRef.current);
        joinedDriveIdRef.current = null;
      }
      if (joinedDriveIdRef.current !== driveId) {
        socket.emit('join_drive', driveId);
        joinedDriveIdRef.current = driveId;
      }
    };

    joinDrive();
    socket.on('connect', joinDrive);

    // Listen for page events
    const events = ['page:created', 'page:updated', 'page:moved', 'page:trashed', 'page:restored', 'page:content-updated'];

    events.forEach(event => {
      socket.on(event, handlePageEvent);
    });

    // Listen for presence updates (who is viewing which pages in this drive)
    socket.on('presence:page_viewers', handlePresenceUpdate);

    // Clear stale presence data on socket disconnect (server won't deliver updates)
    // Also reset joinedDriveIdRef so the reconnect path re-emits join_drive.
    const handleDisconnect = () => {
      clearAllPresence();
      joinedDriveIdRef.current = null;
    };
    socket.on('disconnect', handleDisconnect);

    // Cleanup function
    return () => {
      console.log('🌳 usePageTreeSocket: Cleaning up listeners for drive:', driveId);

      socket.off('connect', joinDrive);

      // Note: We don't leave the drive on unmount because:
      // 1. Other hooks (useCalendarSocket, usePageContentSocket) may share the drive room
      // 2. Server cleans up room membership on disconnect
      // 3. Leaving prematurely could cause missed events for other components
      // Drive switches are handled above via joinedDriveIdRef.

      // Remove all event listeners
      events.forEach(event => {
        socket.off(event, handlePageEvent);
      });
      socket.off('presence:page_viewers', handlePresenceUpdate);
      socket.off('disconnect', handleDisconnect);

      // Clear stale presence from previous drive
      clearAllPresence();

      // Clear any pending debounced revalidation
      if (revalidationTimeoutRef.current) {
        clearTimeout(revalidationTimeoutRef.current);
        revalidationTimeoutRef.current = undefined;
      }
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [socketId, driveId, handlePageEvent, handlePresenceUpdate, clearAllPresence]); // socket intentionally omitted - only depends on ID for stability

  // Clean up timeout on unmount
  useEffect(() => {
    return () => {
      if (revalidationTimeoutRef.current) {
        clearTimeout(revalidationTimeoutRef.current);
      }
    };
  }, []);

  return {
    tree,
    isLoading,
    isError,
    mutate,
    updateNode,
    fetchAndMergeChildren,
    childLoadingMap,
    invalidateTree,
    // Additional properties for socket status
    isSocketConnected: !!socket?.connected,
    socketId: socketId || null,
  };
}
