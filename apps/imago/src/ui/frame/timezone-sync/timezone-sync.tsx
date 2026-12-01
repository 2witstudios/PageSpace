'use client';

import { useEffect } from 'react';
import { put } from '@/retained/lib/auth/auth-fetch';
import { browserTimezone } from '@/retained/components/settings/AgentMessagesSection';

const STORAGE_KEY = 'pagespace:timezone-synced';

/**
 * Reports the browser's timezone on authenticated load of the Imago shell (SLP-2.4), once per
 * browser timezone in a tab (the shell only renders for a signed-in viewer). The server saves it when none is stored, or when it
 * changed and the stored one was not picked by hand in Settings.
 */
export function TimezoneSync() {
  useEffect(() => {
    const timezone = browserTimezone();
    if (!timezone) return;
    try {
      if (window.sessionStorage.getItem(STORAGE_KEY) === timezone) return;
    } catch {
      // Storage unavailable: report anyway.
    }
    put('/api/settings/timezone', { timezone, mode: 'sync' })
      .then(() => {
        try {
          window.sessionStorage.setItem(STORAGE_KEY, timezone);
        } catch {
          // The next load simply asks again.
        }
      })
      .catch(() => {
        // Not fatal: quiet hours fall back to the last saved timezone (or UTC); the next load retries.
      });
  }, []);
  return null;
}
