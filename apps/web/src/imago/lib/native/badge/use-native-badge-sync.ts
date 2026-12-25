'use client';

import { useEffect } from 'react';
import { deriveBadgeCount } from '@pagespace/lib/notifications/derive-badge-count';
import { useCapacitor } from '@/hooks/useCapacitor';
import { useAppStateRecovery } from '@/hooks/useAppStateRecovery';
import type { Platform } from '@/lib/capacitor-bridge';
import { useNotificationCountState } from '@/imago/ui/frame/rail/notification-count';

/**
 * Write the count to the app-icon badge. Best effort: a missing or broken plugin is a console
 * line, never a failure (Android launchers may ignore the write altogether).
 *
 * iOS only: Badge.set() itself requests a badge-only notification authorization, and iOS caps
 * the app's options forever at whatever the first request asked for. checkPermissions() reads
 * without prompting, so the badge is never written until the push flow's [.alert, .badge, .sound]
 * request has decided them (classic's useNativeBadgeSync, unchanged).
 */
async function projectNativeBadge(unreadCount: number, platform: Platform): Promise<void> {
  try {
    const { Badge } = await import('@capawesome/capacitor-badge');
    if (platform === 'ios') {
      const permissions = await Badge.checkPermissions();
      if (permissions.display !== 'granted') return;
    }
    await Badge.set({ count: deriveBadgeCount(unreadCount) });
  } catch (error) {
    console.error('[useNativeBadgeSync] Failed to project native badge:', error);
  }
}

/**
 * Classic's useNativeBadgeSync for Imago: the app-icon badge shows the bell's unread count (the
 * rail's /api/notifications?countOnly=true, refetched on every notification:new and reconnect),
 * on every platform whose badge capability is true. Nothing is written before the count first
 * loads, so a cold launch never zeroes a real badge. On resume the count is refetched and written
 * again, since a silent push may have set the badge to a stale value while the app was away.
 */
export function useNativeBadgeSync(): void {
  const { capabilities, platform, isReady } = useCapacitor();
  const canBadge = capabilities.badge;
  const { count, loaded, refresh } = useNotificationCountState();

  useEffect(() => {
    if (!isReady || !canBadge || !loaded) return;
    void projectNativeBadge(count, platform);
  }, [isReady, canBadge, loaded, count, platform]);

  useAppStateRecovery({
    onResume: async () => {
      const fresh = await refresh();
      if (fresh !== null) await projectNativeBadge(fresh, platform);
    },
    enabled: () => canBadge,
    minBackgroundTime: 0,
  });
}
