import { IMAGO_HOME_PATH, imagoAddress } from '@pagespace/lib/imago/imago-routes';

// Where getViewer() and the API client send a signed-out viewer, and how they
// get back. The middleware's own redirect for a request with no session cookie
// is apps/web's one sign-in redirect (src/middleware.ts); these two cover a
// cookie that is present but no longer valid. The middleware imports
// PATHNAME_HEADER from here, so keep this edge-safe.
//
// Every redirect imago issues becomes reachable from the sign-in page, which
// returns the user to `next`. So `next` is built only from the request's own
// pathname (never a query parameter), and anything that is not a plain path of
// Imago's collapses to its home instead of being forwarded.

/** Classic's session cookie (apps/web/src/lib/auth/cookie-config.ts). */
export const SESSION_COOKIE = 'session';

/** The sign-in page, which is not one of Imago's own paths. */
export const SIGN_IN_PATH = '/auth/signin';

/**
 * Request header the middleware sets to Imago's own path for the request, so a
 * server component can rebuild `next` (server components cannot see the URL).
 * Middleware always overwrites it; a request middleware skips may carry a
 * client-supplied value, which imagoReturnPath sanitises like any other.
 */
export const PATHNAME_HEADER = 'x-imago-pathname';

const FALLBACK_HOST = 'https://imago.invalid';

// Rejected raw or once-decoded: a second slash or a backslash could turn into
// an authority, a colon into a scheme, and control characters into header or
// log injection. None occur in an imago route.
const hasUnsafeCharacter = (path: string): boolean =>
  path.includes('//') ||
  path.includes('\\') ||
  path.includes(':') ||
  /[\u0000-\u001f\u007f]/.test(path);

/**
 * The address to return to after sign-in, from one of Imago's own paths (what
 * PATHNAME_HEADER holds).
 */
export function imagoReturnPath(pathname: string | null | undefined): string {
  if (typeof pathname !== 'string' || !pathname.startsWith('/')) return IMAGO_HOME_PATH;

  const candidate = imagoAddress(pathname);
  if (hasUnsafeCharacter(candidate)) return IMAGO_HOME_PATH;

  let decoded: string;
  try {
    decoded = decodeURIComponent(candidate);
  } catch {
    return IMAGO_HOME_PATH;
  }
  if (hasUnsafeCharacter(decoded)) return IMAGO_HOME_PATH;

  // The URL parser resolves dot segments, including encoded ones (%2e%2e). A
  // path it rewrites was trying to climb out of Imago.
  const parsed = new URL(candidate, FALLBACK_HOST);
  if (parsed.origin !== FALLBACK_HOST || parsed.pathname !== candidate) return IMAGO_HOME_PATH;

  return candidate;
}

/**
 * The sign-in path that returns to the given path of Imago's. Relative, so it stays
 * on the origin the browser is already on whatever the Host header claims.
 */
export function signInLocation(pathname: string | null | undefined): string {
  return `${SIGN_IN_PATH}?${new URLSearchParams({ next: imagoReturnPath(pathname) })}`;
}
