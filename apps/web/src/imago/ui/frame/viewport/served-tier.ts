import type { ViewportTier } from './viewport-tier';

/** The two frames the server chooses between. Which desktop tier a window is only the window can say. */
export type ServedTier = Extract<ViewportTier, 'phone' | 'desktop'>;

/**
 * Which frame this browser last had. The server cannot measure the window, so it draws this one: a
 * phone's first paint is then the phone frame, not the desktop one corrected later. It holds one of
 * two words, never a width. Not httpOnly, as the theme cookie, and sent to this host alone.
 */
export const TIER_COOKIE_NAME = 'imago-tier';

const ONE_YEAR_SECONDS = 60 * 60 * 24 * 365;

/** Phones say so in their user agent (the iOS app's web view included); a tablet's is no guide to its width. */
const isPhoneAgent = (userAgent: string): boolean =>
  /iPhone|iPod/.test(userAgent) || (/Android/.test(userAgent) && /Mobile/.test(userAgent));

/** The frame to serve: the browser's last one, else what its user agent says, else desktop. */
export const servedTier = (cookie: string | undefined, userAgent: string | null): ServedTier => {
  if (cookie === 'phone' || cookie === 'desktop') return cookie;
  return isPhoneAgent(userAgent ?? '') ? 'phone' : 'desktop';
};

/** The cookie that remembers a window's frame: every tier wider than the phone is remembered as desktop. */
export const serializeTierCookie = (tier: ViewportTier): string =>
  `${TIER_COOKIE_NAME}=${tier === 'phone' ? 'phone' : 'desktop'}; path=/; max-age=${ONE_YEAR_SECONDS}; SameSite=Lax`;
