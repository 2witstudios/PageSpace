'use client';

import { useEffect, useState, type ReactNode } from 'react';
import type { SlotLayout, WorkspaceSlot } from '../shell/workspace-layout';
import { renderPane } from './pane.render';

type Snapshot = { readonly layout: SlotLayout; readonly content: ReactNode };

/** Keep an outgoing surface painted until the slot reaches its new bounds. */
export function Pane({ layout, slot, retain = true, children }: {
  readonly layout: SlotLayout;
  readonly slot: WorkspaceSlot;
  readonly retain?: boolean;
  readonly children: ReactNode;
}) {
  const [held, setHeld] = useState<Snapshot | null>(null);
  const [last, setLast] = useState<Snapshot>({ layout, content: children });
  if (last.layout !== layout || last.content !== children) {
    if (retain && last.layout.placement !== 'hidden' && layout.placement === 'hidden') setHeld(last);
    if ((!retain || layout.placement !== 'hidden') && held !== null) setHeld(null);
    setLast({ layout, content: children });
  }
  useEffect(() => {
    if (held === null) return;
    if (window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) {
      setHeld(null);
      return;
    }
    // Some exits have no distance (or motion is reduced), so no transition event is required.
    const timer = window.setTimeout(() => setHeld(current => current === held ? null : current), 340);
    return () => window.clearTimeout(timer);
  }, [held]);
  return renderPane({
    layout,
    slot,
    raised: layout.placement === 'overlay' || held?.layout.placement === 'overlay',
    content: retain && held !== null ? held.content : children,
  });
}
