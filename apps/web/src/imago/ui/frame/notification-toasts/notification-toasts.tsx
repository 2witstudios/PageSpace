'use client';

import { toast } from 'sonner';
import { NotificationToast } from '@/components/notifications/NotificationToast';
import { destinationOf, useOpenNotification } from '@/imago/lib/notifications/open-notification';
import { useSocketEvent } from '@/imago/realtime/realtime-provider';
import { useToastPreferences } from '@/imago/retained/hooks/useToastPreferences';
import { isShownNotification, type StoredNotification } from '@/imago/retained/lib/notifications/notification-groups';
import { usePathname } from '@/imago/routing/navigation';
import { isToastEligible } from '@/lib/notifications/toast-eligible-types';
import { stageFor } from '../stage/stage';

/** Longer than a status toast: there is a title and a message to read. */
const SHOWN_MS = 8000;

/**
 * Whether the viewer already has `href` open. A page has two addresses (/p/<page> and its
 * drive's), so pages and conversations compare by id. A link with a query points inside its
 * screen (one message of an agent's chat), which being on the screen does not show.
 */
export const isOnScreen = (href: string, pathname: string): boolean => {
  if (href.includes('?')) return false;
  if (href === pathname) return true;
  const target = stageFor(href).object;
  const open = stageFor(pathname).object;
  if (target?.kind === 'page' && open?.kind === 'page') return target.pageId === open.pageId;
  return target?.kind === 'conversation' && open?.kind === 'conversation' && target.conversationId === open.conversationId;
};

/**
 * A card for each notification that arrives, at the level chosen in Settings, Notifications
 * (IMX-4.13): clicking it marks it read and opens its screen. A later message in the same
 * conversation updates the same notification, and so the same card.
 */
export function NotificationToasts() {
  const open = useOpenNotification();
  const pathname = usePathname();
  const { level, isSaved } = useToastPreferences();

  // The socket, not the store: Imago fills the store only while the bell or its page is open.
  useSocketEvent('notification:new', (notification: StoredNotification) => {
    // Silent until the saved level is known, so someone who chose "off" never sees one.
    if (!isSaved || !isToastEligible(notification.type, level) || !isShownNotification(notification)) return;
    const destination = destinationOf(notification);
    if (destination?.kind === 'route' && isOnScreen(destination.href, pathname ?? '/')) return;

    toast.custom(
      (id) => (
        <NotificationToast
          notification={notification}
          onSelect={() => {
            toast.dismiss(id);
            open(notification);
          }}
          onDismiss={() => toast.dismiss(id)}
        />
      ),
      { id: notification.id, duration: SHOWN_MS },
    );
  });
  return null;
}
