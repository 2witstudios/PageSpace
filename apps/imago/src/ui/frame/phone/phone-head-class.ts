import { cn } from '../../cn';
import { askPillClass } from '../controls/controls-class';

/** The 52px head of a phone screen, ruled underneath: Open sidebar first, Ask last. */
export const phoneHeadClass = 'flex h-phone-head flex-none items-center gap-1 border-b border-hairline pr-1 pl-1';

/** A 40px ghost control in the phone head. */
export const phoneHeadControlClass =
  'relative flex size-spine-tile-small flex-none cursor-pointer items-center justify-center rounded-lg border-0 bg-transparent text-ink no-underline hover:bg-fill hover:no-underline';

/** A 44px ghost control on the page ground: Open sidebar in every head, Notifications and Drive settings in the drawer. */
export const phoneHitControlClass =
  'relative flex size-phone-hit flex-none cursor-pointer items-center justify-center rounded-lg border-0 bg-transparent text-ink no-underline hover:bg-fill hover:no-underline';

/** Ask in a phone head: the page head's Ask pill (Imago's orb and "Ask" on the spine blue), as a link too. */
export const phoneHeadAskClass = cn(askPillClass, 'mx-1 no-underline hover:no-underline');
