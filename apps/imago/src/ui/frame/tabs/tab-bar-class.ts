import { cn } from '../../cn';

/** The 40px open-pages strip across the top of the stage sheet (SPEC v3.3). */
export const tabBarClass =
  'flex h-tab-bar flex-none items-center gap-1 border-b-0 bg-shell-well px-2';

/** Back, Forward and New tab: 28px ghost controls (44px on touch, from the token). */
export const tabControlClass =
  'flex size-head-control flex-none cursor-pointer items-center justify-center self-center rounded-md border-0 bg-transparent text-ink-muted hover:bg-fill disabled:cursor-default disabled:text-ink-faint disabled:hover:bg-transparent';

/** The open pages themselves: the tablist, which shrinks so the tabs do. */
export const tabListClass = 'flex min-w-0 items-center gap-1';

/**
 * Open pages sit as pills in the trough, with the active one raised. A pinned tab (IMX-6.6) is
 * its icon alone, so it keeps its own small width.
 */
export const tabClass = (selected: boolean, pinned = false): string =>
  cn(
    'group relative flex h-head-control items-center gap-1 rounded-lg text-sm touch-callout-none',
    pinned ? 'flex-none px-2' : 'min-w-tab-min shrink basis-tab-max pr-1 pl-3',
    selected ? 'bg-center-sheet font-semibold text-ink shadow-1' : 'text-ink-muted hover:bg-fill',
  );

export const tabLinkClass =
  'flex h-full min-w-0 flex-1 items-center gap-2 text-inherit no-underline hover:no-underline';

export const tabTitleClass = 'min-w-0 truncate';

/**
 * A tab's ×, shown on the active tab and on hover or focus. A touch screen has no hover, so an
 * inactive tab's × leaves the layout there rather than sit invisible but tappable over the tab,
 * as Safari's iPad tabs do: tap a tab to open it, then close it.
 */
export const tabCloseClass = (selected: boolean): string =>
  cn(
    'flex size-tab-close flex-none cursor-pointer items-center justify-center rounded-sm border-0 bg-transparent text-ink-muted hover:bg-fill focus-visible:opacity-100',
    selected ? 'opacity-100' : 'opacity-0 group-hover:opacity-100 touch:hidden',
  );
