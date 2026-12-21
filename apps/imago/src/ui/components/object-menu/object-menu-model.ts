// The object menu's rules, apart from React: which keys open it, how long a press is a long-press,
// and what one entry in it is. Every Imago row (a page, drive, channel, DM, conversation, tab)
// opens its menu the same five ways: its ⋯, right-click, long-press, Shift+F10 and the menu key.

import type { IconName } from '../icon/icon-names';

/** How long a touch must rest before it opens the menu: the platforms' own long-press. */
export const LONG_PRESS_MS = 500;

/** How far a resting finger may drift before the press reads as a scroll, not a long-press. */
export const LONG_PRESS_SLOP_PX = 10;

/** The ContextMenu key, or Shift+F10: the keyboard's right-click. */
export const isMenuKey = (event: { readonly key: string; readonly shiftKey: boolean }): boolean =>
  event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10');

export type Point = { readonly x: number; readonly y: number };

export const movedBeyondSlop = (start: Point, now: Point): boolean =>
  Math.hypot(now.x - start.x, now.y - start.y) > LONG_PRESS_SLOP_PX;

/** The ⋯ trigger's accessible name. */
export const objectMenuLabel = (name: string): string => `Actions for ${name}`;

/** One entry: an action (run once the menu has closed) or a link (opened in place or in a new tab). */
export type ObjectMenuEntry =
  | {
      readonly kind: 'action';
      readonly key: string;
      readonly label: string;
      readonly icon?: IconName;
      readonly danger?: boolean;
      readonly disabled?: boolean;
      /** Void action. Runs after the menu has closed, so a dialog it opens takes focus cleanly. */
      readonly onSelect: () => void;
    }
  | {
      readonly kind: 'link';
      readonly key: string;
      readonly label: string;
      readonly icon?: IconName;
      readonly href: string;
      readonly newTab?: boolean;
    };

/** Entries in groups; a separator falls between groups, and an empty group is dropped. */
export type ObjectMenuGroups = readonly (readonly ObjectMenuEntry[])[];

export const nonEmptyGroups = (groups: ObjectMenuGroups): ObjectMenuGroups => groups.filter((group) => group.length > 0);
