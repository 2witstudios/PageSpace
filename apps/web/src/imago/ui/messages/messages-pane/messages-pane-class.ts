import { cn } from '../../cn';

/* One row of the messages list, as myimago's tree row draws it: 32px and
   quiet (13px, normal weight, muted ink) so the list recedes behind the
   thread. Hover brings a row to full ink; the open thread takes the soft
   accent tint at full ink. The ink never turns blue.
   min-w-0 lets a long name truncate beside the row's ⋯ instead of widening the pane. */
const base =
  'flex h-8 w-full min-w-0 cursor-pointer items-center gap-2 rounded-lg px-2 text-left text-sm no-underline transition-colors duration-120 ease-standard hover:no-underline phone:h-phone-row';

const state = (selected: boolean, unread: boolean): string => {
  if (selected) return 'bg-accent-soft font-normal text-ink';
  if (unread) return 'font-medium text-ink hover:bg-surface-overlay';
  return 'font-normal text-ink-muted hover:bg-surface-overlay hover:text-ink phone:text-ink';
};

/**
 * A channel or DM row. A row holding something unread is the one row that
 * lifts, to medium weight at full ink, until it is opened (myimago ADR 0029
 * decision 11).
 */
export const messageRowClass = ({ selected, unread }: { readonly selected: boolean; readonly unread: boolean }): string =>
  cn(base, state(selected, unread));

export const messageNameClass = 'min-w-0 flex-1 truncate';

/** A row that carries its ⋯ (IMX-6.4): the link fills it, the ⋯ sits at its end. */
export const messageItemClass = 'flex items-center gap-1';

/** Threads with new replies: a small icon and a number in quiet ink, so it never competes with the unread pill. */
export const messageThreadsClass = 'flex flex-none items-center gap-1 text-2xs text-ink-muted tabular-nums';

export const messageGlyphClass = 'flex-none text-ink-faint';

/** Why a section has no rows: loading, failed, empty or no drive. */
export const messagesNoteClass = 'px-2 text-sm text-ink-muted';

/* A group's label is also its fold control: the list-group label's small,
   semibold, faint sentence case, with a chevron that turns down while open. */
export const messageGroupToggleClass =
  'flex h-8 w-full cursor-pointer items-center gap-1 rounded-lg px-2 text-left text-2xs font-semibold tracking-wide text-ink-faint transition-colors duration-120 ease-standard hover:bg-surface-overlay hover:text-ink-muted';

export const messageGroupChevronClass = 'flex-none transition-transform duration-120 ease-standard';
