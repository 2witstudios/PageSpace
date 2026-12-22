import { session } from 'electron';
import { getAppOrigin } from './app-url';
import { logger } from './logger';
import { getOrLoadSession, withAuthSessionMutation } from './auth-session';
import { saveAuthSession, type StoredAuthSession } from './auth-storage';
import { setCachedSession } from './state';

/** Remembers that this person chose Classic (apps/web/src/lib/imago/dashboard-redirect.ts). */
export const UI_CHOICE_COOKIE_NAME = 'ps_ui';

/**
 * Empty the cookie jar when a login ends, except for the Classic choice: it is a
 * preference, not a credential, and a browser keeps it across sign-out too.
 * Clearing always happens; failing to keep the choice only means Imago opens.
 */
export async function clearCookiesKeepingUiChoice(): Promise<void> {
  const { cookies } = session.defaultSession;
  const url = getAppOrigin();
  let kept: Electron.Cookie | undefined;
  try {
    [kept] = await cookies.get({ url, name: UI_CHOICE_COOKIE_NAME });
  } catch (error) {
    logger.warn('[Auth] Failed to read the UI choice cookie', { error });
  }
  await session.defaultSession.clearStorageData({ storages: ['cookies'] });
  if (!kept) return;
  const { name, value, path, secure, httpOnly, sameSite, expirationDate } = kept;
  try {
    await cookies.set({ url, name, value, path, secure, httpOnly, sameSite, expirationDate });
  } catch (error) {
    logger.warn('[Auth] Failed to restore the UI choice cookie', { error });
  }
}

/** apps/web's session cookie name (apps/web/src/lib/auth/cookie-config.ts). */
export const SESSION_COOKIE_NAME = 'session';

/**
 * How long the cookie jar keeps the session cookie: the lifetime of a desktop
 * session (device refresh mints 90-day sessions). The server validates the
 * token on every request, so outliving a shorter session is harmless; expiring
 * BEFORE the session is not.
 *
 * It used to be 7 days. The classic app never noticed, because the shell
 * authenticates its API calls with the Bearer token and web's middleware
 * exempts Electron page loads from the cookie check. Imago cannot: it renders
 * on the server and reads only the cookie. So a week after sign-in, /imago
 * redirected to /auth/signin, whose silent recovery found the live Bearer
 * session and sent the user straight back to /imago — a redirect loop that
 * left the window blank.
 */
export const SESSION_COOKIE_MAX_AGE_SECONDS = 90 * 24 * 60 * 60;

/** PURE. The cookie the shell writes for `sessionToken` on `appOrigin`. */
export function buildSessionCookie(
  appOrigin: string,
  sessionToken: string,
  nowMs: number,
): Electron.CookiesSetDetails {
  return {
    url: appOrigin,
    name: SESSION_COOKIE_NAME,
    value: sessionToken,
    path: '/',
    httpOnly: true,
    // Plain-http LAN and localhost origins cannot carry a Secure cookie.
    secure: appOrigin.startsWith('https:'),
    sameSite: 'strict',
    expirationDate: Math.floor(nowMs / 1000) + SESSION_COOKIE_MAX_AGE_SECONDS,
  };
}

/**
 * Write the session cookie into the window's cookie jar so page loads carry
 * the same credential the API calls do. Never throws: the Bearer path still
 * works without the cookie, so a failure here must not fail a sign-in.
 */
export async function setSessionCookie(sessionToken: string, origin = getAppOrigin()): Promise<void> {
  if (origin !== getAppOrigin()) return;
  try {
    await session.defaultSession.cookies.set(
      buildSessionCookie(origin, sessionToken, Date.now()),
    );
  } catch (error) {
    logger.warn('[Auth] Failed to set session cookie', { error });
  }
}

export function commitAuthSession(stored: StoredAuthSession, origin: string): Promise<boolean> {
  return withAuthSessionMutation(async () => {
    if (origin !== getAppOrigin()) return false;
    await saveAuthSession(stored, origin);
    if (origin !== getAppOrigin()) return false;
    setCachedSession({ ...stored, origin });
    await setSessionCookie(stored.sessionToken, origin);
    return origin === getAppOrigin();
  });
}

/** Align the navigation cookie with the origin-bound session before loading a page. */
export function restoreSessionCookie(): Promise<void> {
  return withAuthSessionMutation(async () => {
    const origin = getAppOrigin();
    const stored = await getOrLoadSession();
    if (origin !== getAppOrigin()) return;
    if (stored?.origin === origin) {
      await setSessionCookie(stored.sessionToken, origin);
      return;
    }
    // An older profile can have a live Chromium cookie but an unbound native
    // record. The native app must start in one auth state across both surfaces.
    try {
      await session.defaultSession.cookies.remove(origin, SESSION_COOKIE_NAME);
    } catch {
      logger.warn('[Auth] Failed to remove the stale session cookie');
    }
  });
}
