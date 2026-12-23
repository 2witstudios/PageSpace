'use client';

import { useCallback } from 'react';
import { useSWRConfig } from 'swr';
import { useRouter } from '@/imago/routing/navigation';
import { notificationDestination, type StoredNotification } from '@/imago/retained/lib/notifications/notification-groups';
import { useNotificationStore } from '@/imago/retained/stores/useNotificationStore';
import { NOTIFICATION_COUNT } from '@/imago/ui/frame/rail/notification-count';
import { openDestination } from '../native/push/open-destination';

/**
 * Marks a notification read and opens its screen: the one way in from the bell, the notifications
 * page, a pop-up card and a desktop banner. Answers whether there was anything to open.
 */
export const useOpenNotification = (): ((notification: StoredNotification) => boolean) => {
  const router = useRouter();
  const { mutate } = useSWRConfig();
  const markRead = useNotificationStore((state) => state.handleNotificationRead);
  return useCallback((notification) => {
    const current = useNotificationStore.getState().notifications.find(({ id }) => id === notification.id) ?? notification;
    const read = current.isRead ? Promise.resolve() : markRead(notification.id).then(() => void mutate(NOTIFICATION_COUNT));
    const destination = notificationDestination(notification);
    if (destination === null) return false;
    // A page outside Imago replaces this document, which would drop a request still on its way.
    if (destination.kind === 'page') void read.then(() => openDestination(destination, router));
    else openDestination(destination, router);
    return true;
  }, [markRead, mutate, router]);
};
