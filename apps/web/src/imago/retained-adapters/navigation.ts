'use client';

import { useMemo } from 'react';
import { IMAGO_HOME_PATH, imagoAddress, imagoPathAt, movedAddress } from '@pagespace/lib/imago/imago-routes';
import { useRouter as useNextRouter, usePathname as useNextPathname } from '@/imago/routing/navigation';
export { useParams, useSearchParams, useSelectedLayoutSegment, useSelectedLayoutSegments } from '@/imago/routing/navigation';
export { redirect } from '@/imago/routing/redirect';
export { notFound } from 'next/navigation';

/** The single-screen drive tools, whose screen lives at /<drive>/<tool>/view. The Console opens a session by its query instead. */
const screenTools = ['calendar', 'workflows', 'activity', 'trash'];

const isUnder = (path: string, roots: readonly string[]): boolean => roots.some((root) => path === root || path.startsWith(`${root}/`));

/**
 * Translate retained UI destinations into Imago's own paths, leaving API, preview and public URLs
 * alone. The map is apps/web's own (movedAddress), so a link followed here and one followed from
 * outside open the same screen. A browser address (/d/<drive>/…, which the server hands out) is
 * read back too. Retained code also passes Imago's own /account, /orgs and /notifications through.
 */
export function imagoHref(href: string): string {
  const [, path, search = '', hash = ''] = /^([^?#]*)(\?[^#]*)?(#.*)?$/.exec(href) ?? [];
  if (path === undefined || !isUnder(path, ['/dashboard', '/settings', '/imago', IMAGO_HOME_PATH])) return href;
  const address = movedAddress(path, search) ?? `${path}${search}`;
  const queryAt = address.indexOf('?');
  const pathname = imagoPathAt(queryAt === -1 ? address : address.slice(0, queryAt));
  return pathname === null ? href : `${pathname}${queryAt === -1 ? '' : address.slice(queryAt)}${hash}`;
}

/** Browser links and API return paths are browser addresses, unlike the router's destinations. */
export function imagoBrowserPath(href: string): string {
  return imagoPathAt(href.split(/[?#]/, 1)[0]) === null ? imagoAddress(imagoHref(href)) : href;
}

const isPublicAuth = (href: string): boolean => {
  const path = href.split(/[?#]/, 1)[0];
  return path === '/auth' || path.startsWith('/auth/');
};

/** Public auth is not one of Imago's own paths. */
export function retainedRouterHref(href: string, origin: string): string {
  if (isPublicAuth(href)) return new URL(href, origin).href;
  return imagoHref(href);
}

/** Public sign-in exits use Imago's full-document auth contract. */
export function navigateRetained(href: string, io: {
  origin: string; exit: (destination: string) => void; route: (destination: string) => void;
}): void {
  const destination = retainedRouterHref(href, io.origin);
  if (isPublicAuth(href)) io.exit(destination);
  else io.route(destination);
}

export function useRouter() {
  const router = useNextRouter();
  return useMemo(() => ({
    ...router,
    push: (href: string, options?: Parameters<typeof router.push>[1]) => navigateRetained(href, {
      origin: window.location.origin, exit: destination => window.location.assign(destination), route: destination => router.push(destination, options),
    }),
    replace: (href: string, options?: Parameters<typeof router.replace>[1]) => navigateRetained(href, {
      origin: window.location.origin, exit: destination => window.location.replace(destination), route: destination => router.replace(destination, options),
    }),
    prefetch: (href: string, options?: Parameters<typeof router.prefetch>[1]) => isPublicAuth(href) ? undefined : router.prefetch(imagoHref(href), options),
  }), [router]);
}

/** Retained readers see their established route grammar; writes translate back. */
export function classicPathname(pathname: string | null): string {
  if (pathname === null) return '/dashboard';
  if (pathname === '/account/wallets') return '/settings/usage/wallets';
  if (pathname === '/account/organizations') return '/settings';
  // /settings/agents is classic's list of claimed agents; Imago's /account/agents is the console.
  if (pathname === '/account/claimed-agents') return '/settings/agents';
  if (pathname === '/orgs' || pathname.startsWith('/orgs/')) return pathname;
  if (pathname === '/') return '/dashboard';
  const globalSection = pathname.split('/')[2];
  if (pathname.startsWith('/account/') && globalSection === 'trash') return '/dashboard/trash';
  if (pathname === '/account' || pathname.startsWith('/account/')) return pathname.replace('/account', '/settings');
  if (pathname === '/dm' || pathname.startsWith('/dm/')) return pathname.replace('/dm', '/dashboard/dms');
  if (pathname.startsWith('/p/') || pathname.startsWith('/c/')) return pathname;
  const [drive, section, ...rest] = pathname.split('/').filter(Boolean);
  if (!drive) return '/dashboard';
  // A page drops `files`, as classic wrote it; the folder browser keeps it, or `browse` would read as a page.
  if (section === 'files' && rest.length && rest[0] !== 'browse') return `/dashboard/${drive}/${rest.join('/')}`;
  // A tool's screen reads as classic's tool route.
  if (section !== undefined && screenTools.includes(section) && rest.length === 1 && rest[0] === 'view') return `/dashboard/${drive}/${section}`;
  if (section === 'members' && rest.length === 1 && rest[0] === 'all') return `/dashboard/${drive}/members`;
  return `/dashboard/${drive}${section ? `/${section === 'messages' ? 'channels' : section}` : ''}${rest.length ? `/${rest.join('/')}` : ''}`;
}

export function usePathname() {
  return classicPathname(useNextPathname());
}
