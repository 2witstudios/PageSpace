'use client';

import { useEffect } from 'react';
import { takeDesktopReturn } from '@/lib/auth/desktop-return';
import { isDesktopPlatform } from '@/lib/desktop-auth';
import { useAuthStore } from '@/stores/useAuthStore';

const loadInstead = (address: string): void => window.location.replace(address);

// Where the start addresses end up: Home's own page (/dashboard), and its Agents console (/dashboard/agents, Coder's).
const STARTED = /^\/d\/[^/]+(\/agents)?$/;

/** An address without the `auth=success` a sign-in adds, which Coder's start address keeps. */
const withoutAuth = (address: string): string => {
  const { pathname, searchParams } = new URL(address, window.location.origin);
  searchParams.delete('auth');
  return `${pathname}?${searchParams}`;
};

/**
 * Goes on to the screen a desktop sign-in was for. The app comes back from the system browser at
 * its start address, and sign-in left that screen in the window's storage. A full load, because the
 * screen can be outside Imago (a consent page). Someone who has since opened a screen of their own
 * stays there. Does nothing outside the desktop app.
 */
export function ReturnAfterSignIn({ accountId, load = loadInstead }: { readonly accountId: string; readonly load?: (address: string) => void }) {
  useEffect(() => {
    if (!isDesktopPlatform()) return;
    const next = takeDesktopReturn(accountId);
    const { authFailedPermanently, setAuthFailedPermanently, loadSession } = useAuthStore.getState();
    // The old session's end marked this app as having to sign in, and the server has just let it in.
    // Left set, some account screens would ask again.
    if (authFailedPermanently) setAuthFailedPermanently(false);
    // Already there, also when it was asked for without the scope the start address adds.
    const { pathname, search } = window.location;
    const there = next === pathname || (next !== null && withoutAuth(next) === withoutAuth(`${pathname}${search}`));
    if (next && !there && STARTED.test(pathname)) load(next);
    else if (authFailedPermanently) void loadSession(true);
  }, [accountId, load]);
  return null;
}
