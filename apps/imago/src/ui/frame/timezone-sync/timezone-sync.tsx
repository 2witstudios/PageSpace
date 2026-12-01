'use client';

import { useEffect } from 'react';
import { put } from '@/retained/lib/auth/auth-fetch';
import { browserTimezone } from '@/retained/components/settings/AgentMessagesSection';

const storageKey = (userId: string) => `pagespace:timezone-synced:${userId}`;

/**
 * Reports the browser's timezone on authenticated load of the Imago shell (SLP-2.4), once per
 * viewer and browser timezone in a tab. The server saves it when none is stored, or when it
 * changed and the stored one was not picked by hand in Settings.
 */
export function TimezoneSync({ userId }: { readonly userId: string }) {
  useEffect(() => {
    const timezone = browserTimezone();
    if (!timezone) return;
    try {
      if (window.sessionStorage.getItem(storageKey(userId)) === timezone) return;
    } catch {
      // Storage unavailable: report anyway.
    }
    put('/api/settings/timezone', { timezone, mode: 'sync' })
      .then(() => {
        try {
          window.sessionStorage.setItem(storageKey(userId), timezone);
        } catch {
          // The next load simply asks again.
        }
      })
      .catch(() => {
        // Not fatal: quiet hours fall back to the last saved timezone (or UTC); the next load retries.
      });
  }, [userId]);
  return null;
}
