'use client';

import { useEffect } from 'react';
import { takeDesktopReturn } from '@/lib/auth/desktop-return';
import { isDesktopPlatform } from '@/lib/desktop-auth';
import { useAuthStore } from '@/stores/useAuthStore';

const loadInstead = (address: string): void => window.location.replace(address);

// Where the start addresses end: a drive's own page (/dashboard) and the Agents console (Coder's).
const STARTED = /^(\/d\/[^/]+|\/account\/agents)$/;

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
    if (!next || !STARTED.test(window.location.pathname)) return;
    if (next === `${window.location.pathname}${window.location.search}`) return;
    // The old session's end marked this app as having to sign in, and it just did. Left set, some
    // account screens would ask again.
    useAuthStore.getState().setAuthFailedPermanently(false);
    load(next);
  }, [accountId, load]);
  return null;
}
