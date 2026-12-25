/* A drive in a section's All drives list (IMX-6.2): a row that opens the drive in place and holds
   its ⋯, tinted on hover. The control fills the row and takes its ink. */
export const driveRowClass = (roomy: boolean): string =>
  `flex ${roomy ? 'h-phone-row' : 'h-pane-row'} items-center gap-1 rounded-md pr-1 hover:bg-fill`;

export const driveToggleClass =
  'flex h-full min-w-0 flex-1 cursor-pointer items-center gap-2 border-0 bg-transparent px-2 text-sm text-ink';

export const driveChevronClass = (open: boolean): string => `flex flex-none text-ink-faint${open ? '' : ' -rotate-90'}`;

/** What an open drive holds, set in under its row. */
export const driveBodyClass = 'pl-3';

/** The drive's mark: a 20px rounded tile, its initial on the quiet fill. */
export const driveMarkShapeClass = 'flex size-5 flex-none items-center justify-center rounded-md text-2xs font-bold';

export const driveMarkFillClass = 'bg-fill text-ink-muted';
