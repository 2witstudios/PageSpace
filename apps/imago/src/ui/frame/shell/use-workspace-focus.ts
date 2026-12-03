import { useLayoutEffect, useRef, type FocusEvent } from 'react';
import type { FocusSlot, layoutFor } from './workspace-layout';

const visibleSlot = '[data-slot]:not([inert])';
const focusableSlots = ['rail', 'list', 'object', 'chat', 'empty']
  .map(name => `[data-slot="${name}"]`).join(',');
const control = '[data-pane-focus], [data-phone-drawer-opener]';

export function useWorkspaceFocus(workspace: ReturnType<typeof layoutFor>) {
  const frameRef = useRef<HTMLDivElement>(null);
  const last = useRef<{ element: HTMLElement; slot: FocusSlot } | null>(null);

  const onFocusCapture = (event: FocusEvent<HTMLDivElement>) => {
    if (!(event.target instanceof HTMLElement)) return;
    const owner = event.target.closest<HTMLElement>('[data-pane-focus-owner]');
    const slot = owner?.dataset.paneFocusOwner ?? event.target.closest<HTMLElement>(focusableSlots)?.dataset.slot;
    last.current = slot && slot in workspace.focusOnExit
      ? { element: event.target, slot: slot as FocusSlot }
      : null;
  };

  useLayoutEffect(() => {
    if (workspace.drawer) return;
    const current = last.current;
    if (current === null || (current.element.isConnected && !current.element.closest('[inert]'))) return;
    const active = document.activeElement;
    if (active !== current.element && active !== document.body) return;
    last.current = null;
    const frame = frameRef.current;
    if (frame === null) return;
    const destination = current.slot === 'list'
      ? frame.querySelector<HTMLElement>('[data-pane-focus="sidebar"]:not([disabled])')
      : current.slot === 'chat'
        ? frame.querySelector<HTMLElement>('[data-pane-focus="ask"]')
        : workspace.phoneAsking
          ? frame.querySelector<HTMLElement>('[data-pane-focus="back"]')
          : null;
    if (destination !== null && !destination.closest('[inert]')) {
      destination.focus({ preventScroll: true });
      return;
    }
    for (const name of [current.slot, ...workspace.focusOnExit[current.slot]]) {
      const next = frame.querySelector<HTMLElement>(`${visibleSlot}[data-slot="${name}"]`);
      if (next !== null) {
        (next.querySelector<HTMLElement>(control) ?? next).focus({ preventScroll: true });
        return;
      }
    }
  });

  return { frameRef, onFocusCapture };
}
