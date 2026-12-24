'use client';

import { useEffect } from 'react';
import { getPlatformStorage } from '@/lib/auth/platform-storage';
import { sessionGuard } from '@/lib/auth/session-end';
import { useAuthStore } from '@/stores/useAuthStore';

/**
 * Resets the client on the sign-up page once the server says there is no session. The sign-in page first tries to renew
 * one; this page doesn't, on purpose: whoever signs up here may be someone else. The open tabs stay for the same person.
 */
export function useResetWithoutSession(): void {
  useEffect(() => {
    const request = new AbortController();
    const check = async () => {
      // Another browser tab may have signed in since this page loaded; the reset must not store an older state over it.
      await useAuthStore.persist?.rehydrate();
      const sameSession = sessionGuard();
      const storage = getPlatformStorage();
      const token = storage.usesBearer() ? (await storage.getStoredSession())?.sessionToken : null;
      // A plain fetch: fetchWithAuth would answer a refusal by refreshing the session or leaving for sign-in.
      const response = await fetch('/api/auth/me', {
        credentials: 'include',
        signal: request.signal,
        ...(token && { headers: { Authorization: `Bearer ${token}` } }),
      });
      if (response.status === 401 && !request.signal.aborted && sameSession()) useAuthStore.getState().endSession();
    };
    // Unanswered, nothing is known about the session, so nothing is reset.
    check().catch(() => undefined);
    return () => request.abort();
  }, []);
}
