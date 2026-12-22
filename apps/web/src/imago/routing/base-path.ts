// Imago's routes are written relative to where Imago is mounted ('/' is its
// index, '/<drive>/files' a drive's files), and this module is the only place
// that knows the mount point. When Imago ran as its own Next app, `basePath`
// did this; inside apps/web nothing does, so the wrappers beside this file
// (link.tsx, navigation.ts, redirect.ts) apply it. No imports but the constant:
// server, client and edge code all use it.
import { IMAGO_BASE_PATH } from '@pagespace/lib/imago/imago-routes';

export { IMAGO_BASE_PATH };

/** A rooted path on this origin; `//host` is another origin, not a path. */
const isRooted = (href: string): boolean => href.startsWith('/') && !href.startsWith('//');

/**
 * The browser href for a mount-relative one: '/d1?x=1' → '/imago/d1?x=1',
 * '/' → '/imago'. Anything that is not a rooted path (an absolute URL, a bare
 * '?query' or '#hash') is returned as written, as Next's basePath does.
 */
export function withBasePath(href: string): string {
  if (!isRooted(href)) return href;
  const suffixAt = href.search(/[?#]/);
  const path = suffixAt === -1 ? href : href.slice(0, suffixAt);
  const suffix = suffixAt === -1 ? '' : href.slice(suffixAt);
  return `${IMAGO_BASE_PATH}${path === '/' ? '' : path}${suffix}`;
}

/** The mount-relative path for a browser pathname; null outside /imago. */
export function withoutBasePath(pathname: string): string | null {
  if (pathname === IMAGO_BASE_PATH) return '/';
  if (!pathname.startsWith(`${IMAGO_BASE_PATH}/`)) return null;
  return pathname.slice(IMAGO_BASE_PATH.length);
}
