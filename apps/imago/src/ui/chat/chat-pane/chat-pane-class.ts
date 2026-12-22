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

/** What went wrong, above the chat. */
export const chatNoticeClass = 'text-sm text-warn';
