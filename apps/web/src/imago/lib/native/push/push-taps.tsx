'use client';

import { useEffect } from 'react';
import { useRouter } from '@/imago/routing/navigation';
import { useSWRConfig } from 'swr';
import { useNotificationStore } from '@/imago/retained/stores/useNotificationStore';
import { NOTIFICATION_COUNT } from '@/imago/ui/frame/rail/notification-count';
import { resolvePushDestination } from './push-destination';

/** What usePushNotifications re-dispatches from the native pushNotificationActionPerformed. */
type PushAction = { readonly notification?: { readonly data?: Record<string, unknown> } };

/**
 * Classic's PushActionHandler for Imago: a tap on a push marks its notification read (and
 * refetches the bell's count, which the app badge follows), then opens the Imago screen for it
 * (resolvePushDestination) instead of classic's /dashboard route.
 */
export function PushTapHandler() {
  const router = useRouter();
  const { mutate } = useSWRConfig();
  const markRead = useNotificationStore((state) => state.handleNotificationRead);

  useEffect(() => {
    const onAction = (event: Event) => {
      const data = (event as CustomEvent<PushAction>).detail?.notification?.data ?? {};
      const notificationId = typeof data.notificationId === 'string' && data.notificationId.length > 0 ? data.notificationId : null;
      if (notificationId !== null) {
        void markRead(notificationId).then(() => mutate(NOTIFICATION_COUNT));
      }
      const destination = resolvePushDestination(data);
      if (destination === null) return;
      if (destination.kind === 'route') router.push(destination.href);
      else window.location.assign(destination.href);
    };
    window.addEventListener('push:action', onAction);
    return () => window.removeEventListener('push:action', onAction);
  }, [router, mutate, markRead]);

  return null;
}
