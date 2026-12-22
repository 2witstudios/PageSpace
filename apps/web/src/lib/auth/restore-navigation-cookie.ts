import { fetchWithAuth, refreshAuthSession } from '@/lib/auth/auth-fetch';

/** Bounds each network step: the desktop refresh has no timeout of its own. */
export const RESTORE_STEP_TIMEOUT_MS = 10_000;

export type CookieRestore = 'restored' | 'signed-out' | 'unreachable';

const within = async <T>(work: Promise<T>, late: T): Promise<T> => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<T>((resolve) => {
    timer = setTimeout(() => resolve(late), RESTORE_STEP_TIMEOUT_MS);
  });
  try {
    return await Promise.race([work.catch(() => late), timeout]);
  } finally {
    clearTimeout(timer);
  }
};

/**
 * The desktop app writes the cookie whenever it stores a session, so storing the one it already
 * holds puts the cookie back. Only a session the server still accepts: a dead one would bounce
 * between Imago and sign-in.
 */
async function restoreFromBearer(): Promise<boolean> {
  const auth = window.electron?.auth;
  if (!auth) return false;
  const live = await within(
    fetchWithAuth('/api/auth/me', { maxRetries: 0 }).then(({ ok }) => ok),
    false,
  );
  if (!live) return false;
  // Read after the check, so a session a refresh stored meanwhile is not overwritten.
  const stored = await auth.getSession();
  if (!stored?.sessionToken) return false;
  await auth.storeSession(stored);
  return true;
}

/** Give a window that holds a session but no session cookie its cookie back. Never signs out. */
export async function restoreNavigationCookie(): Promise<CookieRestore> {
  if (await restoreFromBearer().catch(() => false)) return 'restored';
  const { success, shouldLogout } = await within(refreshAuthSession({ allowSignOut: false }), {
    success: false,
    shouldLogout: false,
  });
  if (success) return 'restored';
  return shouldLogout ? 'signed-out' : 'unreachable';
}
