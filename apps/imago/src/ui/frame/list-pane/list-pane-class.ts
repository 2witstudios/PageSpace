import type { ListPane } from '../stage/stage';

/**
 * How a section's left pane is presented: `list` and `tree` are the shell's column (the wide
 * stage-2 pane, the narrow one beside an object); `drawer` is the same pane under the phone
 * drawer's section rows, with no Close sidebar and no column rule.
 */
export type PaneVariant = Exclude<ListPane, 'closed'> | 'drawer';

/**
 * The shell Pane owns column geometry for docked lists, trees and overlay sheets.
 * Its content fills that allocation so headers, filters and rows follow a resize.
 * In the drawer it sits on the page ground below the spine block.
 */
export const listPaneClass = (variant: PaneVariant): string =>
  variant === 'drawer'
    ? 'flex min-h-0 w-full min-w-0 flex-1 flex-col bg-background'
    : 'flex h-full w-full min-w-0 flex-1 flex-col bg-shell-well pane-overlay:bg-tint phone:bg-tint';

/**
 * The pane's body scrolls under its head (SPEC v2: padding 10px 8px). On a phone nothing sits
 * under it, so its scroll end clears the home indicator.
 */
const scrollBodyClass = 'flex min-h-0 flex-1 flex-col gap-px overflow-y-auto px-2 py-2 scrollbar-thin';
export const listBodyClass = `${scrollBodyClass} phone:phone-safe-bottom`;

/** The body for a variant: in the drawer the footer under the list already clears the home indicator. */
export const listBodyClassFor = (variant: PaneVariant): string =>
  variant === 'drawer' ? scrollBodyClass : listBodyClass;
