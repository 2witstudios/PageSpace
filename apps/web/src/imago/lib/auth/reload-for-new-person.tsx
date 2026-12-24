'use client';

import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from 'react';
import { namedPersonId, onPersonNamed, rememberPageViewer } from '@/lib/auth/session-end';
import { useAuthStore } from '@/stores/useAuthStore';
import { SignInAgain } from './sign-in-again';

const reloadPage = () => window.location.reload();

const RELOADED_KEY = 'ps-reloaded-for';

/**
 * Whether to load the page for `named`, asked once per pair in a row: the server can keep rendering it for `loadedFor`,
 * as it knows people by their cookie and the desktop app asks with its own token.
 */
const mayReload = (loadedFor: string, named: string): boolean => {
  const pair = `${loadedFor}>${named}`;
  try {
    if (window.sessionStorage.getItem(RELOADED_KEY) === pair) return false;
    window.sessionStorage.setItem(RELOADED_KEY, pair);
  } catch {
    // Storage can be blocked. The wrong person's page is worse than one more load.
  }
  return true;
};
const forgetReload = (): void => {
  try {
    window.sessionStorage.removeItem(RELOADED_KEY);
  } catch {
    // Nothing was kept then.
  }
};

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
  const [isSomeoneElses, setIsSomeoneElses] = useState(false);
  const isReloading = useRef(false);
  useEffect(() => {
    rememberPageViewer(loadedFor, useAuthStore.getState().user?.id ?? null);
    // Compared with whom the page is for, not with whom the browser remembers: that can be the new person already.
    const compare = () => {
      // The stores are told first, then the person is written: load the page once that is done.
      queueMicrotask(() => {
        const named = namedPersonId();
        if (!named || isReloading.current) return;
        setIsSomeoneElses(false);
        if (named === loadedFor) forgetReload();
        else if (mayReload(loadedFor, named)) {
          isReloading.current = true;
          reload();
        }
        // It was loaded for the first person again: their page is not shown to the one signed in.
        else setIsSomeoneElses(true);
      });
    };
    compare();
    return onPersonNamed(compare);
  }, [loadedFor, reload]);
  return <PageViewer.Provider value={loadedFor}>{isSomeoneElses ? <SignInAgain /> : children}</PageViewer.Provider>;
}
