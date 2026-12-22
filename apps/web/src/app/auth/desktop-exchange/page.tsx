'use client';

import { useEffect, useRef, useState } from 'react';
import { AuthLayout } from '@/components/auth/AuthLayout';
import { AuthProgressStatus } from '@/components/auth/AuthProgressStatus';
import { FullPageLink } from '@/components/auth/FullPageLink';
import { authPrimaryClass } from '@/components/auth/auth-v3-styles';
import { Button } from '@/components/ui/button';
import { desktopExchangeDeepLink, parseDesktopExchange } from '@/lib/auth/desktop-exchange';
import { authHomePath } from '@/lib/imago/auth-home';
import { cn } from '@/lib/utils';

/**
 * Hands a finished magic-link sign-in to the desktop app that asked for it. This browser is
 * signed in too (the verify route set its cookie), so it can also carry on here.
 */
export default function DesktopExchangePage() {
  const [next, setNext] = useState(authHomePath);
  const started = useRef(false);

  useEffect(() => {
    if (started.current) return;
    started.current = true;
    const exchange = parseDesktopExchange(window.location.search);
    setNext(exchange.next);
    if (!exchange.code) return;
    // The code is single-use: keep it out of the address bar and the history.
    window.history.replaceState(null, '', window.location.pathname);
    void desktopExchangeDeepLink(exchange.code).then((deepLink) => {
      window.location.href = deepLink;
    });
  }, []);

  return (
    <AuthLayout>
      <AuthProgressStatus
        kind="done"
        title="You’re signed in"
        lines={['Return to the PageSpace desktop app. You can close this window.']}
        action={
          <Button asChild className={cn('w-full', authPrimaryClass())}>
            <FullPageLink href={next}>Continue in this browser</FullPageLink>
          </Button>
        }
      />
    </AuthLayout>
  );
}
