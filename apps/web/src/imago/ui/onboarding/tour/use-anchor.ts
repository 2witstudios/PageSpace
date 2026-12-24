'use client';

import { useEffect, useState } from 'react';

export type Anchor = { readonly selector: string; readonly top: number; readonly left: number; readonly width: number; readonly height: number };

/** On screen, and something the viewer can use: a folded pane is still in the page, inert. */
const boxOf = (selector: string): Anchor | null => {
  for (const element of document.querySelectorAll(selector)) {
    if (element.closest('[inert], [aria-hidden="true"]') !== null) continue;
    const { top, left, width, height } = element.getBoundingClientRect();
    if (width > 0 && height > 0) return { selector, top, left, width, height };
  }
  return null;
};

const same = (a: Anchor | null, b: Anchor | null): boolean =>
  a === b || (a !== null && b !== null && a.selector === b.selector && a.top === b.top && a.left === b.left && a.width === b.width && a.height === b.height);

const EVERY = 120;

/**
 * Where the first of these parts is, followed while the panes move, resize or come and go.
 * Looked up on a short timer: the parts belong to other components, which mount them when
 * they load, and no single observer covers a pane being replaced.
 */
export function useAnchor(selectors: readonly string[]): Anchor | null {
  const [found, setFound] = useState<Anchor | null>(null);
  const wanted = selectors.join('\n');
  useEffect(() => {
    const look = () => {
      const next = wanted === '' ? null : wanted.split('\n').reduce<Anchor | null>((hit, selector) => hit ?? boxOf(selector), null);
      setFound((current) => (same(current, next) ? current : next));
    };
    look();
    const timer = window.setInterval(look, EVERY);
    return () => window.clearInterval(timer);
  }, [wanted]);
  return found;
}
