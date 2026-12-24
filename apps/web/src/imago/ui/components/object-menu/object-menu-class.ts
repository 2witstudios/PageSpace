import { cn } from '../../cn';

/**
 * The row that owns an object menu: a `group`, so its ⋯ shows when the row is hovered or holds
 * focus, and no iOS callout on a long-press, which would cover the menu.
 */
export const objectMenuRowClass = 'group touch-callout-none';

/**
 * The row's ⋯: a 32px quiet square, hidden until the row is hovered or focused (so a list stays
 * quiet) and always shown on a touch screen, which has no hover, and while its menu is open.
 */
export const objectMenuTriggerClass =
  'inline-flex size-8 flex-none cursor-pointer items-center justify-center rounded-md bg-transparent text-ink-muted opacity-0 transition-opacity duration-120 ease-standard hover:bg-surface-overlay hover:text-ink focus-visible:opacity-100 group-hover:opacity-100 group-focus-within:opacity-100 aria-expanded:opacity-100 touch:opacity-100';

/** A separator between a menu's groups. */
export const objectMenuSeparatorClass = 'my-1 h-px bg-hairline';

/**
 * One entry: the popover menu's row (popover-class menuItemClass), lit while the pointer or the
 * keyboard is on it; a destructive entry (Trash, Delete) takes the danger ink.
 */
export const objectMenuItemClass = (danger: boolean): string =>
  cn(
    'flex w-full cursor-pointer items-center gap-2 rounded-md px-2 py-row-y text-left text-sm no-underline outline-none hover:bg-surface-overlay hover:no-underline focus-visible:bg-surface-overlay data-highlighted:bg-surface-overlay data-disabled:cursor-default data-disabled:opacity-40',
    danger ? 'text-status-danger' : 'text-ink',
  );

/** An entry's leading icon. */
export const objectMenuIconClass = 'flex-none text-ink-muted';

/** The hidden button a menu anchors to where its object has no room for a ⋯ (MenuAnchor). */
export const objectMenuAnchorClass = 'sr-only';
