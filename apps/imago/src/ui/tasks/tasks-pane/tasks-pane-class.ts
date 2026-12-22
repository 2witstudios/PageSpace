import { cn } from '../../cn';

/* A sidebar row (myimago tree-row-class.ts): quiet, muted ink that comes up
   to full on hover; the open row takes the soft accent tint at full ink. */
const rowBase =
  'flex w-full cursor-pointer text-left text-sm no-underline transition-colors duration-120 ease-standard hover:no-underline';

/* On a phone the list is the screen, not a sidebar beside the open list: full ink. */
const rowTone = (selected: boolean): string =>
  selected ? 'bg-accent-soft text-ink' : 'text-ink-muted hover:bg-surface-overlay hover:text-ink phone:text-ink';

/** A task list's row: its link (title and count, then bar and meta) and its ⋯ beside it. */
export const taskListRowClass = (selected: boolean): string =>
  cn(rowBase, 'items-center gap-1 rounded-lg px-2 py-2', rowTone(selected));

/** The list row's link: its title and count on one line, its bar and meta under it, in the row's ink. */
export const taskListLinkClass = 'flex min-w-0 flex-1 flex-col gap-1 text-inherit no-underline hover:no-underline';

/** A one-line row's link (a task in Needs attention): fills the row beside its ⋯, in the row's ink. */
export const taskRowLinkClass = 'flex min-w-0 flex-1 items-center gap-2 self-stretch text-inherit no-underline hover:no-underline';

/** The first line of a list row: the title, then its done/total count. */
export const taskListHeadClass = 'flex min-w-0 items-center gap-2';

export const taskListRowTitleClass = 'min-w-0 flex-1 truncate';

export const taskListCountClass = 'flex-none font-mono text-2xs tabular-nums text-ink-faint';

/** A list with no tasks yet, in place of its count. */
export const taskListEmptyClass = 'flex-none text-2xs text-ink-faint';

/** The list's progress bar: the theme's native progress meter, full width. */
export const taskListBarClass = 'progress-meter w-full';

/** A list's meta line, under its bar: overdue, due soon, agents. */
export const taskListMetaClass = 'truncate text-2xs text-ink-faint';

/** A smart view's row: a colour dot, its name, and its count. */
export const taskViewClass = (selected: boolean): string =>
  cn(
    rowBase,
    'h-8 items-center gap-2 rounded-lg px-2 phone:h-phone-row',
    selected ? 'bg-accent-soft font-medium text-accent-deep' : 'text-ink-muted hover:bg-surface-overlay hover:text-ink phone:text-ink',
  );

export const taskViewDotClass = (dotClass: string): string => cn('size-2 flex-none rounded-sm', dotClass);

/** A view's count; an overdue count that is not zero reads as a warning. */
export const taskViewCountClass = (warn: boolean): string =>
  cn('flex-none font-mono text-2xs tabular-nums', warn ? 'font-medium text-status-danger' : 'text-ink-faint');

/** A group's small caps label: Views, Task lists. */
export const tasksPaneLabelClass = 'px-2 pb-1 pt-1 text-2xs font-medium uppercase tracking-wide text-ink-faint';

export const tasksPaneMessageClass = 'px-2 text-sm text-ink-muted';

/** A task in the pane's Needs attention glance: its title, then its due label. */
export const taskGlanceRowClass = cn(rowBase, 'h-8 items-center gap-2 rounded-lg px-2 phone:h-phone-row', rowTone(false));

/**
 * A glance row whose fields can be set in place (IMX-6.13): the row tints as one on hover, its
 * title a link that fills it, then its priority, people and due date as controls.
 */
export const taskGlanceItemClass =
  'group/row flex min-w-0 items-center gap-1 rounded-lg pr-1 text-ink-muted transition-colors duration-120 ease-standard hover:bg-surface-overlay hover:text-ink phone:text-ink';

/** The title link inside an editable glance row. */
export const taskGlanceLinkClass = cn(rowBase, 'h-8 min-w-0 flex-1 items-center px-2 text-inherit phone:h-phone-row');

/** The glance's "See all" link, under its rows. */
export const taskGlanceMoreClass = 'px-2 pt-1 text-2xs text-ink-faint no-underline hover:text-ink hover:no-underline';
