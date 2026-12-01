/**
 * When an agent dreams (SLP-3.2). Pure: no I/O, no clock of its own.
 *
 * The hourly cron (`/api/cron/dreams`) loads one `DreamCandidate` per
 * dream-enabled agent and keeps the ones `decideDream` says yes to. An agent
 * dreams once per local night for its owner, the owner of its drive, when
 * every one of these holds:
 *
 *   - it is between 02:00 and 05:59 in the owner's timezone (UTC when unknown);
 *   - the owner has been idle at least 4 hours (their newest session use);
 *   - the owner has talked with the agent since its last successful dream;
 *   - the agent has not dreamed in the last 20 hours (any attempt that spent,
 *     so a failure is not retried on the owner's credits the same night);
 *   - the owner's tier gets Memory (`isMemoryAvailable`).
 *
 * The hourly cadence gives each night four chances, so a busy hour or a
 * failed tick is caught up on the next one, and the 20-hour gap keeps those
 * chances from becoming four dreams.
 */

export const DREAM_FIRST_LOCAL_HOUR = 2;
export const DREAM_LAST_LOCAL_HOUR = 5;
export const DREAM_MIN_IDLE_MS = 4 * 60 * 60 * 1000;
export const DREAM_MIN_GAP_MS = 20 * 60 * 60 * 1000;

export interface DreamCandidate {
  agentPageId: string;
  ownerId: string;
  /** The owner's IANA timezone; null when it was never saved. */
  timezone: string | null;
  /** The owner's newest session use; null when they have none. */
  ownerLastActiveAt: Date | null;
  /** The newest dream of this agent that got as far as spending (any status but skipped). */
  lastDreamStartedAt: Date | null;
  /** The newest dream of this agent that succeeded: what "since its last dream" means. */
  lastSucceededDreamStartedAt: Date | null;
  /** The owner's newest message to this agent. */
  lastAgentActivityAt: Date | null;
  /** Whether the owner's tier gets Memory. */
  memoryAvailable: boolean;
}

export type DreamSkipReason = 'not_entitled' | 'not_night' | 'not_active' | 'not_idle' | 'dreamt_recently' | 'no_new_activity';

export type DreamDecision = { dream: true } | { dream: false; reason: DreamSkipReason };

function isValidTimeZone(timeZone: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone });
    return true;
  } catch {
    return false;
  }
}

/** The owner's timezone when it is a real IANA zone, else UTC. */
export function resolveDreamTimeZone(timeZone: string | null | undefined): string {
  return timeZone && isValidTimeZone(timeZone) ? timeZone : 'UTC';
}

interface LocalParts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
}

function localParts(instant: Date, timeZone: string | null | undefined): LocalParts {
  const formatter = new Intl.DateTimeFormat('en-US', {
    timeZone: resolveDreamTimeZone(timeZone),
    hourCycle: 'h23',
    year: 'numeric',
    month: 'numeric',
    day: 'numeric',
    hour: 'numeric',
    minute: 'numeric',
    second: 'numeric',
  });
  const parts: Record<string, number> = {};
  for (const part of formatter.formatToParts(instant)) {
    if (part.type !== 'literal') parts[part.type] = Number(part.value);
  }
  return {
    year: parts.year,
    month: parts.month,
    day: parts.day,
    hour: parts.hour,
    minute: parts.minute,
    second: parts.second,
  };
}

/** The hour (0–23) on the wall clock in `timeZone` (UTC when unknown). */
export function localHour(instant: Date, timeZone: string | null | undefined): number {
  return localParts(instant, timeZone).hour;
}

/** The date on the wall clock in `timeZone` (UTC when unknown), as YYYY-MM-DD. */
export function localDateKey(instant: Date, timeZone: string | null | undefined): string {
  const { year, month, day } = localParts(instant, timeZone);
  return `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

/** The wall-clock time in `timeZone` (UTC when unknown), as HH:MM. */
export function localTimeLabel(instant: Date, timeZone: string | null | undefined): string {
  const { hour, minute } = localParts(instant, timeZone);
  return `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`;
}

/** How far `timeZone`'s wall clock is ahead of UTC at `instant`, in ms. */
function offsetMs(instant: Date, timeZone: string): number {
  const p = localParts(instant, timeZone);
  const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
  return asUtc - Math.floor(instant.getTime() / 1000) * 1000;
}

/**
 * The next instant, strictly after `now`, at which the wall clock in
 * `timeZone` (UTC when unknown) reads `hour`:00 — the morning check-in time
 * for a dream's follow-ups (SLP-3.5). Correct across DST changes: the offset
 * is taken at the target instant, not at `now`.
 */
export function nextLocalTime(now: Date, timeZone: string | null | undefined, hour: number): Date {
  const zone = resolveDreamTimeZone(timeZone);
  const today = localParts(now, zone);
  for (let dayOffset = 0; dayOffset <= 2; dayOffset++) {
    const wall = Date.UTC(today.year, today.month - 1, today.day + dayOffset, hour, 0, 0);
    // Two passes: the first guess uses the offset at the wall time read as UTC,
    // the second corrects it with the offset at the instant that guess names.
    let guess = wall - offsetMs(new Date(wall), zone);
    guess = wall - offsetMs(new Date(guess), zone);
    if (guess > now.getTime()) return new Date(guess);
  }
  throw new Error('nextLocalTime: no future instant found');
}

export function decideDream(candidate: DreamCandidate, now: Date): DreamDecision {
  if (!candidate.memoryAvailable) return { dream: false, reason: 'not_entitled' };

  const hour = localHour(now, candidate.timezone);
  if (hour < DREAM_FIRST_LOCAL_HOUR || hour > DREAM_LAST_LOCAL_HOUR) return { dream: false, reason: 'not_night' };

  if (!candidate.ownerLastActiveAt) return { dream: false, reason: 'not_active' };
  if (now.getTime() - candidate.ownerLastActiveAt.getTime() < DREAM_MIN_IDLE_MS) return { dream: false, reason: 'not_idle' };

  if (candidate.lastDreamStartedAt && now.getTime() - candidate.lastDreamStartedAt.getTime() < DREAM_MIN_GAP_MS) {
    return { dream: false, reason: 'dreamt_recently' };
  }

  const since = candidate.lastSucceededDreamStartedAt;
  const activity = candidate.lastAgentActivityAt;
  if (!activity || (since && activity.getTime() <= since.getTime())) return { dream: false, reason: 'no_new_activity' };

  return { dream: true };
}

/** The candidates that should dream now, in input order. */
export function selectDreamCandidates<T extends DreamCandidate>(candidates: readonly T[], now: Date): T[] {
  return candidates.filter((candidate) => decideDream(candidate, now).dream);
}
