import { currentDesktopShell, desktopDeepLink } from '@/lib/auth/desktop-shell';
import { isSafeReturnUrl } from '@/lib/auth/url-utils';
import { authHomePath } from '@/lib/imago/auth-home';

/**
 * The end of a magic-link sign-in that a desktop app started. The emailed link opens in the
 * system browser, which is signed in by cookie; the verify route sends it to this edge page,
 * which hands the one-time exchange code to the desktop app through its deep link.
 */
export const DESKTOP_EXCHANGE_PATH = '/auth/desktop-exchange';

/** The edge page's path for `code`. `next` is where "continue in this browser" goes. */
export function desktopExchangePath(code: string, next: string): string {
  return `${DESKTOP_EXCHANGE_PATH}?${new URLSearchParams({ code, next })}`;
}

export function parseDesktopExchange(search: string): { readonly code: string | null; readonly next: string } {
  const params = new URLSearchParams(search);
  const next = params.get('next');
  return { code: params.get('code') || null, next: next && isSafeReturnUrl(next) ? next : authHomePath() };
}

export function buildDesktopExchangeDeepLink(
  exchangeCode: string,
  shell: unknown = currentDesktopShell(),
): string {
  const deepLinkUrl = new URL(desktopDeepLink(shell, 'auth-exchange'));
  deepLinkUrl.searchParams.set('code', exchangeCode);
  deepLinkUrl.searchParams.set('provider', 'magic-link');
  return deepLinkUrl.toString();
}

/**
 * The deep link that hands the one-time exchange code to the desktop app. The
 * link carries the exchange code alone.
 */
export function desktopExchangeDeepLink(code: string): string {
  return buildDesktopExchangeDeepLink(code);
}

/**
 * Whether this page should hand the exchange code to the desktop app. The
 * hand-off is meaningful only in the system browser; when the page is open in
 * the desktop app's own window there is nothing to hand off.
 */
export function mayFinishDesktopExchange(insideDesktopShell: boolean): boolean {
  return !insideDesktopShell;
}
