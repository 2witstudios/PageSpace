/**
 * The agent-message delivery policy (SLP-2.3): whether a `notify_user` call raises an
 * AGENT_MESSAGE notification now, holds it until quiet hours end, or drops it.
 *
 * Pure: every input (the person's preferences, their timezone, the clock, and whether the call
 * is still within today's cap) is passed in, so the whole decision is unit-testable across
 * timezones, wrapping quiet windows and DST transitions. The effectful half — reading the row,
 * spending the cap on the distributed rate limiter, recording the outcome, creating the
 * notification — lives in `agent-messages.ts`.
 *
 * Whatever this decides, the agent's message itself has already landed in the conversation:
 * only the notification about it is held or dropped (plan decision D3).
 */

export interface AgentMessagePreferences {
  agentMessagesEnabled: boolean;
  quietHoursEnabled: boolean;
  /** Local "HH:MM". */
  quietHoursStart: string;
  /** Local "HH:MM". */
  quietHoursEnd: string;
  dailyCap: number;
}

/** What a person with no preference row gets (opt-out, plan decision D3). */
export const DEFAULT_AGENT_MESSAGE_PREFERENCES: Readonly<AgentMessagePreferences> = Object.freeze({
  agentMessagesEnabled: true,
  quietHoursEnabled: true,
  quietHoursStart: '22:00',
  quietHoursEnd: '08:00',
  dailyCap: 5,
});

export const AGENT_MESSAGE_DAILY_CAP_MIN = 1;
export const AGENT_MESSAGE_DAILY_CAP_MAX = 20;

const DEFAULT_TIMEZONE = 'UTC';
const CLOCK_PATTERN = /^([01]\d|2[0-3]):([0-5]\d)$/;
const MINUTE_MS = 60_000;
const DAY_MS = 24 * 60 * MINUTE_MS;

export type AgentMessageDecision =
  | { outcome: 'delivered'; reason: 'sent'; localDate: string }
  | { outcome: 'held'; reason: 'quiet_hours'; localDate: string; releaseAt: Date }
  | { outcome: 'dropped'; reason: 'opted_out' | 'daily_cap'; localDate: string };

export type AgentMessageOutcome = AgentMessageDecision['outcome'];

/** "HH:MM" → minutes since local midnight; null for anything else. */
export function parseClockTime(value: string): number | null {
  const match = CLOCK_PATTERN.exec(value);
  if (!match) return null;
  return Number(match[1]) * 60 + Number(match[2]);
}

const isValidCap = (value: unknown): value is number =>
  typeof value === 'number' &&
  Number.isInteger(value) &&
  value >= AGENT_MESSAGE_DAILY_CAP_MIN &&
  value <= AGENT_MESSAGE_DAILY_CAP_MAX;

/**
 * A stored row (or none) → the preferences in force. No row means the defaults; a field that is
 * somehow out of range falls back to its own default rather than voiding the whole row.
 */
export function resolveAgentMessagePreferences(
  row: AgentMessagePreferences | null | undefined,
): AgentMessagePreferences {
  if (!row) return { ...DEFAULT_AGENT_MESSAGE_PREFERENCES };
  return {
    agentMessagesEnabled: row.agentMessagesEnabled,
    quietHoursEnabled: row.quietHoursEnabled,
    quietHoursStart: parseClockTime(row.quietHoursStart) === null ? DEFAULT_AGENT_MESSAGE_PREFERENCES.quietHoursStart : row.quietHoursStart,
    quietHoursEnd: parseClockTime(row.quietHoursEnd) === null ? DEFAULT_AGENT_MESSAGE_PREFERENCES.quietHoursEnd : row.quietHoursEnd,
    dailyCap: isValidCap(row.dailyCap) ? row.dailyCap : DEFAULT_AGENT_MESSAGE_PREFERENCES.dailyCap,
  };
}

/** True when `timezone` is an IANA zone this runtime's Intl knows. */
export function isValidTimezone(timezone: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: timezone });
    return true;
  } catch {
    return false;
  }
}

/** The person's stored timezone, or UTC when it is missing or unusable (SLP-2.4 fallback). */
export function resolveTimezone(timezone: string | null | undefined): string {
  const trimmed = timezone?.trim();
  if (!trimmed) return DEFAULT_TIMEZONE;
  return isValidTimezone(trimmed) ? trimmed : DEFAULT_TIMEZONE;
}

interface WallClock {
  year: number;
  month: number;
  day: number;
  /** Minutes since local midnight. */
  minutes: number;
}

const formatters = new Map<string, Intl.DateTimeFormat>();
function formatterFor(timezone: string): Intl.DateTimeFormat {
  let formatter = formatters.get(timezone);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat('en-US', {
      timeZone: timezone,
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
    });
    formatters.set(timezone, formatter);
  }
  return formatter;
}

function wallClock(instant: Date, timezone: string): WallClock {
  const parts = formatterFor(timezone).formatToParts(instant);
  const part = (type: Intl.DateTimeFormatPartTypes): number => Number(parts.find((p) => p.type === type)?.value ?? 0);
  return {
    year: part('year'),
    month: part('month'),
    day: part('day'),
    minutes: part('hour') * 60 + part('minute'),
  };
}

/** The local offset from UTC at `instant`, in ms (whole minutes; seconds are ignored). */
function offsetMs(instant: Date, timezone: string): number {
  const clock = wallClock(instant, timezone);
  const asUtc = Date.UTC(clock.year, clock.month - 1, clock.day) + clock.minutes * MINUTE_MS;
  const flooredInstant = Math.floor(instant.getTime() / MINUTE_MS) * MINUTE_MS;
  return asUtc - flooredInstant;
}

const pad = (value: number): string => String(value).padStart(2, '0');

/** The person's local calendar day at `now`, "YYYY-MM-DD" (the daily cap's bucket). */
export function localDateKey(now: Date, timezone: string): string {
  const clock = wallClock(now, timezone);
  return `${clock.year}-${pad(clock.month)}-${pad(clock.day)}`;
}

/**
 * Whether `now` falls in the local quiet window [start, end). A window whose start is later
 * than its end wraps past midnight (22:00–08:00). Start equal to end is no window at all.
 */
export function isWithinQuietHours(now: Date, timezone: string, start: string, end: string): boolean {
  const startMinutes = parseClockTime(start);
  const endMinutes = parseClockTime(end);
  if (startMinutes === null || endMinutes === null || startMinutes === endMinutes) return false;
  const { minutes } = wallClock(now, timezone);
  return startMinutes < endMinutes
    ? minutes >= startMinutes && minutes < endMinutes
    : minutes >= startMinutes || minutes < endMinutes;
}

/**
 * The instant a local wall-clock time occurs on a given local date. Resolves the offset in two
 * passes so a date on either side of a DST change lands on that date's own offset. A wall time
 * that does not exist (inside a spring-forward gap) resolves to the first instant after the gap.
 */
function instantOfLocalTime(year: number, month: number, day: number, minutes: number, timezone: string): Date {
  const wallAsUtc = Date.UTC(year, month - 1, day) + minutes * MINUTE_MS;
  const firstGuess = wallAsUtc - offsetMs(new Date(wallAsUtc), timezone);
  const secondOffset = offsetMs(new Date(firstGuess), timezone);
  const secondGuess = wallAsUtc - secondOffset;
  const matches = (candidate: number): boolean => {
    const clock = wallClock(new Date(candidate), timezone);
    return clock.year === year && clock.month === month && clock.day === day && clock.minutes === minutes;
  };
  if (matches(secondGuess)) return new Date(secondGuess);
  if (matches(firstGuess)) return new Date(firstGuess);

  // In a gap: the two guesses straddle the transition. Find the first minute on the later
  // offset — the moment the skipped wall time would have been reached.
  let low = Math.min(firstGuess, secondGuess);
  let high = Math.max(firstGuess, secondGuess);
  const laterOffset = offsetMs(new Date(high), timezone);
  while (high - low > MINUTE_MS) {
    const mid = low + Math.floor((high - low) / 2 / MINUTE_MS) * MINUTE_MS;
    if (offsetMs(new Date(mid), timezone) === laterOffset) high = mid;
    else low = mid;
  }
  return new Date(high);
}

/** The next instant strictly after `now` at which the local clock reads `clockMinutes`. */
export function nextLocalTimeAfter(now: Date, timezone: string, clockMinutes: number): Date {
  const today = wallClock(now, timezone);
  for (let dayOffset = 0; dayOffset < 3; dayOffset += 1) {
    const date = new Date(Date.UTC(today.year, today.month - 1, today.day) + dayOffset * DAY_MS);
    const candidate = instantOfLocalTime(date.getUTCFullYear(), date.getUTCMonth() + 1, date.getUTCDate(), clockMinutes, timezone);
    if (candidate.getTime() > now.getTime()) return candidate;
  }
  // Unreachable for any real timezone (a local time recurs within two days); keep a sane bound.
  return new Date(now.getTime() + DAY_MS);
}

/** Only a person who has not opted out spends a slot of their daily cap. */
export function needsDailyCapCheck(preferences: AgentMessagePreferences): boolean {
  return preferences.agentMessagesEnabled;
}

/**
 * The decision. Order: opt-out (nothing is raised, nothing is spent), then the daily cap (held
 * notifications count against the day they were raised), then quiet hours (hold until the
 * window closes), else deliver now.
 */
export function decideAgentMessageDelivery(input: {
  preferences: AgentMessagePreferences;
  timezone: string;
  now: Date;
  /** Result of spending one slot of today's cap; ignored when the person opted out. */
  withinDailyCap: boolean;
}): AgentMessageDecision {
  const { preferences, now, withinDailyCap } = input;
  const timezone = resolveTimezone(input.timezone);
  const localDate = localDateKey(now, timezone);

  if (!preferences.agentMessagesEnabled) return { outcome: 'dropped', reason: 'opted_out', localDate };
  if (!withinDailyCap) return { outcome: 'dropped', reason: 'daily_cap', localDate };

  if (
    preferences.quietHoursEnabled &&
    isWithinQuietHours(now, timezone, preferences.quietHoursStart, preferences.quietHoursEnd)
  ) {
    const endMinutes = parseClockTime(preferences.quietHoursEnd) ?? 0;
    return { outcome: 'held', reason: 'quiet_hours', localDate, releaseAt: nextLocalTimeAfter(now, timezone, endMinutes) };
  }

  return { outcome: 'delivered', reason: 'sent', localDate };
}

export type AgentMessagePreferencesPatch = Partial<AgentMessagePreferences>;

const BOOLEAN_FIELDS = ['agentMessagesEnabled', 'quietHoursEnabled'] as const;
const CLOCK_FIELDS = ['quietHoursStart', 'quietHoursEnd'] as const;
const PATCH_FIELDS: ReadonlySet<string> = new Set([...BOOLEAN_FIELDS, ...CLOCK_FIELDS, 'dailyCap']);

/** A settings PATCH body → the fields to write, or why it is refused. */
export function validateAgentMessagePreferencesPatch(
  body: unknown,
): { patch: AgentMessagePreferencesPatch } | { error: string } {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) return { error: 'Body must be an object' };
  const record = body as Record<string, unknown>;
  const keys = Object.keys(record);
  if (keys.length === 0) return { error: 'Nothing to update' };
  const unknownKey = keys.find((key) => !PATCH_FIELDS.has(key));
  if (unknownKey) return { error: `Unknown field: ${unknownKey}` };

  const patch: AgentMessagePreferencesPatch = {};
  for (const field of BOOLEAN_FIELDS) {
    if (field in record) {
      if (typeof record[field] !== 'boolean') return { error: `${field} must be true or false` };
      patch[field] = record[field] as boolean;
    }
  }
  for (const field of CLOCK_FIELDS) {
    if (field in record) {
      const value = record[field];
      if (typeof value !== 'string' || parseClockTime(value) === null) return { error: `${field} must be a time like 22:00` };
      patch[field] = value;
    }
  }
  if ('dailyCap' in record) {
    if (!isValidCap(record.dailyCap)) {
      return { error: `dailyCap must be a whole number from ${AGENT_MESSAGE_DAILY_CAP_MIN} to ${AGENT_MESSAGE_DAILY_CAP_MAX}` };
    }
    patch.dailyCap = record.dailyCap;
  }
  return { patch };
}
