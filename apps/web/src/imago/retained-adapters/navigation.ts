'use client';

import { useMemo } from 'react';
import { IMAGO_BASE_PATH } from '@/imago/routing/base-path';
import { useRouter as useNextRouter, usePathname as useNextPathname } from '@/imago/routing/navigation';
export { useParams, useSearchParams, useSelectedLayoutSegment, useSelectedLayoutSegments } from '@/imago/routing/navigation';
export { redirect } from '@/imago/routing/redirect';
export { notFound } from 'next/navigation';

/** The single-screen drive tools, whose screen lives at /<drive>/<tool>/view. The Console opens a session by its query instead. */
const screenTools = ['calendar', 'workflows', 'activity', 'trash'];

/** Translate retained UI destinations, leaving API, preview and public URLs alone. */
export function imagoHref(href: string): string {
  const suffixAt = href.search(/[?#]/);
  const path = suffixAt === -1 ? href : href.slice(0, suffixAt);
  const query = suffixAt === -1 ? '' : href.slice(suffixAt);
  if (path === '/settings/usage/wallets') return '/account/wallets' + query;
  if (path === '/settings' && new URLSearchParams(query.slice(1).split('#')[0]).get('createOrg') === '1') return '/account/organizations' + query;
  if (path === '/dashboard') return '/' + query;
  if (path === '/settings' || path.startsWith('/settings/')) return href.replace('/settings', '/account');
  if (!href.startsWith('/dashboard/')) return href;
  const segments = path.slice('/dashboard/'.length).split('/');
  const [first, second, ...rest] = segments;
  let destination: string;
  if (first === 'channels' && second) destination = `/p/${second}`;
  // The cross-drive sections are Home's; /account/<section> redirects there on the server.
  else if (['channels', 'tasks', 'calendar', 'activity', 'trash'].includes(first)) destination = `/account/${first === 'channels' ? 'messages' : first}`;
  else if (first === 'agents') destination = '/account/agents';
  else if (first === 'dms') destination = `/dm${second ? `/${second}` : ''}`;
  else if (['connections', 'storage', 'drives'].includes(first)) destination = `/account/${first}`;
  else if (!second) destination = `/${first}`;
  else if (second === 'channels') destination = `/${first}/messages${rest.length ? `/${rest.join('/')}` : ''}`;
  // A tool's own screen is the object its pane opens (stage.ts): /view, or Members' /all.
  else if (screenTools.includes(second) && rest.length === 0) destination = `/${first}/${second}/view`;
  else if (second === 'members' && rest.length === 0) destination = `/${first}/members/all`;
  else if (['files', 'tasks', 'settings', 'calendar', 'agents', 'workflows', 'activity', 'trash', 'members'].includes(second)) destination = `/${segments.join('/')}`;
  else destination = `/${first}/files/${second}${rest.length ? `/${rest.join('/')}` : ''}`;
  return destination + (query ?? '');
}

/** Browser links and API return paths need the basePath, unlike Next router destinations. */
export function imagoBrowserPath(href: string): string {
  const path = href.split(/[?#]/, 1)[0];
  if (path === IMAGO_BASE_PATH || path.startsWith(`${IMAGO_BASE_PATH}/`)) return href;
  const translated = imagoHref(href);
  return translated === '/' ? IMAGO_BASE_PATH : `${IMAGO_BASE_PATH}${translated}`;
}

const isPublicAuth = (href: string): boolean => {
  const path = href.split(/[?#]/, 1)[0];
  return path === '/auth' || path.startsWith('/auth/');
};

/** Public auth lives outside /imago. */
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
  if (pathname === '/orgs' || pathname.startsWith('/orgs/')) return pathname;
  if (pathname === '/') return '/dashboard';
  const globalSection = pathname.split('/')[2];
  if (pathname.startsWith('/account/') && globalSection === 'trash') return '/dashboard/trash';
  if (pathname === '/account' || pathname.startsWith('/account/')) return pathname.replace('/account', '/settings');
  if (pathname === '/dm' || pathname.startsWith('/dm/')) return pathname.replace('/dm', '/dashboard/dms');
  if (pathname.startsWith('/p/')) return pathname;
  const [drive, section, ...rest] = pathname.split('/').filter(Boolean);
  if (!drive) return '/dashboard';
  if (section === 'files' && rest.length) return `/dashboard/${drive}/${rest.join('/')}`;
  // A tool's screen reads as classic's tool route.
  if (section !== undefined && screenTools.includes(section) && rest.length === 1 && rest[0] === 'view') return `/dashboard/${drive}/${section}`;
  if (section === 'members' && rest.length === 1 && rest[0] === 'all') return `/dashboard/${drive}/members`;
  return `/dashboard/${drive}${section ? `/${section === 'messages' ? 'channels' : section}` : ''}${rest.length ? `/${rest.join('/')}` : ''}`;
}

export function usePathname() {
  return classicPathname(useNextPathname());
}
