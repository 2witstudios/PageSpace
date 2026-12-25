const LOCK_NAME = 'pagespace.device-token';
/** A tab that hangs with the lock must not keep the others from recovering their session. */
export const LOCK_WAIT_MS = 10_000;

let isReplacing = false;
/** This tab's refreshes that wait for the lock. */
const waitingRefreshes = new Set<AbortController>();

/**
 * Lets the tabs of a browser take turns at what reads the stored device token, has the server replace it, and stores
 * the answer. Side by side, one could store a token the server has replaced since. `work` reads the storage itself,
 * as another tab may have changed it by its turn.
 *
 * `replace` is for a request that has the server replace the token, `refresh` for recovering the session with it.
 *
 * Without Web Locks, or once the wait is over, the work runs at once. So does a refresh while this tab replaces the
 * token, also one that was waiting already: the replacing request may need it, and would wait for itself.
 */
export async function withDeviceTokenLock<T>(kind: 'replace' | 'refresh', work: () => Promise<T>): Promise<T> {
  const locks = typeof navigator === 'undefined' ? undefined : navigator.locks;
  if (!locks || (kind === 'refresh' && isReplacing)) return work();

  let hasTurn = false;
  const giveUp = new AbortController();
  const timer = setTimeout(() => giveUp.abort(), LOCK_WAIT_MS);
  if (kind === 'refresh') waitingRefreshes.add(giveUp);
  try {
    return await locks.request(LOCK_NAME, { signal: giveUp.signal }, async () => {
      hasTurn = true;
      clearTimeout(timer);
      waitingRefreshes.delete(giveUp);
      if (kind === 'refresh') return work();
      isReplacing = true;
      waitingRefreshes.forEach((refresh) => refresh.abort());
      try {
        return await work();
      } finally {
        isReplacing = false;
      }
    });
  } catch (error) {
    if (hasTurn) throw error;
    return work();
  } finally {
    clearTimeout(timer);
    waitingRefreshes.delete(giveUp);
  }
}
