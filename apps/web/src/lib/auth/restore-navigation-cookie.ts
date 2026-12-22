import { fetchWithAuth, refreshAuthSession } from '@/lib/auth/auth-fetch';

/** Bounds each step, network or desktop call: neither has a timeout of its own. */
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

/** What the desktop's own session came to: put back, refused by the server, or not settled. */
type BearerRestore = 'restored' | 'refused' | 'unsettled';

/**
 * The desktop app writes the cookie whenever it stores a session, so storing the one it already
 * holds puts the cookie back. Only a session the server still accepts: a dead one would bounce
 * between Imago and sign-in. Each call to the desktop is bounded too, since it can hang.
 */
async function restoreFromBearer(auth: NonNullable<typeof window.electron>['auth']): Promise<BearerRestore> {
  const status = await within(
    fetchWithAuth('/api/auth/me', { maxRetries: 0 }).then((response) => response.status),
    null,
  );
  if (status === 401) return 'refused';
  if (status !== 200) return 'unsettled';
  // Read after the check, so a session a refresh stored meanwhile is not overwritten.
  const stored = await within(auth.getSession(), null);
  if (!stored?.sessionToken) return 'unsettled';
  // The desktop can decline to store it; then no cookie was written.
  const { success } = await within(auth.storeSession(stored), { success: false });
  return success ? 'restored' : 'unsettled';
}

/** Give a window that holds a session but no session cookie its cookie back. Never signs out. */
export async function restoreNavigationCookie(): Promise<CookieRestore> {
  const auth = window.electron?.auth;
  const bearer = auth ? await restoreFromBearer(auth) : null;
  if (bearer === 'restored') return 'restored';
  const { success, shouldLogout } = await within(refreshAuthSession({ allowSignOut: false }), {
    success: false,
    shouldLogout: false,
  });
  if (success) return 'restored';
  // A desktop with no device token always answers shouldLogout, so it only counts once the
  // server itself has refused the session.
  return shouldLogout && bearer !== 'unsettled' ? 'signed-out' : 'unreachable';
}
