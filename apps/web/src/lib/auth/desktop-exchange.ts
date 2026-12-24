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
  state?: string | null,
  shell: unknown = currentDesktopShell(),
): string {
  const deepLinkUrl = new URL(desktopDeepLink(shell, 'auth-exchange'));
  deepLinkUrl.searchParams.set('code', exchangeCode);
  deepLinkUrl.searchParams.set('provider', 'magic-link');
  // Bind the exchange to the desktop instance's auth flow (finding L9): the
  // main process requires this state to match the one it generated, which
  // closes the session-fixation window for the magic-link producer.
  if (state) deepLinkUrl.searchParams.set('state', state);
  return deepLinkUrl.toString();
}

/**
 * The deep link that finishes the exchange, bound to a flow this desktop instance starts
 * when the page is open inside the app itself (finding L9). In a browser, or an older
 * desktop build, beginExchange is absent and the link carries no state: the main process
 * then falls back to its flow-in-progress gate (auth-exchange-state.ts).
 */
export async function desktopExchangeDeepLink(code: string): Promise<string> {
  const state = await window.electron?.auth?.beginExchange?.().catch(() => null);
  return buildDesktopExchangeDeepLink(code, state);
}
