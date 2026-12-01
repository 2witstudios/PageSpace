'use client';

import { useEffect } from 'react';
import { useRouter } from 'next/navigation';
import { useNotificationStore } from '@/stores/useNotificationStore';
import { resolvePushDestination } from '@/lib/notifications/resolve-push-destination';

interface PushNotificationSchema {
  title?: string;
  body?: string;
  id: string;
  data: Record<string, unknown>;
}

interface ActionPerformed {
  actionId: string;
  notification: PushNotificationSchema;
}

export function PushActionHandler() {
  const router = useRouter();
  const handleNotificationRead = useNotificationStore((s) => s.handleNotificationRead);

  useEffect(() => {
    const onAction = (event: Event) => {
      const detail = (event as CustomEvent<ActionPerformed>).detail;
      const data = detail?.notification?.data ?? {};

      const notificationId = typeof data.notificationId === 'string' && data.notificationId.length > 0 ? data.notificationId : undefined;
      if (notificationId) {
        void handleNotificationRead(notificationId);
      }

      const destination = resolvePushDestination(data);
      if (destination) {
        router.push(destination);
      }
    };

    window.addEventListener('push:action', onAction as EventListener);
    return () => window.removeEventListener('push:action', onAction as EventListener);
  }, [router, handleNotificationRead]);

  return null;
}
