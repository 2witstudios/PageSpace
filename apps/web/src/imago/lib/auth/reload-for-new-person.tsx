'use client';

import { createContext, useContext, useEffect, useState, type ReactNode } from 'react';
import { onPersonChange, rememberPerson } from '@/lib/auth/session-end';
import { useAuthStore } from '@/stores/useAuthStore';

const reloadPage = () => window.location.reload();

const PageViewer = createContext<string | null>(null);

/**
 * Who this page was loaded for: what is open and typed here is theirs, whoever the auth store names. That store can
 * still hold the person before until the session is asked. Null outside the shell.
 */
export const usePageViewerId = (): string | null => useContext(PageViewer);

/**
 * The shell is rendered for one viewer: their drives, and whatever they have open and typed. When the session turns out
 * to be someone else's, the page is loaded anew for them rather than emptied piece by piece. A page that was already
 * loaded for the new person stays.
 */
export function ReloadForNewPerson({ viewerId, reload = reloadPage, children }: {
  viewerId: string;
  reload?: () => void;
  children?: ReactNode;
}) {
  // The first one: a refresh of the layout can name the new person while the page still holds what the first one typed.
  const [loadedFor] = useState(viewerId);
  // When nothing here remembers anyone, whoever the session names first is still compared with whom the page is for.
  useEffect(() => rememberPerson(useAuthStore.getState().user?.id ?? loadedFor), [loadedFor]);
  useEffect(() => onPersonChange(() => {
    // The stores are told first, then the person is written: ask who it is once that is done.
    queueMicrotask(() => {
      const personId = useAuthStore.getState().user?.id;
      if (personId && personId !== loadedFor) reload();
    });
  }), [loadedFor, reload]);
  return <PageViewer.Provider value={loadedFor}>{children}</PageViewer.Provider>;
}
