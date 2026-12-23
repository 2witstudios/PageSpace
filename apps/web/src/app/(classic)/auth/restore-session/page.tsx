'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { imagoPathAt } from '@pagespace/lib/imago/imago-routes';
import { AuthLayout } from '@/components/auth/AuthLayout';
import { AuthProgressStatus } from '@/components/auth/AuthProgressStatus';
import { FullPageLink } from '@/components/auth/FullPageLink';
import { authPrimaryClass } from '@/components/auth/auth-v3-styles';
import { Button } from '@/components/ui/button';
import { restoreNavigationCookie } from '@/lib/auth/restore-navigation-cookie';
import { authHomePath } from '@/lib/imago/auth-home';
import { claimForcedLoad } from '@/lib/imago/land-signed-in';
import { cn } from '@/lib/utils';

const signInPath = (destination: string): string => `/auth/signin?next=${encodeURIComponent(destination)}`;

/** The screen this page stands in for: middleware renders it in place, so the address is still the screen's. */
const destination = (): string => {
  const { pathname, search, hash } = window.location;
  return imagoPathAt(pathname) === null ? authHomePath() : `${pathname}${search}${hash}`;
};

const load = (address: string): void => {
  const { pathname, search, hash } = window.location;
  // Replacing an address by itself only scrolls when it has a fragment.
  if (address === `${pathname}${search}${hash}`) window.location.reload();
  else window.location.replace(address);
};

/**
 * A desktop window can hold a session (a Bearer in the app's main process) without its cookie,
 * and Imago's pages read only the cookie. Middleware shows this in place of the screen such a
 * window asked for: it puts the cookie back and loads the screen. A session that is over goes to
 * sign-in; one that could not be checked (offline, a busy server), or a cookie that did not
 * stick, can be tried again, so it never loops.
 */
export default function RestoreSessionPage() {
  const [stuck, setStuck] = useState(false);
  const started = useRef(false);

  const restore = useCallback(async () => {
    setStuck(false);
    const session = await restoreNavigationCookie();
    const address = destination();
    if (session === 'signed-out') return window.location.replace(signInPath(address));
    if (session === 'restored' && claimForcedLoad(address.split('#', 1)[0])) return load(address);
    setStuck(true);
  }, []);

  useEffect(() => {
    if (started.current) return;
    started.current = true;
    void restore();
  }, [restore]);

  return (
    <AuthLayout>
      <AuthProgressStatus
        kind={stuck ? 'failed' : 'running'}
        title={stuck ? 'PageSpace could not be opened' : 'Opening PageSpace…'}
        lines={stuck ? ['Check your connection, then try again.'] : []}
        action={stuck ? (
          <div className="flex w-full flex-col gap-2">
            <Button onClick={() => void restore()} className={cn('w-full', authPrimaryClass())}>Try again</Button>
            <Button asChild variant="outline" className="w-full">
              <FullPageLink href={signInPath(destination())}>Sign in</FullPageLink>
            </Button>
          </div>
        ) : undefined}
      />
    </AuthLayout>
  );
}
