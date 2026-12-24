'use client';

import { useEffect } from 'react';
import { useRouter } from '@/imago/routing/navigation';
import { useSWRConfig } from 'swr';
import { useCapacitor } from '@/hooks/useCapacitor';
import { useNotificationStore } from '@/imago/retained/stores/useNotificationStore';
import { NOTIFICATION_COUNT } from '@/imago/ui/frame/rail/notification-count';
import { openDestination } from './open-destination';
import { resolvePushDestination } from './push-destination';

/** The native pushNotificationActionPerformed event, or its `push:action` on the window. */
type PushAction = { readonly notification?: { readonly data?: Record<string, unknown> } };

/**
 * Classic's PushActionHandler for Imago: a tap on a push marks its notification read (and
 * refetches the bell's count, which the app badge follows), then opens the Imago screen for it
 * (resolvePushDestination) instead of classic's /dashboard route. It needs no viewer, so the
 * not-found page mounts it too. The native tap is held until something listens.
 */
export function PushTapHandler() {
  const router = useRouter();
  const { mutate } = useSWRConfig();
  const { capabilities: { push }, isReady } = useCapacitor();
  const markRead = useNotificationStore((state) => state.handleNotificationRead);

  useEffect(() => {
    const onAction = (event: Event) => {
      const data = (event as CustomEvent<PushAction>).detail?.notification?.data ?? {};
      const notificationId = typeof data.notificationId === 'string' && data.notificationId.length > 0 ? data.notificationId : null;
      if (notificationId !== null) {
        void markRead(notificationId).then(() => mutate(NOTIFICATION_COUNT));
      }
      const destination = resolvePushDestination(data);
      if (destination !== null) openDestination(destination, router);
    };
    window.addEventListener('push:action', onAction);
    return () => window.removeEventListener('push:action', onAction);
  }, [router, mutate, markRead]);

  useEffect(() => {
    if (!isReady || !push) return;
    let mounted = true;
    let remove: (() => void) | undefined;
    const listen = async () => {
      try {
        const { PushNotifications } = await import('@capacitor/push-notifications');
        if (!mounted) return;
        const listener = await PushNotifications.addListener('pushNotificationActionPerformed', (detail) => {
          window.dispatchEvent(new CustomEvent('push:action', { detail }));
        });
        if (mounted) remove = () => void listener.remove();
        else void listener.remove();
      } catch {
        // Plugin unavailable: nothing to listen to.
      }
    };
    void listen();
    return () => {
      mounted = false;
      remove?.();
    };
  }, [isReady, push]);

  return null;
}
