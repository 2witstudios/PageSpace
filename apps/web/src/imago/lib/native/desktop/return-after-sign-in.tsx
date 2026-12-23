'use client';

import { useEffect } from 'react';
import { takeDesktopReturn } from '@/lib/auth/desktop-return';

const loadInstead = (address: string): void => window.location.replace(address);

/**
 * Goes on to the screen a desktop sign-in was for. The app comes back from the system browser at
 * its start address, and sign-in left that screen in the window's storage. A full load, because the
 * screen can be outside Imago (a consent page). Does nothing elsewhere.
 */
export function ReturnAfterSignIn({ load = loadInstead }: { readonly load?: (address: string) => void }) {
  useEffect(() => {
    const next = takeDesktopReturn();
    if (next && next !== `${window.location.pathname}${window.location.search}`) load(next);
  }, [load]);
  return null;
}
