import NextLink from 'next/link';
import type { ComponentProps } from 'react';
import { imagoAddress } from '@pagespace/lib/imago/imago-routes';

type LinkProps = ComponentProps<typeof NextLink>;

/** next/link for Imago's own paths ('/<drive>/files'), linked at their browser addresses. */
export default function Link({ href, ...props }: LinkProps) {
  const mounted = typeof href === 'string'
    ? imagoAddress(href)
    : { ...href, ...(typeof href.pathname === 'string' && { pathname: imagoAddress(href.pathname) }) };
  return <NextLink href={mounted} {...props} />;
}
