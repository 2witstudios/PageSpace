/* A drive in a section's All drives list (IMX-6.2): a row holding the drive's link and its ⋯,
   tinted on hover. The link fills the row and takes its ink. */
export const driveRowClass = 'flex h-pane-row items-center gap-1 rounded-md pr-1 hover:bg-fill';

export const driveLinkClass =
  'flex h-full min-w-0 flex-1 items-center gap-2 px-2 text-sm text-ink no-underline hover:no-underline';

/** The drive's mark: a 20px rounded tile, its initial on the quiet fill. */
export const driveMarkShapeClass = 'flex size-5 flex-none items-center justify-center rounded-md text-2xs font-bold';

export const driveMarkFillClass = 'bg-fill text-ink-muted';
