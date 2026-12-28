/**
 * How wakeups read in the UI, in the VIEWER's own timezone and locale. Pure:
 * every function takes `now` (and, for tests, a locale and zone) explicitly.
 */

import type { WakeupListItem, WakeupTurnData, WatchBar } from './wakeup-shared';

export interface DisplayOptions {
  now: Date;
  locale?: string;
  timeZone?: string;
}

const DAY_MS = 24 * 60 * 60 * 1000;

function dayKey(instant: Date, timeZone?: string): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(instant);
}

/**
 * A wakeup time as people say it: "today 14:02", "tomorrow 09:00",
 * "Thu 09:00" within the week, otherwise "Mon 14 Dec, 09:00".
 */
export function formatWakeupWhen(iso: string, { now, locale, timeZone }: DisplayOptions): string {
  const instant = new Date(iso);
  const time = new Intl.DateTimeFormat(locale, { timeZone, hour: '2-digit', minute: '2-digit', hour12: false }).format(instant);
  const today = dayKey(now, timeZone);
  const target = dayKey(instant, timeZone);
  if (target === today) return `today ${time}`;
  if (target === dayKey(new Date(now.getTime() + DAY_MS), timeZone)) return `tomorrow ${time}`;
  if (target === dayKey(new Date(now.getTime() - DAY_MS), timeZone)) return `yesterday ${time}`;
  const distance = Math.abs(instant.getTime() - now.getTime());
  if (distance < 6 * DAY_MS) {
    const weekday = new Intl.DateTimeFormat(locale, { timeZone, weekday: 'short' }).format(instant);
    return `${weekday} ${time}`;
  }
  const date = new Intl.DateTimeFormat(locale, { timeZone, weekday: 'short', day: 'numeric', month: 'short' }).format(instant);
  return `${date}, ${time}`;
}

/** The transcript label of a delivered wakeup turn. */
export function wakeupTurnLabel(data: WakeupTurnData | null, options: DisplayOptions): string {
  if (!data) return 'Scheduled wakeup';
  const setAt = formatWakeupWhen(data.setAt, options);
  const origin = data.createdBy === 'dream' ? ' during a dream' : '';
  if (data.kind === 'watch') {
    const count = data.changes.length + data.overflow;
    return `Watch triggered — ${count} ${count === 1 ? 'change' : 'changes'} · set ${setAt}${origin}`;
  }
  return `Scheduled wakeup — set ${setAt}${origin}`;
}

/** The chip above the composer: the soonest wakeup, else a watch that gets changes, else a quiet one; then how many more. */
export function pendingWakeupsChipLabel(agentName: string, items: WakeupListItem[], options: DisplayOptions): string | null {
  if (items.length === 0) return null;
  const timed = items
    .filter((item) => item.fireAt !== null && item.kind === 'at')
    .sort((a, b) => (a.fireAt as string).localeCompare(b.fireAt as string));
  const more = items.length - 1;
  const suffix = more > 0 ? ` · +${more} more` : '';
  if (timed.length > 0) {
    return `${agentName} will check back ${formatWakeupWhen(timed[0].fireAt as string, options)}${suffix}`;
  }
  const watches = items.filter((item) => item.kind === 'watch');
  const watch = watches.find((item) => !item.quiet) ?? watches[0];
  if (watch?.quiet) return `Quiet watch${watch.watchTarget ? ` · ${watch.watchTarget}` : ''}${suffix}`;
  return `${agentName} is watching ${watch?.watchTarget ?? 'for changes'}${suffix}`;
}

/** Why a watch gets no changes at present, said to the person and to the agent. */
export const QUIET_TEXT: Record<WatchBar, string> = {
  'in-trash': 'its drive is in the trash',
  'imago-off': 'Imago is off in that drive',
  'not-their-imago': 'this Imago works only for the person it belongs to',
  'not-in-drive': "the agent isn't in that drive",
};

/** One row's "when" in a listing: next fire, or what a watch observes and until when. */
export function wakeupScheduleText(item: WakeupListItem, options: DisplayOptions): string {
  if (item.kind === 'at') {
    return item.fireAt ? `Fires ${formatWakeupWhen(item.fireAt, options)}` : 'Firing now';
  }
  const parts: string[] = [];
  if (item.quiet) parts.push(QUIET_TEXT[item.quiet]);
  else if (item.pendingChangeCount > 0 && item.fireAt) {
    parts.push(`${item.pendingChangeCount} ${item.pendingChangeCount === 1 ? 'change' : 'changes'} queued · fires ${formatWakeupWhen(item.fireAt, options)}`);
  }
  if (item.expiresAt) parts.push(`until ${formatWakeupWhen(item.expiresAt, options)}`);
  return [item.quiet ? 'Quiet' : 'Watching', ...parts].join(' · ');
}
