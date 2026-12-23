'use client';

import { toast } from 'sonner';
import { useSocketEvent } from '@/imago/realtime/realtime-provider';
import { useToastPreferences } from '@/imago/retained/hooks/useToastPreferences';
import { isDesktopPlatform } from '@/lib/desktop-auth';
import { isShownNotification, type StoredNotification } from '@/imago/retained/lib/notifications/notification-groups';
import { isToastEligible } from '@/lib/notifications/toast-eligible-types';
import { useOpenNotification } from '@/imago/lib/notifications/open-notification';

function DesktopNotificationListener() {
  const open = useOpenNotification();
  const { level, isSaved } = useToastPreferences();

  // The socket, not the store: Imago fills the store only while the bell or its page is open.
  useSocketEvent('notification:new', (notification: StoredNotification) => {
    // Silent until the saved level is known, so someone who chose "off" never sees one.
    if (!isSaved || !isToastEligible(notification.type, level) || !isShownNotification(notification)) return;
    if (document.hasFocus()) return;
    if (typeof Notification === 'undefined' || Notification.permission !== 'granted') return;

    const banner = new Notification(notification.title, { body: notification.message, tag: notification.id });
    banner.onclick = () => {
      window.focus();
      banner.close();
      // The in-app card for the same notification has nothing left to say.
      toast.dismiss(notification.id);
      open(notification);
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
