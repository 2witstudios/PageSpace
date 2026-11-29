import type { ChatDensity } from '../../frame/stage/stage';
import { cn } from '../../cn';

/**
 * One chat column for every stage. Density, not a second component, is what
 * separates the fluid chat from the 350px one beside an object (myimago ADR
 * 0029); the dense one keeps a hairline from the object. On a phone nothing sits under it, so its
 * composer clears the home indicator itself.
 */
export const chatPaneClass = (density: ChatDensity): string =>
  cn('flex h-full w-full min-w-0 flex-col phone:phone-safe-bottom', density === 'dense' ? 'border-l border-hairline bg-background' : 'bg-background');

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
