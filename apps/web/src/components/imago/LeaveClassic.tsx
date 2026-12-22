'use client';

import { useEffect, useRef } from 'react';
import { IMAGO_BASE_PATH, imagoPathForClassic } from '@pagespace/lib/imago/imago-routes';
import { refreshAuthSession } from '@/lib/auth/auth-fetch';

/**
 * Loads the Imago screen for the classic address this is mounted at. Without a session cookie
 * (the desktop app, which signs in with its Bearer) it first refreshes the session, which writes
 * the cookie, because Imago reads only that; when it can't, the person signs in and lands there.
 */
export function LeaveClassic({ hasSessionCookie }: { readonly hasSessionCookie: boolean }) {
  const started = useRef(false);

  useEffect(() => {
    if (started.current) return;
    started.current = true;
    const { pathname, search } = window.location;
    const destination = imagoPathForClassic(pathname, search) ?? IMAGO_BASE_PATH;
    const leave = async () => {
      const signedIn = hasSessionCookie
        || (await refreshAuthSession({ allowSignOut: false }).then(({ success }) => success, () => false));
      window.location.replace(signedIn ? destination : `/auth/signin?next=${encodeURIComponent(destination)}`);
    };
    void leave();
  }, [hasSessionCookie]);

  return null;
}
