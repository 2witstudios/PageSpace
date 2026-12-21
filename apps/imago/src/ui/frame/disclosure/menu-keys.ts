// The keys a hand-rolled menu answers the way a native one does: Down and Up
// walk its items, wrapping; Home and End jump to the ends. A disabled item
// (aria-disabled) is passed over. Escape and closing are the menu's own:
// useDisclosure handles them for a <details> menu.

/** A menu's enabled items, in order. */
const ITEM = '[role="menuitem"]:not([aria-disabled="true"])';

/**
 * Where a key moves focus among `count` items from index `at` (-1 when focus is on none of
 * them); null for a key that does not move it, or a menu with no items.
 */
export const menuStep = (key: string, at: number, count: number): number | null => {
  if (count === 0) return null;
  switch (key) {
    case 'ArrowDown':
      return (at + 1) % count;
    case 'ArrowUp':
      return at < 0 ? count - 1 : (at - 1 + count) % count;
    case 'Home':
      return 0;
    case 'End':
      return count - 1;
    default:
      return null;
  }
};

/** Moves focus within `root`'s items for `key`; true when the key was a menu move (so the caller prevents its default). */
export const moveMenuFocus = (root: HTMLElement, key: string): boolean => {
  const items = [...root.querySelectorAll<HTMLElement>(ITEM)];
  const at = items.findIndex((item) => item === document.activeElement);
  const to = menuStep(key, at, items.length);
  if (to === null) return false;
  items[to]?.focus();
  return true;
};

/** Focuses `root`'s first enabled item, as a menu does when it opens. */
export const focusFirstMenuItem = (root: HTMLElement | null): void => {
  root?.querySelector<HTMLElement>(ITEM)?.focus();
};
