import { CLASSIC_HOME_PATH, IMAGO_HOME_PATH } from '@pagespace/lib/imago/imago-routes';
import { isSafeNextPath, SIGNIN_NEXT_ALLOWED_PREFIXES } from './url-utils';

export const DESKTOP_RETURN_KEY = 'pagespace:desktop-return';
/** The account last signed in here, so the next one to sign in is never taken to its screen. */
const DESKTOP_ACCOUNT_KEY = 'pagespace:desktop-account';
// Counts from when the sign-in form went away (useDesktopReturn), so it only has to cover the way back.
export const DESKTOP_RETURN_TTL_MS = 5 * 60 * 1000;

type ReturnStorage = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;

const sessionStorageOrNull = (): ReturnStorage | null => {
  try {
    return window.sessionStorage;
  } catch {
    return null;
  }
};

/** The start address, old or new, whatever its query. */
const isHome = (next: string): boolean => [IMAGO_HOME_PATH, CLASSIC_HOME_PATH].includes(next.split(/[?#]/, 1)[0]);

/**
 * The desktop app signs in through the system browser, and when the sign-in is handed back it
 * opens its start address, whatever screen was asked for. Sign-in leaves that screen here, in the
 * window's own storage, for the first signed-in screen to pick up. Home needs no going back to, so
 * it only clears an old one, as no screen does.
 */
export function rememberDesktopReturn(
  next: string | undefined,
  storage: ReturnStorage | null = sessionStorageOrNull(),
  now: number = Date.now(),
): void {
  try {
    if (!next || isHome(next)) storage?.removeItem(DESKTOP_RETURN_KEY);
    // No fragment: it can hold a step-up grant, which must not linger in storage.
    else storage?.setItem(DESKTOP_RETURN_KEY, JSON.stringify({ next: next.split('#', 1)[0], at: now }));
  } catch {
    // Nowhere to keep it: sign-in still works, and ends at the start address.
  }
}

/**
 * Called by each signed-in screen with its account. The screen to go back to, once: null when there
 * is none, it is too old, it is not one sign-in may open, or another account was here before.
 */
export function takeDesktopReturn(
  accountId: string,
  storage: ReturnStorage | null = sessionStorageOrNull(),
  now: number = Date.now(),
): string | null {
  try {
    if (!storage) return null;
    const sameAccount = storage.getItem(DESKTOP_ACCOUNT_KEY) === accountId;
    const raw = storage.getItem(DESKTOP_RETURN_KEY);
    storage.removeItem(DESKTOP_RETURN_KEY);
    storage.setItem(DESKTOP_ACCOUNT_KEY, accountId);
    if (!raw || !sameAccount) return null;
    const saved: unknown = JSON.parse(raw);
    if (typeof saved !== 'object' || saved === null) return null;
    const { next, at } = saved as { next?: unknown; at?: unknown };
    if (typeof next !== 'string' || typeof at !== 'number' || now - at > DESKTOP_RETURN_TTL_MS) return null;
    return isSafeNextPath({ path: next, allowedPrefixes: SIGNIN_NEXT_ALLOWED_PREFIXES }) ? next : null;
  } catch {
    return null;
  }
}
