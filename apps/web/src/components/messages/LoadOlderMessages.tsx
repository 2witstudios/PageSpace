'use client';

import { useLayoutEffect, useRef } from 'react';

interface LoadOlderMessagesProps {
  hasMore: boolean;
  loading: boolean;
  /** Loads the page before; calls `beforeShown` just before it is put on screen. */
  onLoad: (beforeShown: () => void) => Promise<void>;
  label?: string;
}

const scrollerOf = (element: Element | null): HTMLElement | null => {
  for (let box = element?.parentElement; box; box = box.parentElement) {
    if (/auto|scroll/.test(getComputedStyle(box).overflowY)) return box;
  }
  return null;
};

/**
 * The button above the first message of a list that has older ones. What the reader is looking at stays
 * where it is when they come in above it; browsers do that by themselves only below the very top, and
 * Safari not at all. Render it also when there are no more: the last page still has to be held.
 */
export function LoadOlderMessages({ hasMore, loading, onLoad, label = 'Load older messages' }: LoadOlderMessagesProps) {
  const row = useRef<HTMLDivElement>(null);
  const place = useRef<{ scroller: HTMLElement; fromEnd: number } | null>(null);

  // After every render, so that it is the one that brought the older messages.
  useLayoutEffect(() => {
    if (!place.current) return;
    const { scroller, fromEnd } = place.current;
    place.current = null;
    scroller.scrollTop = scroller.scrollHeight - fromEnd;
  });

  if (!hasMore) return null;
  const keepPlace = () => {
    const scroller = scrollerOf(row.current);
    if (scroller) place.current = { scroller, fromEnd: scroller.scrollHeight - scroller.scrollTop };
  };
  return (
    <div ref={row} className="flex justify-center py-2">
      <button
        type="button"
        onClick={() => void onLoad(keepPlace)}
        disabled={loading}
        className="text-xs text-muted-foreground hover:text-foreground transition-colors disabled:opacity-50"
      >
        {loading ? 'Loading...' : label}
      </button>
    </div>
  );
}
