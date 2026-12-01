'use client';

import { useEffect } from 'react';
import { useAuthStore } from '@/stores/useAuthStore';
import { put } from '@/lib/auth/auth-fetch';
import { browserTimezone, markTimezoneSynced, needsTimezoneSync } from '@/lib/timezone/browser-timezone-sync';

/**
 * Reports the browser's timezone once the session is confirmed (SLP-2.4). The server saves it when
 * none is stored, or when it changed and the stored one was not picked by hand in Settings.
 */
export function TimezoneSync() {
  const userId = useAuthStore((state) => state.user?.id ?? null);
  const isLoading = useAuthStore((state) => state.isLoading);

  useEffect(() => {
    if (!userId || isLoading || typeof window === 'undefined') return;
    const timezone = browserTimezone();
    if (!timezone || !needsTimezoneSync(window.sessionStorage, userId, timezone)) return;
    put('/api/settings/timezone', { timezone, mode: 'sync' })
      .then(() => markTimezoneSynced(window.sessionStorage, userId, timezone))
      .catch(() => {
        // Not fatal: quiet hours fall back to the last saved timezone (or UTC); the next load retries.
      });
  }, [userId, isLoading]);

  return null;
}
