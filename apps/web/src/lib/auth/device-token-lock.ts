const LOCK_NAME = 'pagespace.device-token';
/** A tab that hangs with the lock must not keep the others from recovering their session. */
export const LOCK_WAIT_MS = 10_000;

let isRegistering = false;

/**
 * Lets the tabs of a browser take turns at what reads the stored device token, has the server replace it, and stores
 * the answer. Side by side, one could store a token the server has replaced since. `work` reads the storage itself,
 * as another tab may have changed it by its turn.
 *
 * Without Web Locks, or once the wait is over, the work runs at once. So does a refresh while this tab registers:
 * registering may be what asked for it, and would wait for itself.
 */
export async function withDeviceTokenLock<T>(kind: 'register' | 'refresh', work: () => Promise<T>): Promise<T> {
  const locks = typeof navigator === 'undefined' ? undefined : navigator.locks;
  if (!locks || (kind === 'refresh' && isRegistering)) return work();

  let hasTurn = false;
  const giveUp = new AbortController();
  const timer = setTimeout(() => giveUp.abort(), LOCK_WAIT_MS);
  try {
    return await locks.request(LOCK_NAME, { signal: giveUp.signal }, async () => {
      hasTurn = true;
      clearTimeout(timer);
      if (kind === 'refresh') return work();
      isRegistering = true;
      try {
        return await work();
      } finally {
        isRegistering = false;
      }
    });
  } catch (error) {
    if (hasTurn) throw error;
    return work();
  } finally {
    clearTimeout(timer);
  }
}
