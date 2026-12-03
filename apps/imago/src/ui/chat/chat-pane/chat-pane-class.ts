import type { ChatDensity } from '../../frame/stage/stage';
import type { ImagoPlace } from '../../frame/stage/columns';

/** The persistent chat fills its slot and takes the material of its current placement. */
export const chatPaneClass = (density: ChatDensity, placement?: ImagoPlace): string => {
  const column = 'flex h-full w-full min-w-0 flex-col phone:phone-safe-bottom';
  if (placement === 'ground') return `${column} bg-transparent`;
  if (placement === 'docked') return `${column} bg-shell-well chat-well`;
  if (placement === undefined && density === 'dense') return `${column} border-l border-hairline bg-background`;
  return `${column} bg-background`;
};

const threads: Readonly<Record<ChatDensity, string>> = {
  roomy: 'mx-auto flex w-full max-w-thread flex-col gap-4 px-6 py-8',
  dense: 'flex w-full flex-col gap-3 p-4',
};

export const chatThreadClass = (density: ChatDensity): string => threads[density];

/**
 * The reused chat's host fills the pane at every density. Centring the host instead made its
 * scroller the centred column: the scrollbar sat mid-screen and the gutters did not scroll.
 */
export const chatHostClass = 'h-full min-h-0';

/**
 * Where a roomy chat's content reads: centred at the ground's width inside the full-width
 * scroller, as are its composer and its welcome. A dense chat already fits its column.
 */
export const chatColumnClass = (density: ChatDensity): string =>
  density === 'roomy' ? 'mx-auto w-full max-w-imago-ground' : '';

/** The thread scrolls; the header and composer stay put. */
export const chatScrollClass = 'min-h-0 flex-1 overflow-y-auto';

/** The invitation an empty conversation shows, centred in the thread. */
export const chatEmptyClass = 'my-auto text-center text-ink-faint';

/** What went wrong, above the composer. */
export const chatNoticeClass = 'text-sm text-warn';
