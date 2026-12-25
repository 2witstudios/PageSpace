import { NextResponse } from 'next/server';
import { desktopDeepLink } from '@/lib/auth/desktop-shell';

/**
 * On the desktop platform, send a failed sign-in back to the app through its
 * `auth-error` deep link (carrying the error code) instead of leaving a page
 * open in the system browser. Returns `null` for every other platform, so the
 * caller falls through to its normal browser response:
 *
 *   return desktopAuthErrorResponse(platform, shell, 'rate_limit')
 *     ?? NextResponse.redirect(new URL('/auth/signin?error=rate_limit', baseUrl));
 */
export function desktopAuthErrorResponse(
  platform: string,
  shell: unknown,
  errorCode: string = 'oauth_error',
): NextResponse | null {
  if (platform !== 'desktop') return null;
  return NextResponse.redirect(`${desktopDeepLink(shell, 'auth-error')}?error=${errorCode}`, {
    status: 303,
  });
}
