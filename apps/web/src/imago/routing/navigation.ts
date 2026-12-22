'use client';

import { useMemo } from 'react';
import { usePathname as useNextPathname, useRouter as useNextRouter } from 'next/navigation';
import { withBasePath, withoutBasePath } from './base-path';

export { useParams, useSearchParams, useSelectedLayoutSegment, useSelectedLayoutSegments } from 'next/navigation';

type Router = ReturnType<typeof useNextRouter>;

/** next/navigation's router for Imago's mount-relative paths. */
export function useRouter(): Router {
  const router = useNextRouter();
  return useMemo(() => ({
    ...router,
    push: (href, options) => router.push(withBasePath(href), options),
    replace: (href, options) => router.replace(withBasePath(href), options),
    prefetch: (href, options) => router.prefetch(withBasePath(href), options),
  }), [router]);
}

/** Where the viewer is, mount-relative. A path outside /imago reads as it is. */
export function usePathname(): string {
  const pathname = useNextPathname();
  // Null outside an App Router tree, whatever Next's types say.
  return pathname === null ? pathname : withoutBasePath(pathname) ?? pathname;
}
