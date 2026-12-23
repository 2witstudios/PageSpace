'use client';

import { useRouter } from '@/imago/routing/navigation';
import { useSWRConfig } from 'swr';
import { useSocketEvent } from '@/imago/realtime/realtime-provider';
import { useToastPreferences } from '@/imago/retained/hooks/useToastPreferences';
import { isDesktopPlatform } from '@/lib/desktop-auth';
import { notificationDestination, type StoredNotification } from '@/imago/retained/lib/notifications/notification-groups';
import { isToastEligible } from '@/lib/notifications/toast-eligible-types';
import { useNotificationStore } from '@/imago/retained/stores/useNotificationStore';
import { NOTIFICATION_COUNT } from '@/imago/ui/frame/rail/notification-count';
import { openDestination } from '../push/open-destination';
import { resolvePushDestination, type PushDestination } from '../push/push-destination';

/** The screen the bell opens for it, else (a connection request, say) the one a push tap does. */
const destinationOf = (notification: StoredNotification): PushDestination | null =>
  notificationDestination(notification) ?? resolvePushDestination({ ...notification.metadata, type: notification.type });

function DesktopNotificationListener() {
  const router = useRouter();
  const { mutate } = useSWRConfig();
  const { level, isSaved } = useToastPreferences();
  const markRead = useNotificationStore((state) => state.handleNotificationRead);

  // The socket, not the store: Imago fills the store only while the bell or its page is open.
  useSocketEvent('notification:new', (notification: StoredNotification) => {
    // Silent until the saved level is known, so someone who chose "off" never sees one.
    if (!isSaved || !isToastEligible(notification.type, level)) return;
    if (document.hasFocus()) return;
    if (typeof Notification === 'undefined' || Notification.permission !== 'granted') return;

    const banner = new Notification(notification.title, { body: notification.message, tag: notification.id });
    banner.onclick = () => {
      window.focus();
      banner.close();
      const current = useNotificationStore.getState().notifications.find(({ id }) => id === notification.id);
      if (!current?.isRead) void markRead(notification.id).then(() => mutate(NOTIFICATION_COUNT));
      const destination = destinationOf(notification);
      if (destination !== null) openDestination(destination, router);
    };
  });
  return null;
}

/**
 * Classic's useDesktopNotifications for Imago: in the desktop app, a notification that arrives
 * while the window is unfocused raises a native banner that opens the matching Imago screen.
 */
export function DesktopNotifications() {
  return isDesktopPlatform() ? <DesktopNotificationListener /> : null;
}
