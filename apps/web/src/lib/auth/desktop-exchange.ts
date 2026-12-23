import { currentDesktopShell, desktopDeepLink, desktopShellOrDefault } from '@/lib/auth/desktop-shell';
import { isSafeReturnUrl } from '@/lib/auth/url-utils';
import { authHomePath } from '@/lib/imago/auth-home';

/**
 * The end of a magic-link sign-in that a desktop app started. The emailed link opens in the
 * system browser, which is signed in by cookie; the verify route sends it to this edge page,
 * which hands the one-time exchange code to the desktop app through its deep link. Which app
 * that is comes from the server's record of the code, never from the address.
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
  shell: unknown,
  state?: string | null,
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
 * The deep link that finishes the exchange in the app that asked for the link (`shell`), bound
 * to a flow this desktop instance starts when the page is open inside that app itself
 * (finding L9). In a browser, or an older desktop build, beginExchange is absent and the link
 * carries no state: the main process then falls back to its flow-in-progress gate
 * (auth-exchange-state.ts).
 */
export async function desktopExchangeDeepLink(code: string, shell: unknown): Promise<string> {
  const insideThatApp = desktopShellOrDefault(currentDesktopShell()) === desktopShellOrDefault(shell);
  const state = insideThatApp ? await window.electron?.auth?.beginExchange?.().catch(() => null) : null;
  return buildDesktopExchangeDeepLink(code, shell, state);
}
