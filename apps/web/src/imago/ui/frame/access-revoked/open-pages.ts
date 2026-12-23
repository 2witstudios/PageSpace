import { useEffect, useMemo } from 'react';
import type { Middleware } from 'swr';
import { create } from 'zustand';
import { signalAccess } from '@/imago/lib/access-signals';

/** How many mounted views read each page: the main view, its tab, a Console pane. */
const useOpenPagesStore = create<{ readonly views: Readonly<Record<string, number>> }>(() => ({ views: {} }));

const count = (pageId: string, change: 1 | -1) =>
  useOpenPagesStore.setState(({ views }) => {
    const { [pageId]: before = 0, ...others } = views;
    const after = before + change;
    return { views: after > 0 ? { ...others, [pageId]: after } : others };
  });

/** The pages on screen or in a tab, in a stable order. */
export const useOpenPageIds = (): readonly string[] => {
  const ids = useOpenPagesStore((state) => Object.keys(state.views).sort().join('\n'));
  return useMemo(() => (ids === '' ? [] : ids.split('\n')), [ids]);
};

/** The page a cache key loads (pageKey), or null for any other key, its sub-resources included. */
export const pageIdOfKey = (key: unknown): string | null => {
  const id = typeof key === 'string' ? /^\/api\/pages\/([^/?#]+)$/.exec(key)?.[1] : undefined;
  return id === undefined ? null : decodeURIComponent(id);
};

/**
 * SWR middleware for the shell. Every view of a page loads it under the same key, so this is
 * where the shell learns which pages are open without each view having to say, and where a page
 * that was showing is refused when SWR next asks for it (on focus, say).
 */
export const trackOpenPages: Middleware = (useSWRNext) => (key, fetcher, config) => {
  const result = useSWRNext(key, fetcher, config);
  const pageId = pageIdOfKey(key);
  useEffect(() => {
    if (pageId === null) return;
    count(pageId, 1);
    return () => count(pageId, -1);
  }, [pageId]);
  // Read only for a page: SWR re-renders a caller for the fields it has read.
  const refused = pageId !== null && result.error !== undefined && result.data !== undefined;
  useEffect(() => {
    if (refused && pageId !== null) signalAccess({ kind: 'read-refused', pageId });
  }, [refused, pageId]);
  return result;
};
