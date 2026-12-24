'use client';

import { useCallback, useEffect, useRef, useState, type KeyboardEvent, type MouseEvent, type PointerEvent } from 'react';
import { LONG_PRESS_MS, isMenuKey, movedBeyondSlop, type Point } from './object-menu-model';

/** The handlers a row spreads to open its menu by right-click, long-press, Shift+F10 and the menu key. */
export type ObjectMenuGestures = {
  readonly onContextMenu: (event: MouseEvent<HTMLElement>) => void;
  readonly onKeyDown: (event: KeyboardEvent<HTMLElement>) => void;
  readonly onPointerDown: (event: PointerEvent<HTMLElement>) => void;
  readonly onPointerMove: (event: PointerEvent<HTMLElement>) => void;
  readonly onPointerUp: (event: PointerEvent<HTMLElement>) => void;
  readonly onPointerCancel: (event: PointerEvent<HTMLElement>) => void;
  readonly onClickCapture: (event: MouseEvent<HTMLElement>) => void;
};

export type ObjectMenuState = {
  readonly open: boolean;
  /** Void action: opens or closes the menu. */
  readonly setOpen: (open: boolean) => void;
};

/** A field the menu key must not steal: text editing keeps Shift+F10 for itself. */
const isEditable = (target: EventTarget): boolean =>
  target instanceof HTMLElement &&
  (target.isContentEditable || target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.tagName === 'SELECT');

/**
 * An event that started in the row's own DOM. React bubbles events from portalled children (the
 * dialogs a row's menu opens) up the component tree, so a right-click or long-press inside one
 * would otherwise reach the row.
 */
const fromRow = (event: { readonly target: EventTarget; readonly currentTarget: EventTarget }): boolean =>
  event.target instanceof Node && event.currentTarget instanceof Node && event.currentTarget.contains(event.target);

/**
 * The gestures that open a row's menu besides its ⋯. Only events that start in the row itself
 * count: one from a dialog the row portals out keeps its own behaviour (the browser's menu in a
 * text field). A long-press is a touch held still for
 * LONG_PRESS_MS; the click its release would make is swallowed, so the row does not also open.
 */
export function useObjectMenuGestures(openMenu: () => void): ObjectMenuGestures {
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const start = useRef<Point | null>(null);
  const pressed = useRef(false);

  const cancel = useCallback(() => {
    if (timer.current !== null) clearTimeout(timer.current);
    timer.current = null;
    start.current = null;
  }, []);
  useEffect(() => cancel, [cancel]);

  return {
    onContextMenu: (event) => {
      if (!fromRow(event)) return;
      event.preventDefault();
      cancel();
      openMenu();
    },
    onKeyDown: (event) => {
      if (!fromRow(event) || !isMenuKey(event) || isEditable(event.target)) return;
      event.preventDefault();
      openMenu();
    },
    onPointerDown: (event) => {
      pressed.current = false;
      if (event.pointerType !== 'touch' || !fromRow(event)) return;
      cancel();
      start.current = { x: event.clientX, y: event.clientY };
      timer.current = setTimeout(() => {
        timer.current = null;
        pressed.current = true;
        openMenu();
      }, LONG_PRESS_MS);
    },
    onPointerMove: (event) => {
      if (start.current !== null && movedBeyondSlop(start.current, { x: event.clientX, y: event.clientY })) cancel();
    },
    onPointerUp: () => {
      cancel();
      // A released long-press often sends no click (iOS without a callout, Android after its own
      // contextmenu): forget it once the click that may follow has had its turn.
      if (pressed.current) setTimeout(() => {
        pressed.current = false;
      }, 0);
    },
    onPointerCancel: cancel,
    onClickCapture: (event) => {
      // A keyboard click (Enter on the link) has no pointer behind it, so it is never a long-press.
      if (!pressed.current || event.detail === 0) return;
      pressed.current = false;
      event.preventDefault();
      event.stopPropagation();
    },
  };
}

/** A menu's open state with the gestures that open it. */
export function useObjectMenu(): ObjectMenuState & { readonly gestures: ObjectMenuGestures } {
  const [open, setOpen] = useState(false);
  const gestures = useObjectMenuGestures(() => setOpen(true));
  return { open, setOpen, gestures };
}
