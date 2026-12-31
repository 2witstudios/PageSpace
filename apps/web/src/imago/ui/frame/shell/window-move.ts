'use client';

import { useEffect, useState } from 'react';

/** The part of the desktop shell's bridge a double-click needs. Every installed version has it. */
type ZoomBridge = { readonly electron?: { readonly window?: { readonly toggleMaximize?: () => Promise<void> } } };

type PlatformHints = { readonly platform?: string; readonly platformVersion?: string };
type HintedNavigator = {
  readonly userAgentData?: { readonly getHighEntropyValues?: (hints: string[]) => Promise<PlatformHints> };
};

/**
 * Whether macOS may refuse to drag a window that draws its own title bar. From 27.2 on, AppKit's
 * `performWindowDragWithEvent:`, which Chromium calls for every `app-region: drag` press, can end
 * at once ("Window move completed without beginning") for every app in the login session, and the
 * page never sees the press. There is no upper bound: refusals are still reported on 27.3.
 */
export const macRefusesWindowDrags = ({ platform, platformVersion }: PlatformHints): boolean => {
  if (platform !== 'macOS') return false;
  const [major = 0, minor = 0] = (platformVersion ?? '').split('.').map(Number);
  return major > 27 || (major === 27 && minor >= 2);
};

/** What the desktop shell marks as draggable (apps/desktop/src/main/desktop-css.ts), and what it exempts. */
const DRAG_AREA =
  '[data-desktop-frame]:not([data-tier="phone"]) :is([data-desktop-drag], [data-desktop-mac-drag])';
const EXEMPT =
  'a, button, input, select, textarea, summary, [role="button"], [role="tab"], [role="menu"], [role="dialog"], [role="listbox"], [data-tab-path]';

/** Whether a press on `target` drags the window: it is on empty chrome, not on a control in it. */
export const isWindowDragArea = (target: EventTarget | null): boolean =>
  target instanceof Element && target.closest(DRAG_AREA) !== null && target.closest(EXEMPT) === null;

/** How far the pointer goes before a press is a drag, so a click never nudges the window. */
const SLOP = 3;

type Press = {
  readonly pointerId: number;
  readonly pointerX: number;
  readonly pointerY: number;
  readonly windowX: number;
  readonly windowY: number;
  readonly moving: boolean;
};

/**
 * Moves the window with the pointer from its empty chrome, and zooms it on a double-click, as
 * the native title bar would. Each move is measured from the press, so a stretch in which the
 * window is held at the screen’s edge adds no drift. In fullscreen Electron ignores the move.
 * Returns the cleanup.
 */
export function moveWindowWithPointer(win: Window): () => void {
  const doc = win.document;
  let press: Press | null = null;

  const onDown = (event: PointerEvent) => {
    press = null;
    if (event.button !== 0 || !event.isPrimary || event.ctrlKey || !isWindowDragArea(event.target)) return;
    // Keeps the drag's events coming once the pointer is outside the window.
    (event.target as Element).setPointerCapture?.(event.pointerId);
    press = {
      pointerId: event.pointerId,
      pointerX: event.screenX,
      pointerY: event.screenY,
      windowX: win.screenX,
      windowY: win.screenY,
      moving: false,
    };
  };
  const onMove = (event: PointerEvent) => {
    if (press === null || event.pointerId !== press.pointerId) return;
    if ((event.buttons & 1) === 0) {
      press = null;
      return;
    }
    const dx = event.screenX - press.pointerX;
    const dy = event.screenY - press.pointerY;
    if (!press.moving && Math.hypot(dx, dy) < SLOP) return;
    press = { ...press, moving: true };
    win.moveTo(press.windowX + dx, press.windowY + dy);
  };
  const onEnd = () => {
    press = null;
  };
  // A native drag reaches no page, so it neither selects text nor takes focus from a field.
  const onMouseDown = (event: MouseEvent) => {
    if (event.button === 0 && isWindowDragArea(event.target)) event.preventDefault();
  };
  const onDoubleClick = (event: MouseEvent) => {
    if (isWindowDragArea(event.target)) void (win as ZoomBridge).electron?.window?.toggleMaximize?.();
  };

  doc.addEventListener('pointerdown', onDown);
  doc.addEventListener('pointermove', onMove);
  doc.addEventListener('pointerup', onEnd);
  doc.addEventListener('pointercancel', onEnd);
  doc.addEventListener('mousedown', onMouseDown);
  doc.addEventListener('dblclick', onDoubleClick);
  return () => {
    doc.removeEventListener('pointerdown', onDown);
    doc.removeEventListener('pointermove', onMove);
    doc.removeEventListener('pointerup', onEnd);
    doc.removeEventListener('pointercancel', onEnd);
    doc.removeEventListener('mousedown', onMouseDown);
    doc.removeEventListener('dblclick', onDoubleClick);
  };
}

/**
 * Whether the page, rather than macOS, moves the desktop window. The frame is then marked
 * `data-page-moves-window`, which turns its native drag regions off (theme/frame.css) so the
 * presses reach the page. Everywhere else the native drag stays, with its tiling and Spaces.
 */
export function usePageMovesWindow(desktopFrame: boolean): boolean {
  const [refused, setRefused] = useState(false);
  useEffect(() => {
    if (!desktopFrame) return;
    let live = true;
    // The user-agent string freezes the macOS version at 10.15.7; only this hint has the real one.
    (navigator as HintedNavigator).userAgentData?.getHighEntropyValues?.(['platformVersion']).then(
      (hints) => {
        if (live) setRefused(macRefusesWindowDrags(hints));
      },
      () => undefined,
    );
    return () => {
      live = false;
    };
  }, [desktopFrame]);
  const moves = desktopFrame && refused;
  useEffect(() => (moves ? moveWindowWithPointer(window) : undefined), [moves]);
  return moves;
}
