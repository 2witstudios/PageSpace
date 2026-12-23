'use client';

import { useEffect } from 'react';
import { takeDesktopReturn } from '@/lib/auth/desktop-return';
import { isDesktopPlatform } from '@/lib/desktop-auth';

const loadInstead = (address: string): void => window.location.replace(address);

/**
 * Goes on to the screen a desktop sign-in was for. The app comes back from the system browser at
 * its start address, and sign-in left that screen in the window's storage. A full load, because the
 * screen can be outside Imago (a consent page). Does nothing outside the desktop app.
 */
export function ReturnAfterSignIn({ accountId, load = loadInstead }: { readonly accountId: string; readonly load?: (address: string) => void }) {
  useEffect(() => {
    if (!isDesktopPlatform()) return;
    const next = takeDesktopReturn(accountId);
    if (next && next !== `${window.location.pathname}${window.location.search}`) load(next);
  }, [accountId, load]);
  return null;
}
