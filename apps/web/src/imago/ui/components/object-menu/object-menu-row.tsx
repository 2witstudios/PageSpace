'use client';

import { createContext, useContext, useState, type HTMLAttributes, type ReactNode, type SyntheticEvent } from 'react';
import { cn } from '../../cn';
import { objectMenuRowClass } from './object-menu-class';
import { useObjectMenu, type ObjectMenuGestures, type ObjectMenuState } from './use-object-menu';

const RowMenuContext = createContext<ObjectMenuState | null>(null);

/**
 * The open state of the menu inside an ObjectMenuRow, or a state of the menu's own outside one:
 * a menu placed anywhere in its row (a table's last cell, beside a link) opens from the row.
 */
export function useRowMenuState(): ObjectMenuState {
  const row = useContext(RowMenuContext);
  const [open, setOpen] = useState(false);
  return row ?? { open, setOpen };
}

export type ObjectMenuRowProps = Omit<HTMLAttributes<HTMLElement>, 'children'> & {
  /** The element the row is: a list item, a table row or a plain div. */
  readonly as?: 'div' | 'li' | 'tr';
  readonly children: ReactNode;
  /** Data attributes the row carries (a page type, a test hook). */
  readonly [data: `data-${string}`]: string | undefined;
};

/** Runs the row's own handler, then the gesture's, unless the row's prevented it. */
const both =
  <E extends SyntheticEvent<HTMLElement>>(own: ((event: E) => void) | undefined, gesture: (event: E) => void) =>
  (event: E): void => {
    own?.(event);
    if (!event.defaultPrevented) gesture(event);
  };

const merge = (props: HTMLAttributes<HTMLElement>, gestures: ObjectMenuGestures): ObjectMenuGestures => ({
  onContextMenu: both(props.onContextMenu, gestures.onContextMenu),
  onKeyDown: both(props.onKeyDown, gestures.onKeyDown),
  onPointerDown: both(props.onPointerDown, gestures.onPointerDown),
  onPointerMove: both(props.onPointerMove, gestures.onPointerMove),
  onPointerUp: both(props.onPointerUp, gestures.onPointerUp),
  onPointerCancel: both(props.onPointerCancel, gestures.onPointerCancel),
  onClickCapture: both(props.onClickCapture, gestures.onClickCapture),
});

/**
 * A row that opens one object menu five ways: its ⋯ (the ObjectMenu inside it), right-click,
 * long-press on touch, Shift+F10 and the menu key. It is a `group`, so its ⋯ shows while it is
 * hovered or holds focus. Handlers the row passes for the same events run first.
 */
export function ObjectMenuRow({ as: Element = 'div', className, children, ...props }: ObjectMenuRowProps) {
  const { open, setOpen, gestures } = useObjectMenu();
  return (
    <RowMenuContext.Provider value={{ open, setOpen }}>
      <Element {...props} className={cn(objectMenuRowClass, className)} {...merge(props, gestures)}>
        {children}
      </Element>
    </RowMenuContext.Provider>
  );
}
