'use client';

import type { ButtonHTMLAttributes, Ref } from 'react';
import { objectMenuAnchorClass } from './object-menu-class';

export type MenuAnchorProps = Omit<ButtonHTMLAttributes<HTMLButtonElement>, 'children' | 'type'> & {
  readonly ref?: Ref<HTMLButtonElement>;
};

/**
 * The 1px button an object menu anchors to where the object (a tab, a rail tile, the drive tile)
 * has no room for a ⋯: the menu opens from the object's own right-click, long-press, Shift+F10
 * and menu key, and Radix places it at the object's corner. It only positions the menu, so it is
 * out of the tab order and hidden from assistive technology (inside a tablist a button may not
 * sit at all); the object itself is what a keyboard or screen reader reaches.
 */
export function MenuAnchor({ ref, ...radix }: MenuAnchorProps) {
  return <button ref={ref} type="button" tabIndex={-1} aria-hidden="true" className={objectMenuAnchorClass} {...radix} />;
}
