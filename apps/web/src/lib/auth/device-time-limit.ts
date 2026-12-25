/**
 * How long signing out waits for each use of the device's own session store. The iOS Keychain can
 * hang during app launch; a sign-out that never finishes is worse than one that could not read or
 * clear the store, as the server revokes the session either way.
 */
export const DEVICE_STORE_TIMEOUT_MS = 3000;

/** `work`'s result; null when it takes longer than the limit. Rejects as `work` does. */
export async function withinDeviceLimit<T>(work: Promise<T>): Promise<T | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), DEVICE_STORE_TIMEOUT_MS);
  });
  try {
    return await Promise.race([work, timeout]);
  } finally {
    clearTimeout(timer);
  }
}
