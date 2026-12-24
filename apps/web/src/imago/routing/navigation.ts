'use client';

import { useMemo } from 'react';
import { usePathname as useNextPathname, useRouter as useNextRouter } from 'next/navigation';
import { imagoAddress, imagoPathAt } from '@pagespace/lib/imago/imago-routes';

export { useParams, useSearchParams, useSelectedLayoutSegment, useSelectedLayoutSegments } from 'next/navigation';

type Router = ReturnType<typeof useNextRouter>;

/** next/navigation's router for Imago's own paths. */
export function useRouter(): Router {
  const router = useNextRouter();
  return useMemo(() => ({
    ...router,
    push: (href, options) => router.push(imagoAddress(href), options),
    replace: (href, options) => router.replace(imagoAddress(href), options),
    prefetch: (href, options) => router.prefetch(imagoAddress(href), options),
  }), [router]);
}

/** Where the viewer is, as Imago's own path. An address that is not Imago's reads as it is. */
export function usePathname(): string {
  const pathname = useNextPathname();
  // Null outside an App Router tree, whatever Next's types say.
  return pathname === null ? pathname : imagoPathAt(pathname) ?? pathname;
}
