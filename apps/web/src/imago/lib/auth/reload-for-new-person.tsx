'use client';

import { createContext, useContext, useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';
import { namedPersonId, onPersonNamed, pageHasChangedHands, pageIsSomeoneElses, rememberPageViewer } from '@/lib/auth/session-end';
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
 * loaded for the new person stays, unless someone else used the same document before.
 */
export function ReloadForNewPerson({ viewerId, reload = reloadPage, children }: {
  viewerId: string;
  reload?: () => void;
  children?: ReactNode;
}) {
  // The first one: a refresh of the layout can name the new person while the page still holds what the first one typed.
  const [loadedFor] = useState(viewerId);
  // Read as it renders, and followed as a store: the page is gone in the same commit that would show it to someone else,
  // or never mounts. In an effect it would be too late: those of the page inside run first.
  const isSomeoneElses = useSyncExternalStore(onPersonNamed, () => pageIsSomeoneElses(loadedFor), () => false);
  const [then, setThen] = useState<'reload' | 'sign-in' | null>(null);
  const isLeaving = useRef(false);
  useEffect(() => {
    rememberPageViewer(loadedFor, useAuthStore.getState().user?.id ?? null);
    const leave = () => {
      isLeaving.current = true;
      setThen('reload');
    };
    // Compared with whom the page is for, not with whom the browser remembers: that can be the new person already.
    const compare = () => {
      // The stores are told first, then the person is written: load the page once that is done.
      queueMicrotask(() => {
        if (isLeaving.current) return;
        const named = namedPersonId();
        const isAnother = named !== null && named !== loadedFor;
        if (named === loadedFor) forgetReload();
        // It was loaded for the first person again: their page is not shown to the one signed in.
        if (isAnother && !mayReload(loadedFor, named)) setThen('sign-in');
        // Or it is the right person's, in a document where someone else had things open: signing in need not load a new one.
        else if (isAnother || pageHasChangedHands()) leave();
      });
    };
    compare();
    return onPersonNamed(compare);
  }, [loadedFor]);
  // Once nothing is shown any more, so nobody can go on using it, and nothing in it holds up the reload.
  useEffect(() => {
    if (then === 'reload') reload();
  }, [then, reload]);
  return (
    <PageViewer.Provider value={loadedFor}>
      {!isSomeoneElses ? children : then === 'sign-in' && <SignInAgain />}
    </PageViewer.Provider>
  );
}
