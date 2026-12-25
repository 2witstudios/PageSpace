'use client';

import { createContext, useContext, useLayoutEffect, useMemo, useRef, type ReactNode } from 'react';
import { useScrollPositions } from './sidebar-controls';

const ScrollId = createContext<string | null>(null);

/** Names the list inside for its scroll position: its section and drive choice. */
export function ListScroll({ id, children }: { readonly id: string; readonly children: ReactNode }) {
  return <ScrollId.Provider value={id}>{children}</ScrollId.Provider>;
}

const VIEWER_INPUT = ['wheel', 'touchmove', 'pointerdown', 'keydown'] as const;

/**
 * A list's scrolling body, which comes back where the viewer left it: after another section, after
 * the page it opened. The phone drawer scrolls its list itself, from the top. Rows can load after the
 * list shows, so it keeps reaching for its place until it gets there or the viewer scrolls it themselves.
 */
export function ListBody({ className, children }: { readonly className: string; readonly children: ReactNode }) {
  const positions = useScrollPositions();
  const id = useContext(ScrollId);
  const ref = useRef<HTMLDivElement>(null);
  const kept = useMemo(() => (id === null ? null : { read: () => positions.get(id) ?? 0, write: (top: number) => void positions.set(id, top) }), [id, positions]);

  useLayoutEffect(() => {
    const body = ref.current;
    if (body === null || kept === null) return;
    let reaching = false;
    const reach = () => {
      if (!reaching) return;
      body.scrollTop = kept.read();
      if (body.scrollTop >= kept.read()) reaching = false;
    };
    const restore = () => { reaching = true; reach(); };
    const settle = () => { reaching = false; };
    // A list folded away or behind a page is not being scrolled by anyone.
    const save = () => { if (!reaching && body.closest('[inert]') === null) kept.write(body.scrollTop); };
    restore();
    const rows = new MutationObserver(reach);
    rows.observe(body, { childList: true, subtree: true });
    // A folded pane has no width, which can lose its place: take it again when it opens.
    let folded = false;
    const size = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(() => {
      const now = body.clientWidth === 0;
      if (folded && !now) restore();
      folded = now;
    });
    size?.observe(body);
    body.addEventListener('scroll', save, { passive: true });
    for (const input of VIEWER_INPUT) body.addEventListener(input, settle, { passive: true });
    return () => {
      rows.disconnect();
      size?.disconnect();
      body.removeEventListener('scroll', save);
      for (const input of VIEWER_INPUT) body.removeEventListener(input, settle);
    };
  }, [kept]);

  return <div ref={ref} className={className}>{children}</div>;
}
