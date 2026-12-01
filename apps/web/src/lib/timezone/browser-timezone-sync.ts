/**
 * Saving the browser's timezone on authenticated app load (SLP-2.4). Quiet hours and the daily
 * cap of agent messages are judged in `users.timezone`; most people never refreshed Pulse, which
 * used to be the only writer, so they had none and were judged in UTC.
 *
 * The server decides whether to write (missing, or changed and not picked by hand); the client
 * only avoids asking more than once per signed-in person and browser timezone in a tab.
 */

/** The browser's IANA timezone, or null when Intl cannot say. */
export function browserTimezone(): string | null {
  try {
    const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
    return typeof zone === 'string' && zone.length > 0 ? zone : null;
  } catch {
    return null;
  }
}

const storageKey = (userId: string) => `pagespace:timezone-synced:${userId}`;

/** True when this tab has not yet reported `timezone` for `userId`. */
export function needsTimezoneSync(storage: Pick<Storage, 'getItem'>, userId: string, timezone: string): boolean {
  try {
    return storage.getItem(storageKey(userId)) !== timezone;
  } catch {
    return true;
  }
}

export function markTimezoneSynced(storage: Pick<Storage, 'setItem'>, userId: string, timezone: string): void {
  try {
    storage.setItem(storageKey(userId), timezone);
  } catch {
    // Storage unavailable (private mode): the next load simply asks again.
  }
}
