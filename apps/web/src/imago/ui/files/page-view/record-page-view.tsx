'use client';

import { useEffect } from 'react';
import { useSWRConfig } from 'swr';
import { useApiClient } from '@/imago/api/swr-provider';
import type { TreePage } from '@/imago/retained/hooks/usePageTree';
import { RECENTS } from '../recents/recents';

export const pageViewPath = (pageId: string): string => `/api/pages/${encodeURIComponent(pageId)}/view`;

/** The tree the Files pane draws, as retained usePageTree keys it. */
const treeKey = (driveId: string): string => `/api/drives/${encodeURIComponent(driveId)}/pages`;

/** The tree with one page's changed dot cleared; the same tree when it has none. */
export const withoutChangedDot = (pages: TreePage[], pageId: string): TreePage[] => {
  let cleared = false;
  const next = pages.map((page) => {
    const children = page.children?.length ? withoutChangedDot(page.children, pageId) : page.children;
    const seen = page.id === pageId && page.hasChanges === true;
    if (!seen && children === page.children) return page;
    cleared = true;
    return { ...page, children, ...(seen && { hasChanges: false }) };
  });
  return cleared ? next : pages;
};

/**
 * Records that the viewer opened a page (IMX-3.20), once per opening: Recents and Pulse read it, and
 * it is what clears the page's changed dot. Drawn with a page once it is known to be the viewer's to
 * see. A view that could not be recorded costs only that, so it says nothing.
 */
export function RecordPageView({ driveId, pageId }: { readonly driveId: string; readonly pageId: string }): null {
  const client = useApiClient();
  const { cache, mutate } = useSWRConfig();
  useEffect(() => {
    void (async () => {
      try {
        await client.apiFetch(pageViewPath(pageId), { method: 'POST' });
      } catch {
        return;
      }
      void mutate(RECENTS);
      // A tree still on its way must not be touched: SWR would drop its answer.
      const key = treeKey(driveId);
      if (cache.get(key)?.data === undefined) return;
      void mutate<TreePage[]>(key, (pages) => pages && withoutChangedDot(pages, pageId), { revalidate: false });
    })();
  }, [cache, client, driveId, mutate, pageId]);
  return null;
}
