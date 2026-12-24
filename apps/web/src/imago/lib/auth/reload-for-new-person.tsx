'use client';

import { useEffect } from 'react';
import { onPersonChange } from '@/lib/auth/session-end';
import { useAuthStore } from '@/stores/useAuthStore';

const reloadPage = () => window.location.reload();

/**
 * The shell is rendered for one viewer: their drives, and whatever they have open and typed. When the session turns out
 * to be someone else's, the page is loaded anew for them rather than emptied piece by piece. A page that was already
 * rendered for the new person stays.
 */
export function ReloadForNewPerson({ viewerId, reload = reloadPage }: { viewerId: string; reload?: () => void }) {
  useEffect(() => onPersonChange(() => {
    // The stores are told first, then the person is written: ask who it is once that is done.
    queueMicrotask(() => {
      const personId = useAuthStore.getState().user?.id;
      if (personId && personId !== viewerId) reload();
    });
  }), [viewerId, reload]);
  return null;
}
