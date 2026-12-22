/*
 * The one-time card after the switch (IMX-1.8): a raised glass card at the
 * bottom left, just beside the rail, so it never covers the docked Imago
 * pane's composer at the bottom right. On a phone it sits at the top, below
 * the notch and status bar (phone-safe-float-top). It rises in once through
 * @starting-style on the pane ease; reduced motion cuts the transition to
 * nothing (globals.css), and motion-reduce drops it here as well.
 */
export const switchNoticeClass =
  'fixed bottom-4 left-rail-width ml-4 z-popover flex w-full max-w-notice flex-col gap-3 rounded-xl border border-hairline p-4 shadow-3 surface-glass-raised transition duration-320 ease-pane starting:translate-y-2 starting:opacity-0 motion-reduce:transition-none phone:right-4 phone:bottom-auto phone:left-4 phone:ml-0 phone:w-auto phone:phone-safe-float-top';

export const switchNoticeHeadClass = 'flex items-start gap-2';

export const switchNoticeTitleClass = 'm-0 min-w-0 flex-1 pt-1 text-md leading-tight font-semibold text-ink';

export const switchNoticeBodyClass = 'm-0 text-sm text-ink-muted';

export const switchNoticeLinksClass = 'm-0 flex list-none flex-wrap gap-x-4 gap-y-1 p-0';

export const switchNoticeLinkClass =
  'rounded-sm text-sm font-medium text-accent underline-offset-4 hover:underline focus-visible:outline-2 focus-visible:outline-offset-2';

export const switchNoticeFootClass = 'flex justify-end';
