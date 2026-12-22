import NextLink from 'next/link';
import type { ComponentProps } from 'react';
import { withBasePath } from './base-path';

type LinkProps = ComponentProps<typeof NextLink>;

/** next/link for Imago's mount-relative hrefs. */
export default function Link({ href, ...props }: LinkProps) {
  const mounted = typeof href === 'string'
    ? withBasePath(href)
    : { ...href, ...(typeof href.pathname === 'string' && { pathname: withBasePath(href.pathname) }) };
  return <NextLink href={mounted} {...props} />;
}
