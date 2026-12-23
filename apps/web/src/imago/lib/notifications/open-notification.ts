'use client';

import { useCallback } from 'react';
import { useSWRConfig } from 'swr';
import { useRouter } from '@/imago/routing/navigation';
import { notificationHref, type StoredNotification } from '@/imago/retained/lib/notifications/notification-groups';
import { useNotificationStore } from '@/imago/retained/stores/useNotificationStore';
import { NOTIFICATION_COUNT } from '@/imago/ui/frame/rail/notification-count';
import { resolvePushDestination, type PushDestination } from '../native/push/push-destination';

/** The screen the bell opens for it, else (a connection request, say) the one a push tap does. */
export const destinationOf = (notification: StoredNotification): PushDestination | null => {
  const href = notificationHref(notification);
  if (href === null) return resolvePushDestination({ ...notification.metadata, type: notification.type });
  return { kind: 'route', href };
};

/** Marks a notification read, as the bell does, and opens its screen. */
export const useOpenNotification = (): ((notification: StoredNotification) => void) => {
  const router = useRouter();
  const { mutate } = useSWRConfig();
  const markRead = useNotificationStore((state) => state.handleNotificationRead);
  return useCallback((notification) => {
    const current = useNotificationStore.getState().notifications.find(({ id }) => id === notification.id);
    if (!current?.isRead) void markRead(notification.id).then(() => mutate(NOTIFICATION_COUNT));
    const destination = destinationOf(notification);
    if (destination === null) return;
    if (destination.kind === 'route') router.push(destination.href);
    else window.location.assign(destination.href);
  }, [markRead, mutate, router]);
};
