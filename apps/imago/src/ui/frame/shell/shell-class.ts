/** The light scrim behind a sheet; pressing it dismisses the sheet. */
export const scrimClass = 'absolute inset-0 z-rail cursor-default border-0 bg-fill p-0';

/** The frame fills the viewport on the spine's blue: the panes scroll, the page never does. */
export const shellClass = 'flex h-dvh w-full overflow-hidden bg-spine';

/**
 * The stage sheet beside the spine (SPEC v3): rounded 22px at its top-left, set 8px down, the
 * tab bar on top and the columns below. `isolate` keeps every pane's own z-index (the floating
 * chat composer, its scroll button) inside the sheet, so none can paint over the rail's menus.
 */
export const stageSheetClass =
  'stage-guardrail-lip relative isolate mt-2 flex min-w-0 flex-1 flex-col overflow-hidden rounded-tl-stage bg-shell-well';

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

/**
 * The frame above a phone. viewport-fit=cover draws the page under the iOS app's status bar and
 * home indicator (and a landscape iPhone's notch): frame-safe-area insets it by them, with the
 * spine's blue running underneath. Every inset is 0 where nothing covers the page (a desktop
 * browser, Electron). The phone frame pads itself with the phone-safe-* utilities instead.
 */
export const shellFrameClass = `${shellClass} frame-safe-area`;
