// Edge-safe leaf: consumed by middleware.ts. Imports only other edge-safe leaves.
import { imagoPathForClassic, IMAGO_BASE_PATH } from '@pagespace/lib/imago/imago-routes';

/**
 * The cookie that keeps a browser on classic after its person chose Classic
 * from Imago's avatar menu. Per browser, not per user (DEC-X7: no per-user
 * preference); it lives until phase 4 deletes classic.
 */
export const UI_CHOICE_COOKIE = 'ps_ui';
export const UI_CHOICE_CLASSIC = 'classic';
export const UI_CHOICE_COOKIE_MAX_AGE_SECONDS = 60 * 60 * 24 * 180;

/**
 * The query parameter the two switch links carry: Imago's Classic link opens
 * `/dashboard?ui=classic`, classic's Try Imago link opens `/dashboard?ui=imago`.
 */
export const UI_CHOICE_PARAM = 'ui';

/**
 * True for the Capacitor iOS and Android shells, which must stay on classic
 * until a device check of Imago's phone tier (IMX-2.2, DEC-X9). Neither shell
 * adds its own user-agent token (apps/ios and apps/android capacitor.config.ts set no appendUserAgent), so
 * this relies on what their WebViews send:
 *  - Android WebView marks itself with `; wv)` (Android's documented WebView token).
 *  - iOS WKWebView sends Safari's UA without the `Safari/` product token, which
 *    Safari and every iOS browser built on it (CriOS, FxiOS, EdgiOS) include. An
 *    iPad shell in desktop mode sends a Macintosh UA, likewise without `Safari/`.
 * Other in-app WebViews (a mail app's link viewer) also match and stay on
 * classic: the conservative side, since they keep working there.
 */
export function isEmbeddedMobileWebView(userAgent: string | null | undefined): boolean {
  if (!userAgent) return false;
  if (/;\s?wv\)/.test(userAgent)) return true;
  const appleWebKit = /AppleWebKit\//.test(userAgent) && !/Safari\//.test(userAgent);
  return appleWebKit && /(iPhone|iPad|iPod|Macintosh)/.test(userAgent);
}

export type DashboardRequest = {
  readonly pathname: string;
  /** The raw query string, with its leading `?` (or empty). */
  readonly search: string;
  readonly method: string;
  /** `Sec-Fetch-Dest`: `document` for a top-level page load. */
  readonly fetchDest: string | null;
  /** `Accept`: tells a page load from a fetch where the browser sends no `Sec-Fetch-Dest`. */
  readonly accept: string | null;
  readonly userAgent: string | null;
  /** The value of the {@link UI_CHOICE_COOKIE} cookie, if any. */
  readonly uiChoice: string | null;
  /** Runtime IMAGO_ENABLED: this deployment serves Imago. */
  readonly imagoServed: boolean;
};

export type DashboardRoute =
  /** Leave the request alone. */
  | { readonly kind: 'pass' }
  /** Send the browser to Imago. */
  | { readonly kind: 'imago'; readonly location: string }
  /** Classic link from Imago: remember the choice and load the clean classic URL. */
  | { readonly kind: 'choose-classic'; readonly location: string }
  /** Try Imago link from classic: forget the classic choice and go to Imago. */
  | { readonly kind: 'choose-imago'; readonly location: string };

const PASS: DashboardRoute = { kind: 'pass' };

const isDashboardPath = (pathname: string): boolean =>
  pathname === '/dashboard' || pathname.startsWith('/dashboard/');

/**
 * A top-level page load (`Sec-Fetch-Dest: document`), never a fetch, an asset or a
 * prefetch. App Router soft navigations cannot be told apart here: Next strips the `RSC`
 * header (every FLIGHT_HEADERS entry) from the request before middleware sees it. So the
 * signed-in landings that should reach Imago are full page loads in browsers
 * (landSignedIn), and a soft navigation inside classic simply stays on classic.
 *
 * Browsers send Sec-Fetch-* only to trustworthy origins, so an on-prem install on plain
 * http (http://pagespace.lan) never gets it. There a page load is recognised by asking for
 * HTML, which App Router fetches and API calls do not.
 */
const isNavigation = (req: DashboardRequest): boolean =>
  (req.method === 'GET' || req.method === 'HEAD') &&
  (req.fetchDest === null ? (req.accept ?? '').includes('text/html') : req.fetchDest === 'document');

/**
 * What a signed-in request for a classic /dashboard URL should do (IMX-1.3).
 * Pure: the middleware gathers the inputs and applies the answer.
 *
 * It sends the browser to Imago only when every one of these holds: this
 * deployment serves Imago (runtime IMAGO_ENABLED, so tenants stay on classic),
 * the request is a navigation, it is not a mobile shell (IMX-2.2), the person
 * has not chosen Classic, and Imago has an equivalent screen. The query string
 * is kept. The desktop app is treated as a browser (IMX-2.1): it starts on
 * /dashboard, so this one decision moves every installed version, and a Classic
 * choice or a server without Imago holds there too. A desktop page load with no
 * session cookie never gets here (middleware lets it into classic, which signs
 * in with its Bearer): Imago reads only the cookie.
 *
 * The two switch links are answered first: `?ui=imago` (classic's Try Imago) forgets a
 * Classic choice and goes to Imago; `?ui=classic` (Imago's Classic link) remembers it.
 */
export function decideDashboardRoute(req: DashboardRequest): DashboardRoute {
  if (!isDashboardPath(req.pathname) || !isNavigation(req)) return PASS;

  const params = new URLSearchParams(req.search);
  const choice = params.get(UI_CHOICE_PARAM);
  params.delete(UI_CHOICE_PARAM);
  const rest = params.toString();
  const search = rest ? `?${rest}` : '';

  // Try Imago is an explicit choice from a link classic shows only where Imago is
  // advertised (NEXT_PUBLIC_IMAGO_ENABLED), so it is honoured on every client and before
  // web's own IMAGO_ENABLED is set, as the plain /imago link it replaces was.
  if (choice === 'imago') {
    return { kind: 'choose-imago', location: imagoPathForClassic(req.pathname, search) ?? IMAGO_BASE_PATH };
  }

  if (!req.imagoServed) return PASS;
  if (isEmbeddedMobileWebView(req.userAgent)) return PASS;
  if (choice === 'classic') return { kind: 'choose-classic', location: `${req.pathname}${search}` };
  if (req.uiChoice === UI_CHOICE_CLASSIC) return PASS;
  const location = imagoPathForClassic(req.pathname, req.search);
  return location === null ? PASS : { kind: 'imago', location };
}
