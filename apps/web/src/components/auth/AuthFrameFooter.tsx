'use client';

import { useEffect, useState } from 'react';
import { MarketingLink } from '@/components/ui/MarketingLink';
import { useCapacitor } from '@/hooks/useCapacitor';
import { isOnPrem } from '@/lib/deployment-mode';
import { isDesktopPlatform } from '@/lib/desktop-auth';
import { useConsentStore } from '@/stores/useConsentStore';

const APP_STORE_URL = 'https://apps.apple.com/app/pagespace/id6758412300';
/** Absolute, because a tenant's own host has no marketing site to serve /downloads. */
const DESKTOP_DOWNLOADS_URL = 'https://pagespace.ai/downloads';

const ITEM = 'rounded-sm hover:text-foreground hover:underline underline-offset-2';
/** The download links sit inside a phrase, so they carry their underline. */
const INLINE = 'rounded-sm underline underline-offset-2 hover:text-foreground';

/**
 * The site links under the v3 card. On-prem has no marketing site behind them, so it shows none.
 * The native apps never show the cookie banner (ConsentProvider) and are already the download, so
 * they keep only Terms and Privacy. The desktop app does show the banner, and offers only the iPhone.
 */
export function AuthFrameFooter() {
  const reopenBanner = useConsentStore((s) => s.reopenBanner);
  const { isNative } = useCapacitor();
  // Read after mount: the desktop bridge is a `window` fact the server does not have.
  const [isDesktopApp, setIsDesktopApp] = useState(false);
  useEffect(() => setIsDesktopApp(isDesktopPlatform()), []);
  if (isOnPrem()) return null;

  return (
    <footer className="mt-6 flex shrink-0 flex-wrap items-center justify-center gap-x-[18px] gap-y-2 text-xs text-muted-foreground">
      <MarketingLink href="/terms" className={ITEM}>Terms</MarketingLink>
      <MarketingLink href="/privacy" className={ITEM}>Privacy</MarketingLink>
      {!isNative && (
        <>
          <button type="button" className={ITEM} onClick={reopenBanner}>
            Cookie preferences
          </button>
          <span>
            Download for{' '}
            <a href={APP_STORE_URL} aria-label="Download for iPhone" className={INLINE}>iPhone</a>
            {!isDesktopApp && (
              <>
                {' '}and{' '}
                <a href={DESKTOP_DOWNLOADS_URL} aria-label="Download for desktop" className={INLINE}>desktop</a>
              </>
            )}
          </span>
        </>
      )}
    </footer>
  );
}
