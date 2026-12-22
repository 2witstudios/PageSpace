/*
 * The one-time card after the switch (IMX-1.8). It sits in the shell's banner
 * slot, at the top of the stage above the tab bar, in the flow: it covers
 * nothing (the rail's menus open over it, the composer stays clear) and on a
 * phone it starts below the notch with the rest of the frame. Text on the
 * left, Got it and × on the right; stacked on a phone. It rises in once
 * through @starting-style on the pane ease; reduced motion cuts the
 * transition to nothing (globals.css), and motion-reduce drops it here too.
 */
export const switchNoticeClass =
  'mx-2 mt-2 flex flex-none items-start gap-4 rounded-xl border border-hairline p-4 shadow-1 surface-glass-raised transition duration-320 ease-pane starting:-translate-y-1 starting:opacity-0 motion-reduce:transition-none phone:flex-col phone:gap-3';

export const switchNoticeTextClass = 'flex min-w-0 flex-1 flex-col gap-2';

export const switchNoticeTitleClass = 'm-0 text-md leading-tight font-semibold text-ink';

export const switchNoticeBodyClass = 'm-0 max-w-doc text-sm text-ink-muted';

export const switchNoticeLinksClass = 'm-0 flex list-none flex-wrap gap-x-4 gap-y-1 p-0';

export const switchNoticeLinkClass =
  'rounded-sm text-sm font-medium text-accent underline-offset-4 hover:underline focus-visible:outline-2 focus-visible:outline-offset-2';

export const switchNoticeActionsClass = 'flex flex-none items-center gap-1 phone:self-end';
