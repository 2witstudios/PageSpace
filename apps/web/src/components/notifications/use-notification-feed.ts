'use client';

import { useEffect, useCallback } from 'react';
import { toast } from 'sonner';
import { useSWRConfig } from 'swr';
import { isConnectionRequest } from '@pagespace/lib/notifications/guards';
import { patch } from '@/lib/auth/auth-fetch';
import { connectionRefusal } from '@/lib/users/connection-refusal';
import { useNotificationStore } from '@/stores/useNotificationStore';
import { useSocketStore } from '@/stores/useSocketStore';
import type { StoredNotification } from '@/lib/notifications/notification-groups';

/** Every key the spine's SWR count and this feed read: revalidated after any change here. */
const isNotificationKey = (key: unknown): boolean => typeof key === 'string' && key.startsWith('/api/notifications');

/**
 * The vendored notification store, bound to one mounted surface (the bell's popover or the
 * page). It fetches on mount, listens to the socket while connected and releases the listeners
 * on unmount. Every change also revalidates the spine's unread count, so the bell's badge follows.
 */
export function useNotificationFeed() {
  const { mutate } = useSWRConfig();
  const notifications = useNotificationStore((state) => state.notifications);
  const isLoading = useNotificationStore((state) => state.isLoading);
  const fetchNotifications = useNotificationStore((state) => state.fetchNotifications);
  const handleMarkAllAsRead = useNotificationStore((state) => state.handleMarkAllAsRead);
  const handleDeleteNotification = useNotificationStore((state) => state.handleDeleteNotification);
  const updateNotification = useNotificationStore((state) => state.updateNotification);
  const initializeSocketListeners = useNotificationStore((state) => state.initializeSocketListeners);
  const cleanupSocketListeners = useNotificationStore((state) => state.cleanupSocketListeners);
  const connectionStatus = useSocketStore((state) => state.connectionStatus);

  const revalidateCount = useCallback(() => {
    void mutate(isNotificationKey);
  }, [mutate]);

  useEffect(() => {
    void fetchNotifications();
    if (connectionStatus === 'connected') initializeSocketListeners();
    return () => {
      cleanupSocketListeners();
    };
  }, [connectionStatus, fetchNotifications, initializeSocketListeners, cleanupSocketListeners]);

  const markAll = async () => {
    await handleMarkAllAsRead();
    revalidateCount();
  };

  const dismiss = async (id: string) => {
    await handleDeleteNotification(id);
    // The store logs a failed delete and keeps the row.
    if (useNotificationStore.getState().notifications.some((notification) => notification.id === id)) {
      toast.error('Failed to dismiss the notification. Please try again.');
    }
    revalidateCount();
  };

  const refresh = async () => {
    await fetchNotifications();
    revalidateCount();
  };

  /** Accept or decline a connection request; the row then reads Accepted or Declined. */
  const respond = async (notification: StoredNotification, action: 'accept' | 'reject') => {
    if (!isConnectionRequest(notification)) return;
    try {
      await patch(`/api/connections/${notification.metadata.connectionId}`, { action });
      updateNotification(notification.id, {
        isRead: true,
        metadata: {
          ...notification.metadata,
          actioned: true,
          actionedStatus: action === 'accept' ? 'accepted' : 'rejected',
        },
      });
      revalidateCount();
    } catch (error) {
      console.error(`Error ${action === 'accept' ? 'accepting' : 'declining'} connection:`, error);
      const refusal = connectionRefusal(error);
      toast.error(refusal ?? `Failed to ${action === 'accept' ? 'accept' : 'decline'} connection request. Please try again.`);
      if (refusal) await refresh();
    }
  };

  return {
    notifications,
    isLoading,
    markAll,
    dismiss,
    respond,
    refresh,
  };
}
