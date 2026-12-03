'use client';

import { useEffect, useState, type ReactNode } from 'react';
import type { SlotLayout, WorkspaceSlot } from '../shell/workspace-layout';
import { renderPane } from './pane.render';

type MiddleSurface = 'sheet' | 'plain' | 'phone';
type Snapshot = { readonly layout: SlotLayout; readonly content: ReactNode; readonly middle: MiddleSurface | undefined };

/** Keep an outgoing surface painted until the slot reaches its new bounds. */
export function Pane({ layout, slot, retain = true, middle, children }: {
  readonly layout: SlotLayout;
  readonly slot: WorkspaceSlot;
  readonly retain?: boolean;
  readonly middle?: MiddleSurface;
  readonly children: ReactNode;
}) {
  const [held, setHeld] = useState<Snapshot | null>(null);
  const [last, setLast] = useState<Snapshot>({ layout, content: children, middle });
  if (last.layout !== layout || last.content !== children || last.middle !== middle) {
    if (retain && last.layout.placement !== 'hidden' && layout.placement === 'hidden') setHeld(last);
    if ((!retain || layout.placement !== 'hidden') && held !== null) setHeld(null);
    setLast({ layout, content: children, middle });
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
    middle: middle !== undefined,
    // The same wrapper stays mounted when chat docks or crosses the phone breakpoint.
    floating: middle === 'sheet' ? 'open' : middle === 'plain' && held?.middle === 'sheet' ? 'closing' : undefined,
    content: retain && held !== null ? held.content : children,
  });
}
