import type { ReactNode } from 'react';
import { headers } from 'next/headers';
import { isImagoServed } from '@pagespace/lib/imago/imago-routes';
import { getSessionFromCookies } from '@/lib/auth/cookie-config';
import { isEmbeddedMobileWebView } from '@/lib/imago/dashboard-redirect';
import { LeaveClassic } from './LeaveClassic';

/**
 * Wraps every layout of the classic UI, so none of it renders where this deployment serves
 * Imago (IMX-4.5). Middleware redirects these pages first (decideDashboardRoute); this holds
 * the line for the two requests it lets through: router prefetches, which its matcher skips,
 * and a desktop page load with no session cookie. The mobile shells stay until IMX-2.2.
 */
export async function ClassicGate({ children }: { readonly children: ReactNode }) {
  if (!isImagoServed()) return children;
  const requestHeaders = await headers();
  if (isEmbeddedMobileWebView(requestHeaders.get('user-agent'))) return children;
  return <LeaveClassic hasSessionCookie={Boolean(getSessionFromCookies(requestHeaders.get('cookie')))} />;
}
