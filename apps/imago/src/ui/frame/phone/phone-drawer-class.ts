import { cn } from '../../cn';

/** The layer over the whole phone frame while the drawer is open: the scrim, the panel on its left. */
export const phoneDrawerLayerClass = 'absolute inset-0 z-popover';

/** The scrim behind the drawer: a tap anywhere on it closes the drawer. */
export const phoneDrawerScrimClass = 'absolute inset-0 cursor-default border-0 bg-fill p-0';

/** The drawer: min(328px, 85vw) wide, full height, sliding in from the left edge. */
export const phoneDrawerClass =
  'absolute inset-y-0 left-0 flex w-phone-drawer flex-col overflow-hidden bg-background shadow-sheet outline-none phone-drawer-motion';

/** The spine block at the top: the drive row and the section rows, on the spine's blue, from under the status bar. */
export const phoneDrawerSpineClass = 'flex flex-none flex-col gap-1 bg-spine px-2 pb-2 text-spine-on phone-safe-top';

/** The drive switcher and Search. */
export const phoneDrawerDriveRowClass = 'flex h-phone-head items-center gap-1';

/** The drive switcher: its mark, the drive's name, a chevron. */
export const phoneDrawerSwitchClass =
  'flex h-phone-hit min-w-0 flex-1 cursor-pointer items-center gap-2 rounded-lg border-0 bg-transparent pr-2 pl-1 text-left text-spine-on hover:bg-spine-hover';

export const phoneDrawerSwitchTileShapeClass = 'grid size-spine-avatar flex-none place-items-center rounded-lg text-sm font-bold';

/* A drive that chose no color keeps the spine tile's light fill on the blue. */
export const phoneDrawerSwitchTileFillClass = 'bg-spine-tile text-spine';

export const phoneDrawerSwitchNameClass = 'min-w-0 flex-1 truncate text-base font-semibold';

/** A 44px control on the spine block: Search. */
export const phoneDrawerSpineControlClass =
  'flex size-phone-hit flex-none cursor-pointer items-center justify-center rounded-lg border-0 bg-transparent text-spine-on hover:bg-spine-hover';

export const phoneDrawerRowsClass = 'm-0 flex list-none flex-col gap-px p-0';

/**
 * One section row (Imago's rail tile laid sideways): 44px, icon, label and count. The selected one
 * takes the spine's active fill; the rest sit quieter on the blue; with no drive they are disabled.
 */
export const phoneDrawerRowClass = (selected: boolean, enabled = true): string =>
  cn(
    'flex h-phone-row w-full items-center gap-3 rounded-lg border-0 px-3 text-left text-base no-underline hover:no-underline',
    selected
      ? 'bg-spine-active font-semibold text-spine-on'
      : cn('bg-transparent font-medium text-spine-quiet', enabled ? 'cursor-pointer hover:bg-spine-hover' : 'cursor-default opacity-60'),
  );

export const phoneDrawerRowLabelClass = 'min-w-0 flex-1 truncate';

/** A row's count, in the spine marker's blue: hidden at zero, "99+" past 99. */
export const phoneDrawerCountClass =
  'flex h-spine-count min-w-spine-count flex-none items-center justify-center rounded-round bg-spine-marker px-1 text-badge leading-none font-bold text-spine';

/** The selected section's list, on the page ground below the spine block. */
export const phoneDrawerListClass = 'flex min-h-0 flex-1 flex-col';

/** The footer: the account, Notifications and Drive settings, clear of the home indicator. */
export const phoneDrawerFooterClass =
  'flex flex-none items-center gap-1 border-t border-hairline px-2 py-1 phone-safe-bottom';

/** A 44px ghost control in the footer. */
export const phoneDrawerFooterControlClass =
  'relative flex size-phone-hit flex-none cursor-pointer items-center justify-center rounded-lg border-0 bg-transparent text-ink no-underline summary-plain hover:bg-fill hover:no-underline';

/** The unread dot on Notifications and on Open sidebar. */
export const phoneUnreadDotClass = 'absolute top-2 right-2 size-phone-dot rounded-round bg-accent';

/** Drive settings' menu, opening upwards from the footer. */
export const phoneDrawerMenuClass =
  'absolute right-0 bottom-full z-popover m-0 mb-2 flex w-max list-none flex-col gap-1 rounded-lg border border-hairline p-1 shadow-2 surface-glass-raised';

/** Open sidebar, in the leading slot of every phone head: 44px, the panel-left icon. */
export const phoneOpenSidebarClass =
  'relative flex size-phone-hit flex-none cursor-pointer items-center justify-center rounded-lg border-0 bg-transparent text-ink hover:bg-fill';
