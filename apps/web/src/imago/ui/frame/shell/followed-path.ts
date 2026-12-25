import type { MouseEvent } from 'react';
import { imagoPathAt } from '@pagespace/lib/imago/imago-routes';

/**
 * Where a plain press on a link will take this window, as Imago's own path with its query; null for
 * anything else: no link, a new tab, a download, another site, or a screen that is not Imago's.
 * For a bubbling handler: a row that swallows a press (the end of a long press) stops it on the way
 * down, and `defaultPrevented` says nothing, since Next's link always sets it.
 */
export const followedPath = (event: MouseEvent): string | null => {
  if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return null;
  const link = event.target instanceof Element ? event.target.closest<HTMLAnchorElement>('a[href]') : null;
  if (link === null || link.origin !== window.location.origin || link.hasAttribute('download')) return null;
  if (link.target !== '' && link.target !== '_self') return null;
  const path = imagoPathAt(link.pathname);
  return path === null ? null : `${path}${link.search}`;
};
