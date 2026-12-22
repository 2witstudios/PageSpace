// Edge-safe leaf: consumed by middleware.ts. Imports only other edge-safe leaves.
import { imagoPathForClassic } from '@pagespace/lib/imago/imago-routes';

/**
 * True for the Capacitor iOS and Android shells, which must stay on classic
 * until a device check of Imago's phone tier (IMX-2.2, DEC-X9). Neither shell
 * adds its own user-agent token (apps/ios and apps/android capacitor.config.ts
 * set no appendUserAgent), so this relies on what their WebViews send:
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

/** Where the emailed step-up link lands: an edge page, so it never passes through a UI. */
export const REAUTHENTICATE_PATH = '/auth/reauthenticate';

export type DashboardRequest = {
  readonly pathname: string;
  /** The raw query string, with its leading `?` (or empty). */
  readonly search: string;
  readonly method: string;
  readonly userAgent: string | null;
  /** Runtime IMAGO_ENABLED: this deployment serves Imago. */
  readonly imagoServed: boolean;
};

export type DashboardRoute =
  /** Leave the request alone. */
  | { readonly kind: 'pass' }
  /** Answer with a redirect to this same-origin path. */
  | { readonly kind: 'redirect'; readonly location: string };

const PASS: DashboardRoute = { kind: 'pass' };

/**
 * What a signed-in request for a page of the classic UI should do (IMX-1.3, IMX-4.5).
 * Pure: the middleware gathers the inputs and applies the answer.
 *
 * Where this deployment serves Imago, every such page goes to its Imago screen, or the
 * nearest one: there is no opt-out and no route that stays. Only the mobile shells pass,
 * until IMX-2.2. Any GET counts, not just a page load, because a soft navigation inside
 * classic arrives as a plain fetch (Next strips the RSC header before middleware sees it);
 * the router follows the redirect and loads Imago as a new document. Prefetches skip
 * middleware (its matcher), so ClassicGate holds the same line in the layouts.
 *
 * A desktop page load with no session cookie never gets here (middleware lets it load);
 * ClassicGate restores the cookie and moves it on.
 */
export function decideDashboardRoute(req: DashboardRequest): DashboardRoute {
  if (req.method !== 'GET' && req.method !== 'HEAD') return PASS;

  // Links built by a tab opened before REAUTHENTICATE_PATH existed. The browser carries the
  // #step_up_token fragment across the redirect. Asked first: it holds on every deployment.
  if (req.pathname === '/dashboard' && new URLSearchParams(req.search).get('reauthenticate') === '1') {
    return { kind: 'redirect', location: REAUTHENTICATE_PATH };
  }
  if (!req.imagoServed || isEmbeddedMobileWebView(req.userAgent)) return PASS;
  const location = imagoPathForClassic(req.pathname, req.search);
  return location === null ? PASS : { kind: 'redirect', location };
}
