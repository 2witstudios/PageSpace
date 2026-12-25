'use client';

import { useMemo } from 'react';
import { usePathname as useNextPathname, useRouter as useNextRouter } from 'next/navigation';
import { imagoAddress, imagoPathAt } from '@pagespace/lib/imago/imago-routes';
import { useBrowsingScope } from '@/imago/ui/frame/drives/browsing-scope';
import { carryScope } from '@/imago/ui/frame/drives/section-scope';

export { useParams, useSearchParams, useSelectedLayoutSegment, useSelectedLayoutSegments } from 'next/navigation';

type Router = ReturnType<typeof useNextRouter>;

/** next/navigation's router for Imago's own paths. Going somewhere keeps the viewer's drive choice. */
export function useRouter(): Router {
  const router = useNextRouter();
  const scope = useBrowsingScope();
  return useMemo(() => ({
    ...router,
    push: (href, options) => router.push(imagoAddress(carryScope(href, scope)), options),
    replace: (href, options) => router.replace(imagoAddress(carryScope(href, scope)), options),
    prefetch: (href, options) => router.prefetch(imagoAddress(carryScope(href, scope)), options),
  }), [router, scope]);
}

/** Where the viewer is, as Imago's own path. An address that is not Imago's reads as it is. */
export function usePathname(): string {
  const pathname = useNextPathname();
  // Null outside an App Router tree, whatever Next's types say.
  return pathname === null ? pathname : imagoPathAt(pathname) ?? pathname;
}
