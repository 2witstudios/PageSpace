'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { IMAGO_BASE_PATH, imagoPathForClassic } from '@pagespace/lib/imago/imago-routes';
import { FullPageLink } from '@/components/auth/FullPageLink';
import { Button } from '@/components/ui/button';
import { restoreNavigationCookie } from '@/lib/auth/restore-navigation-cookie';

const signInPath = (destination: string): string => `/auth/signin?next=${encodeURIComponent(destination)}`;

const imagoDestination = (): string => {
  const { pathname, search, hash } = window.location;
  return `${imagoPathForClassic(pathname, search) ?? IMAGO_BASE_PATH}${hash}`;
};

/**
 * Loads the Imago screen for the classic address this is mounted at. Without a session cookie
 * (the desktop app, whose window can hold only a Bearer) it restores the cookie first, because
 * Imago reads only that. A session that is over goes to sign-in; one that could not be checked
 * (offline, a busy server) can be tried again.
 */
export function LeaveClassic({ hasSessionCookie }: { readonly hasSessionCookie: boolean }) {
  const started = useRef(false);
  const [stuck, setStuck] = useState(false);

  const leave = useCallback(async () => {
    setStuck(false);
    const destination = imagoDestination();
    const session = hasSessionCookie ? 'restored' : await restoreNavigationCookie();
    if (session === 'restored') window.location.replace(destination);
    else if (session === 'signed-out') window.location.replace(signInPath(destination));
    else setStuck(true);
  }, [hasSessionCookie]);

  useEffect(() => {
    if (started.current) return;
    started.current = true;
    void leave();
  }, [leave]);

  return (
    <div className="flex min-h-svh flex-col items-center justify-center gap-4 p-6 text-center text-sm">
      {stuck ? (
        <>
          <p role="alert">PageSpace could not be reached. Check your connection, then try again.</p>
          <div className="flex gap-2">
            <Button onClick={() => void leave()}>Try again</Button>
            <Button asChild variant="outline">
              <FullPageLink href={signInPath(imagoDestination())}>Sign in</FullPageLink>
            </Button>
          </div>
        </>
      ) : (
        <p role="status" className="text-muted-foreground">Opening PageSpace…</p>
      )}
    </div>
  );
}
