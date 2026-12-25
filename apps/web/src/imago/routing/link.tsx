'use client';

import NextLink from 'next/link';
import type { ComponentProps } from 'react';
import { imagoAddress } from '@pagespace/lib/imago/imago-routes';
import { useBrowsingScope } from '@/imago/ui/frame/drives/browsing-scope';
import { carryScope } from '@/imago/ui/frame/drives/section-scope';

type LinkProps = ComponentProps<typeof NextLink>;

/** next/link for Imago's own paths ('/<drive>/files'), linked at their browser addresses. Following one keeps the viewer's drive choice. */
export default function Link({ href, ...props }: LinkProps) {
  const scope = useBrowsingScope();
  const mounted = typeof href === 'string'
    ? imagoAddress(carryScope(href, scope))
    : { ...href, ...(typeof href.pathname === 'string' && { pathname: imagoAddress(href.pathname) }) };
  return <NextLink href={mounted} {...props} />;
}
