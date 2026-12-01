/**
 * The person's timezone (SLP-2.4): `users.timezone` plus where it came from (`timezoneSource`).
 *
 * - On every authenticated app load the client reports the browser's Intl zone. It is saved when
 *   nothing is stored yet, or when it differs from what is stored and the stored one was not a
 *   manual choice ('browser' or legacy NULL, which Pulse refresh wrote).
 * - In Settings the person can pick a zone: it is saved as 'manual', and app load never
 *   overwrites it. "Use my browser's timezone" saves the browser's zone back as 'browser'.
 *
 * Quiet hours and the daily cap read `users.timezone`; when it is missing they use UTC.
 */
import { db } from '@pagespace/db/db';
import { eq } from '@pagespace/db/operators';
import { users } from '@pagespace/db/schema/auth';
import { isValidTimezone } from '../notifications/agent-message-policy';

export type TimezoneSource = 'browser' | 'manual';

/** Pure: should a browser-reported zone replace what is stored? */
export function shouldSaveBrowserTimezone(input: {
  stored: string | null;
  storedSource: string | null;
  browser: string;
}): boolean {
  const { stored, storedSource, browser } = input;
  if (!isValidTimezone(browser)) return false;
  if (!stored || !isValidTimezone(stored)) return true;
  if (storedSource === 'manual') return false;
  return stored !== browser;
}

export interface TimezoneState {
  timezone: string | null;
  timezoneSource: TimezoneSource | null;
}

const asSource = (value: string | null | undefined): TimezoneSource | null =>
  value === 'browser' || value === 'manual' ? value : null;

async function readTimezone(userId: string): Promise<TimezoneState> {
  const [row] = await db
    .select({ timezone: users.timezone, timezoneSource: users.timezoneSource })
    .from(users)
    .where(eq(users.id, userId))
    .limit(1);
  return { timezone: row?.timezone ?? null, timezoneSource: asSource(row?.timezoneSource) };
}

/** App load: save the browser's zone when it is missing or has changed (and was not chosen by hand). */
export async function syncBrowserTimezone(
  userId: string,
  browser: string,
): Promise<TimezoneState & { updated: boolean }> {
  const current = await readTimezone(userId);
  if (!shouldSaveBrowserTimezone({ stored: current.timezone, storedSource: current.timezoneSource, browser })) {
    return { ...current, updated: false };
  }
  await db.update(users).set({ timezone: browser, timezoneSource: 'browser' }).where(eq(users.id, userId));
  return { timezone: browser, timezoneSource: 'browser', updated: true };
}

/** Settings: the person's own choice ('manual'), or back to following the browser ('browser'). */
export async function setUserTimezone(
  userId: string,
  timezone: string,
  source: TimezoneSource,
): Promise<TimezoneState> {
  if (!isValidTimezone(timezone)) throw new Error('Invalid timezone');
  await db.update(users).set({ timezone, timezoneSource: source }).where(eq(users.id, userId));
  return { timezone, timezoneSource: source };
}
