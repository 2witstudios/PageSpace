// Where a new-tab link goes inside the native app.
//
// In the Capacitor shell a target="_blank" link is not a new tab: Capacitor
// hands it to UIApplication.open, which opens Safari. Safari has its own cookie
// jar, so an imago or classic page opens there signed out, and the user has
// left the app. Classic avoids this per link (RichText routes internal links
// and opens external ones with openExternalUrl); imago decides it once, for
// every new-tab link on the page, here. A plain browser is left alone: a new
// tab there shares the session.

import { imagoPathAt } from '@pagespace/lib/imago/imago-routes';
import { imagoHref } from '@/imago/retained-adapters/navigation';

/** The parts of a click on a link that decide where it goes. */
export type LinkClick = {
  /** The resolved, absolute address (HTMLAnchorElement.href). */
  readonly href: string;
  readonly target: string;
  /** A component's own handler already dealt with it. */
  readonly defaultPrevented: boolean;
  readonly button: number;
  /** A modifier key was held: the user asked for something specific. */
  readonly modified: boolean;
};

export type NativeLinkAction =
  /** Leave it to the browser. */
  | { readonly kind: 'ignore' }
  /** An imago screen: route there in place (its own path, as Imago's router takes it). */
  | { readonly kind: 'route'; readonly path: string }
  /** Another page on this origin: load it in this WebView, which holds the session. */
  | { readonly kind: 'document'; readonly url: string }
  /** Another site: the in-app browser (SFSafariViewController), so the app stays open. */
  | { readonly kind: 'external'; readonly url: string };

const IGNORE: NativeLinkAction = { kind: 'ignore' };

/** Addresses that have moved to one of Imago's screens (what imagoHref translates). */
const isClassicScreen = (pathname: string): boolean =>
  ['/dashboard', '/settings', '/imago'].some((root) => pathname === root || pathname.startsWith(`${root}/`));

/**
 * The legal pages the marketing site serves on this host (classic's
 * marketing-pages-link-guard list). Loaded in the WebView they would bring the
 * marketing nav, Pricing included (App Store 3.1.1: no route from the app to
 * web prices), so they open as MarketingLink opens them: embedded, in the
 * in-app browser.
 */
const MARKETING_LEGAL_PAGES: ReadonlySet<string> = new Set(['/terms', '/privacy', '/cookies', '/subprocessors']);

const parse = (href: string): URL | null => {
  try {
    return new URL(href);
  } catch {
    return null;
  }
};

export function nativeLinkAction(link: LinkClick, origin: string): NativeLinkAction {
  if (link.defaultPrevented || link.button !== 0 || link.modified) return IGNORE;
  // Only a new-tab link escapes: one that opens in place stays in the WebView.
  if (link.target.toLowerCase() !== '_blank') return IGNORE;
  const url = parse(link.href);
  // mailto:, tel: and the like belong to the system apps Capacitor hands them to.
  if (url === null || (url.protocol !== 'https:' && url.protocol !== 'http:')) return IGNORE;
  if (url.origin !== origin) return { kind: 'external', url: url.href };
  if (MARKETING_LEGAL_PAGES.has(url.pathname)) {
    url.searchParams.set('embed', '1');
    return { kind: 'external', url: url.href };
  }
  const rest = `${url.search}${url.hash}`;
  const inImago = imagoPathAt(url.pathname);
  if (inImago !== null) return { kind: 'route', path: `${inImago}${rest}` };
  if (isClassicScreen(url.pathname)) return { kind: 'route', path: imagoHref(`${url.pathname}${rest}`) };
  return { kind: 'document', url: url.href };
}
