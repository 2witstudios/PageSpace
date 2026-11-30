/** The 52px head of a phone screen, on the ground with no rule under it: Open sidebar first, Ask last. */
export const phoneHeadClass = 'flex h-phone-head flex-none items-center gap-1 pr-1 pl-1';

/** A 40px ghost control in the phone head. */
export const phoneHeadControlClass =
  'relative flex size-spine-tile-small flex-none cursor-pointer items-center justify-center rounded-lg border-0 bg-transparent text-ink no-underline hover:bg-fill hover:no-underline';

/** A 44px ghost control on the page ground: Open sidebar in every head, Notifications and Drive settings in the drawer. */
export const phoneHitControlClass =
  'relative flex size-phone-hit flex-none cursor-pointer items-center justify-center rounded-lg border-0 bg-transparent text-ink no-underline hover:bg-fill hover:no-underline';

/**
 * Ask in a phone head: Imago's orb and "Ask" on a raised pill lifted off the ground (the desktop
 * head's pill sits on the spine blue), as a link too.
 */
export const phoneHeadAskClass =
  'mx-1 flex h-phone-ask flex-none cursor-pointer items-center gap-1 rounded-round border-0 bg-surface-raised pr-3 pl-2 text-sm font-semibold text-ink no-underline shadow-lift hover:no-underline';
