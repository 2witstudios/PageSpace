/**
 * The light scrim behind Imago's sheet; pressing it dismisses the sheet. It covers the page alone:
 * the shell starts it where the sidebar ends, so a row there still opens in one click.
 */
export const scrimClass = 'absolute inset-0 z-rail cursor-default border-0 bg-fill p-0';

/**
 * The frame fills the viewport on the spine's blue: the panes scroll, the page never does. 100dvh
 * does not follow an on-screen keyboard (an iPad's, a landscape iPhone's), so while one is up the
 * shell sizes the frame to the visible part of the screen inline (useKeyboardFrame); `relative`
 * lets that inline `top` follow a pan.
 */
export const shellClass = 'relative flex h-dvh w-full overflow-hidden bg-spine';

/**
 * The stage sheet beside the spine (SPEC v3): rounded 22px at its top-left, set 8px down, the
 * tab bar on top and the columns below. `isolate` keeps every pane's own z-index (the floating
 * chat composer, its scroll button) inside the sheet, so none can paint over the rail's menus.
 */
export const stageSheetClass =
  'stage-guardrail-lip relative isolate mt-2 flex min-w-0 flex-1 flex-col overflow-hidden rounded-tl-stage bg-shell-well';

/** The 8px of spine above the stage sheet: in the desktop app it drags the window. */
export const desktopBezelClass = 'absolute inset-x-0 top-0 h-2';

/** The row of columns under the tab bar. */
export const columnsRowClass = 'relative flex min-h-0 flex-1';

/**
 * The spine: one 72px blue column for every stage (SPEC v3). It takes its own
 * layer above the panes, so its tooltips and menus paint over an open pane.
 */
export const railClass =
  'relative z-rail flex h-full w-rail-width flex-none flex-col items-center gap-rail-gap bg-spine py-rail-y text-spine-ink';

/** The object and chat columns inside their panes. */
export const columnClass = 'flex h-full w-full min-w-0 flex-col';
