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

export type DashboardRequest = {
  readonly pathname: string;
  /** The raw query string, with its leading `?` (or empty). */
  readonly search: string;
  readonly method: string;
  /** `Sec-Fetch-Dest`: `document` for a top-level page load. */
  readonly fetchDest: string | null;
  /** No client is treated differently: kept so the tests can say so. */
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
 * signed-in landings that should reach Imago are full page loads
 * (landSignedIn), and a soft navigation inside classic simply stays on classic.
 */
const isNavigation = (req: DashboardRequest): boolean =>
  (req.method === 'GET' || req.method === 'HEAD') && req.fetchDest === 'document';

/**
 * What a signed-in request for a classic /dashboard URL should do (IMX-1.3).
 * Pure: the middleware gathers the inputs and applies the answer.
 *
 * It sends the browser to Imago only when every one of these holds: this
 * deployment serves Imago (runtime IMAGO_ENABLED, so tenants stay on classic),
 * the request is a navigation, the person has not chosen Classic, and Imago has
 * an equivalent screen. The query string is kept. The desktop
 * app (IMX-2.1) and the iOS and Android apps (IMX-2.2) are treated as browsers, so
 * installed versions that start on /dashboard move too, and a Classic choice or
 * a server without Imago holds there as well. A desktop page load with
 * no session cookie never gets here (middleware lets it into classic, which signs
 * in with its Bearer): Imago reads only the cookie.
 *
 * Where Imago is served, the two switch links are answered first: `?ui=imago` (classic's Try Imago) forgets a
 * Classic choice and goes to Imago; `?ui=classic` (Imago's Classic link) remembers it.
 */
export function decideDashboardRoute(req: DashboardRequest): DashboardRoute {
  if (!isDashboardPath(req.pathname) || !isNavigation(req)) return PASS;

  const params = new URLSearchParams(req.search);
  const choice = params.get(UI_CHOICE_PARAM);
  params.delete(UI_CHOICE_PARAM);
  const rest = params.toString();
  const search = rest ? `?${rest}` : '';

  // First, for the switch links too: classic's Try Imago link is baked in at build time, so it
  // outlives an operator turning IMAGO_ENABLED off, and /imago is then an empty 404.
  if (!req.imagoServed) return PASS;
  // Try Imago is an explicit choice, so it is honoured on every client.
  if (choice === 'imago') {
    return { kind: 'choose-imago', location: imagoPathForClassic(req.pathname, search) ?? IMAGO_BASE_PATH };
  }
  if (choice === 'classic') return { kind: 'choose-classic', location: `${req.pathname}${search}` };
  if (req.uiChoice === UI_CHOICE_CLASSIC) return PASS;
  const location = imagoPathForClassic(req.pathname, req.search);
  return location === null ? PASS : { kind: 'imago', location };
}
