import { cn } from '../../cn';
import { phoneHitControlClass } from './phone-head-class';

/** The layer over the whole phone frame while the drawer is open: the scrim, the panel on its left. */
export const phoneDrawerLayerClass = 'absolute inset-0 z-popover not-data-drawer-open:pointer-events-none';

/**
 * The drawer: min(328px, 85vw) wide, full height, sliding in from the left edge, one material from
 * top to bottom with a rounded open edge and a shadow cast over the screen, stacked over its scrim
 * (the scrim shares the layer's z-index and comes first). It does not clip: a
 * footer menu wider than the drawer (the account's, at 320px) opens over the scrim.
 */
export const phoneDrawerClass =
  'absolute inset-y-0 left-0 z-popover flex w-phone-drawer flex-col rounded-r-drawer bg-background shadow-drawer outline-none phone-drawer-motion';

/** The top block: the drive row and the section rows, on the drawer's own ground, from under the status bar. */
export const phoneDrawerSpineClass = 'flex flex-none flex-col gap-1 px-3 pb-2 text-ink phone-safe-top';

/** The drive switcher and Search. */
export const phoneDrawerDriveRowClass = 'flex h-phone-head items-center gap-1';

/** The drive switcher: its mark, the drive's name, a chevron. */
export const phoneDrawerSwitchClass =
  'flex h-phone-hit min-w-0 flex-1 cursor-pointer items-center gap-2 rounded-xl border-0 bg-transparent pr-2 pl-1 text-left text-ink hover:bg-fill';

export const phoneDrawerSwitchTileShapeClass = 'grid size-spine-avatar flex-none place-items-center rounded-lg text-sm font-bold';

/* A drive that chose no color takes the accent, lifted off the ground. */
export const phoneDrawerSwitchTileFillClass = 'bg-accent text-accent-ink shadow-lift';

export const phoneDrawerSwitchNameClass = 'min-w-0 flex-1 truncate text-base font-semibold';

/** A 44px control on the top block: Search. */
export const phoneDrawerSpineControlClass =
  'flex size-phone-hit flex-none cursor-pointer items-center justify-center rounded-xl border-0 bg-transparent text-ink-muted hover:bg-fill hover:text-ink';

export const phoneDrawerRowsClass = 'm-0 flex list-none flex-col gap-px p-0';

/**
 * One section row (Imago's rail tile laid sideways): 44px, icon, label and count. The selected one
 * is a raised card on the ground; the rest sit quieter on it; with no drive they are disabled.
 */
export const phoneDrawerRowClass = (selected: boolean, enabled = true): string =>
  cn(
    'flex h-phone-row w-full items-center gap-3 rounded-xl border-0 px-3 text-left text-base no-underline hover:no-underline',
    selected
      ? 'bg-surface-raised font-semibold text-ink shadow-lift'
      : cn('bg-transparent font-medium text-ink-muted', enabled ? 'cursor-pointer hover:bg-fill hover:text-ink' : 'cursor-default opacity-60'),
  );

/** A row's icon: the accent marks the selected section, the rest follow the row's ink. */
export const phoneDrawerRowIconClass = (selected: boolean): string => (selected ? 'flex-none text-accent' : 'flex-none');

export const phoneDrawerRowLabelClass = 'min-w-0 flex-1 truncate';

/** A row's count, on the accent (renderSpineCount hides it at zero, "99+" past 99). */
export const phoneDrawerCountClass =
  'flex h-spine-count min-w-spine-count flex-none items-center justify-center rounded-round bg-accent px-1 text-badge leading-none font-bold text-accent-ink';

/** A row and, on Chat, the history button beside it. */
export const phoneDrawerRowItemClass = 'flex items-center gap-1';

/**
 * Recent, then the selected section's list, below the spine block. They scroll as one: with both
 * on a small phone, neither would have room to scroll alone. Each opening starts at the top.
 */
export const phoneDrawerListClass = 'flex min-h-0 flex-1 flex-col overflow-y-auto scrollbar-thin';

/** The section's list at its full height. */
export const phoneDrawerSectionListClass = 'flex flex-none flex-col';

/** The footer: the account, Notifications and Drive settings, clear of the home indicator; no rule over it. */
export const phoneDrawerFooterClass = 'flex flex-none items-center gap-1 px-3 py-2 phone-safe-bottom';

/** A 44px ghost control in the footer; Drive settings is a <details> summary. */
export const phoneDrawerFooterControlClass = cn(phoneHitControlClass, 'summary-plain');

/** The unread dot on Notifications and on Open sidebar. */
export const phoneUnreadDotClass = 'absolute top-2 right-2 size-phone-dot rounded-round bg-accent';

