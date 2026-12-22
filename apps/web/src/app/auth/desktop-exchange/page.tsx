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
  const [handingOff, setHandingOff] = useState<boolean | null>(null);
  const started = useRef(false);

  useEffect(() => {
    if (started.current) return;
    started.current = true;
    const exchange = parseDesktopExchange(window.location.search);
    setNext(exchange.next);
    setHandingOff(exchange.code !== null);
    if (!exchange.code) return;
    // The code is single-use: keep it out of the address bar and the history.
    window.history.replaceState(null, '', window.location.pathname);
    void desktopExchangeDeepLink(exchange.code).then((deepLink) => {
      window.location.href = deepLink;
    });
  }, []);

  // Unknown until the address is read. Without a code (a reload, a bookmark) nothing here says
  // whether this browser is signed in, so the page doesn't claim it is.
  if (handingOff === null) return <AuthLayout>{null}</AuthLayout>;
  return (
    <AuthLayout>
      <AuthProgressStatus
        kind={handingOff ? 'done' : 'notice'}
        title={handingOff ? 'You’re signed in' : 'Nothing to finish here'}
        lines={[
          handingOff
            ? 'Return to the PageSpace desktop app. You can close this window.'
            : 'This page finishes a sign-in from the PageSpace desktop app. If the app is still waiting, ask it for a new link.',
        ]}
        action={
          <Button asChild className={cn('w-full', authPrimaryClass())}>
            <FullPageLink href={next}>Continue in this browser</FullPageLink>
          </Button>
        }
      />
    </AuthLayout>
  );
}
