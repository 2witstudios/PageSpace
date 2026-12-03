export const paneClass = (raised: boolean, floating?: 'open' | 'closing'): string => {
  const slot = 'workspace-motion absolute inset-y-0 flex min-w-0';
  if (floating === 'open') return `${slot} z-center-sheet overflow-visible`;
  if (floating === 'closing') return `${slot} z-center-sheet overflow-clip`;
  return `${slot} overflow-clip${raised ? ' z-popover bg-background shadow-sheet' : ''}`;
};

export const floatingSheetClass =
  'm-sheet-gutter flex min-w-0 flex-1 overflow-hidden rounded-floating-sheet bg-center-sheet floating-sheet';

/**
 * Every column starts with the same 48px head, so the hairlines form one line (SPEC v2/v3). On a
 * phone it is the 52px phone head, like the Files and page heads.
 */
export const paneHeaderClass =
  'flex h-pane-header flex-none items-center gap-1 border-b border-hairline pr-2 pl-4 text-sm phone:h-phone-head phone:border-b-0 phone:pr-1 phone:pl-4 phone:text-base';

/** The small head over a section's list in the phone drawer: the list's name and its primary action. */
export const paneHeaderDrawerClass = 'flex h-pane-header flex-none items-center gap-1 pr-2 pl-4 text-sm';

/** A 28px ghost control in a head; 40px on a phone. */
export const paneControlClass =
  'flex size-head-control flex-none cursor-pointer items-center justify-center rounded-md border-0 bg-transparent text-ink-muted no-underline hover:bg-fill hover:text-ink hover:no-underline phone:size-spine-tile-small phone:rounded-lg phone:text-ink';
