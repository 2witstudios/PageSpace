/**
 * The decisions behind agent wakeups and watches (epic Agent Sleep, SLP-1), as
 * pure functions over plain inputs: no I/O, no clock, no randomness. Every
 * refusal is a sentence a model can read and act on, because the tools hand
 * these straight back as the tool result.
 */

import { parseDateTime, normalizeTimezone } from '@/lib/ai/core/timestamp-utils';

export const WAKEUP_LIMITS = Object.freeze({
  /** Pending (or firing) wakeups and watches one owner may hold on one agent. */
  maxPendingPerAgent: 20,
  minDelaySeconds: 60,
  maxHorizonDays: 90,
  maxPromptLength: 4000,
  /** A timed wakeup the cron could not deliver within this long of its fire time expires instead. */
  atGraceMs: 24 * 60 * 60 * 1000,
  watchDefaultExpiryDays: 7,
  watchMaxExpiryDays: 90,
  /** A burst of matching changes inside this window becomes one turn. */
  watchDebounceMs: 2 * 60 * 1000,
  watchMaxFiresPerDay: 24,
  /** Changes kept per burst for the summary; the rest are counted. */
  watchBufferCap: 50,
  /** Targets one watch may name. */
  watchMaxTargets: 25,
  /** A claim older than this is presumed dead and reset. */
  stuckFiringMs: 10 * 60 * 1000,
  /** Delivery attempts for one fire before it is recorded as failed. */
  maxDeliveryAttempts: 3,
});

const DAY_MS = 24 * 60 * 60 * 1000;

export type Decision<T> = { ok: true; value: T } | { ok: false; refusal: string };

const refuse = <T>(refusal: string): Decision<T> => ({ ok: false, refusal });
const accept = <T>(value: T): Decision<T> => ({ ok: true, value });

/** The conversation the turn runs in, as the tool binds it. */
export interface BoundConversation {
  id: string;
  userId: string;
  isActive: boolean;
  type: string;
  /** For a page conversation, the agent page it belongs to. */
  agentPageId: string | null;
}

export interface BindingInput {
  /** The turn's user. */
  userId: string;
  /** The agent from the execution context; null for the global assistant. */
  agentPageId: string | null;
  /** The conversation from the execution context, as loaded. `undefined` = none in context. */
  conversationId: string | undefined;
  conversation: BoundConversation | null;
}

export interface Binding {
  userId: string;
  agentPageId: string | null;
  conversationId: string;
}

/**
 * Bind a new wakeup to the turn's own conversation. Refuses when there is none,
 * when the turn's user does not own it, and when it belongs to another agent —
 * a wakeup always resumes the conversation that scheduled it, as its owner.
 */
export function decideBinding(input: BindingInput): Decision<Binding> {
  if (!input.conversationId) {
    return refuse(
      'Cannot schedule a wakeup: this turn is not running in a saved conversation, so there is nowhere to wake up into.',
    );
  }
  const conversation = input.conversation;
  if (!conversation || !conversation.isActive) {
    return refuse('Cannot schedule a wakeup: this conversation no longer exists.');
  }
  if (conversation.userId !== input.userId) {
    return refuse(
      'Cannot schedule a wakeup: this conversation belongs to another person. Only the conversation\'s owner can schedule wakeups into it.',
    );
  }
  if (input.agentPageId !== null && conversation.agentPageId !== input.agentPageId) {
    return refuse('Cannot schedule a wakeup: this conversation belongs to a different agent.');
  }
  if (input.agentPageId === null && conversation.type !== 'global') {
    return refuse('Cannot schedule a wakeup: this conversation is not an assistant conversation.');
  }
  return accept({ userId: input.userId, agentPageId: input.agentPageId, conversationId: conversation.id });
}

/** Refuse once the owner already holds the cap on this agent. */
export function decidePendingCap(pendingCount: number): Decision<null> {
  if (pendingCount >= WAKEUP_LIMITS.maxPendingPerAgent) {
    return refuse(
      `Cannot schedule: you already have ${pendingCount} pending wakeups and watches on this agent (the limit is ${WAKEUP_LIMITS.maxPendingPerAgent}). Use list_wakeups and cancel_wakeup to free one first.`,
    );
  }
  return accept(null);
}

export function decidePrompt(prompt: string): Decision<string> {
  const trimmed = prompt.trim();
  if (trimmed.length === 0) {
    return refuse('Give the wakeup a prompt: the note your future self should act on when it fires.');
  }
  if (trimmed.length > WAKEUP_LIMITS.maxPromptLength) {
    return refuse(`The wakeup prompt is too long (${trimmed.length} characters; the limit is ${WAKEUP_LIMITS.maxPromptLength}).`);
  }
  return accept(trimmed);
}

export interface FireTimeInput {
  delaySeconds?: number;
  at?: string;
  now: Date;
  timezone?: string | null;
}

/**
 * When a timed wakeup fires. Exactly one of `delaySeconds` and `at`; at least
 * 60 seconds out; at most 90 days out.
 */
export function decideFireTime(input: FireTimeInput): Decision<{ fireAt: Date; expiresAt: Date }> {
  const hasDelay = input.delaySeconds !== undefined && input.delaySeconds !== null;
  const hasAt = typeof input.at === 'string' && input.at.trim().length > 0;
  if (hasDelay === hasAt) {
    return refuse('Give exactly one of delaySeconds (seconds from now) or at (a date and time).');
  }

  let fireAt: Date;
  if (hasDelay) {
    const delay = input.delaySeconds as number;
    if (!Number.isFinite(delay)) return refuse('delaySeconds must be a number of seconds.');
    if (delay < WAKEUP_LIMITS.minDelaySeconds) {
      return refuse(
        `A wakeup must be at least ${WAKEUP_LIMITS.minDelaySeconds} seconds away (you asked for ${delay}). For anything sooner, just keep working in this turn.`,
      );
    }
    fireAt = new Date(input.now.getTime() + Math.round(delay) * 1000);
  } else {
    try {
      fireAt = parseDateTime((input.at as string).trim(), input.now, normalizeTimezone(input.timezone));
    } catch (error) {
      return refuse(error instanceof Error ? error.message : 'Could not read that date.');
    }
    if (Number.isNaN(fireAt.getTime())) return refuse(`Could not read the date "${input.at}".`);
    const lead = fireAt.getTime() - input.now.getTime();
    if (lead < WAKEUP_LIMITS.minDelaySeconds * 1000) {
      return refuse(
        `That time is ${lead < 0 ? 'in the past' : 'less than a minute away'}. A wakeup must be at least ${WAKEUP_LIMITS.minDelaySeconds} seconds in the future.`,
      );
    }
  }

  if (fireAt.getTime() - input.now.getTime() > WAKEUP_LIMITS.maxHorizonDays * DAY_MS) {
    return refuse(`A wakeup can be at most ${WAKEUP_LIMITS.maxHorizonDays} days away.`);
  }
  return accept({ fireAt, expiresAt: new Date(fireAt.getTime() + WAKEUP_LIMITS.atGraceMs) });
}

/** The activity operations a watch may filter on. */
export const WATCHABLE_OPERATIONS = Object.freeze([
  'create',
  'update',
  'delete',
  'trash',
  'restore',
  'move',
  'reorder',
  'rollback',
] as const);

export interface WatchTargetInput {
  pageIds?: string[];
  folderIds?: string[];
  taskListId?: string;
  operations?: string[];
}

export type WatchTarget =
  | { family: 'pages'; ids: string[]; operations: string[] | null }
  | { family: 'folders'; ids: string[]; operations: string[] | null }
  | { family: 'taskList'; ids: [string]; operations: string[] | null };

/** Exactly one target family, de-duplicated, bounded, with known operations. */
export function decideWatchTarget(input: WatchTargetInput): Decision<WatchTarget> {
  const pageIds = unique(input.pageIds);
  const folderIds = unique(input.folderIds);
  const taskListId = input.taskListId?.trim() || undefined;
  const families = [pageIds.length > 0, folderIds.length > 0, taskListId !== undefined].filter(Boolean).length;
  if (families !== 1) {
    return refuse('Watch exactly one kind of target: pageIds, folderIds, or taskListId.');
  }
  const ids = pageIds.length > 0 ? pageIds : folderIds;
  if (ids.length > WAKEUP_LIMITS.watchMaxTargets) {
    return refuse(`A watch can name at most ${WAKEUP_LIMITS.watchMaxTargets} pages or folders.`);
  }

  let operations: string[] | null = null;
  if (input.operations && input.operations.length > 0) {
    const allowed = new Set<string>(WATCHABLE_OPERATIONS);
    const unknown = input.operations.filter((op) => !allowed.has(op));
    if (unknown.length > 0) {
      return refuse(`Unknown operation${unknown.length > 1 ? 's' : ''} ${unknown.join(', ')}. Watchable operations: ${WATCHABLE_OPERATIONS.join(', ')}.`);
    }
    operations = unique(input.operations);
  }

  if (taskListId) return accept({ family: 'taskList', ids: [taskListId], operations });
  if (pageIds.length > 0) return accept({ family: 'pages', ids: pageIds, operations });
  return accept({ family: 'folders', ids: folderIds, operations });
}

/**
 * How long a watch lives: seconds, or a short duration like "12h", "3d", "2w".
 * Default 7 days, maximum 90.
 */
export function decideWatchExpiry(expiresIn: number | string | undefined, now: Date): Decision<Date> {
  if (expiresIn === undefined || expiresIn === '') {
    return accept(new Date(now.getTime() + WAKEUP_LIMITS.watchDefaultExpiryDays * DAY_MS));
  }
  const seconds = typeof expiresIn === 'number' ? expiresIn : parseDurationSeconds(expiresIn);
  if (seconds === null || !Number.isFinite(seconds)) {
    return refuse(`Could not read expiresIn "${expiresIn}". Use seconds, or a duration like "12h", "3d" or "2w".`);
  }
  if (seconds < WAKEUP_LIMITS.minDelaySeconds) {
    return refuse(`A watch must last at least ${WAKEUP_LIMITS.minDelaySeconds} seconds.`);
  }
  if (seconds * 1000 > WAKEUP_LIMITS.watchMaxExpiryDays * DAY_MS) {
    return refuse(`A watch can last at most ${WAKEUP_LIMITS.watchMaxExpiryDays} days.`);
  }
  return accept(new Date(now.getTime() + Math.round(seconds) * 1000));
}

const DURATION_UNITS: Record<string, number> = { s: 1, m: 60, h: 3600, d: 86400, w: 604800 };

function parseDurationSeconds(value: string): number | null {
  const match = /^\s*(\d+(?:\.\d+)?)\s*([smhdw])\s*$/i.exec(value);
  if (!match) {
    const numeric = Number(value);
    return value.trim() !== '' && Number.isFinite(numeric) ? numeric : null;
  }
  return Number(match[1]) * DURATION_UNITS[match[2].toLowerCase()];
}

function unique(values: string[] | undefined): string[] {
  if (!values) return [];
  return [...new Set(values.map((v) => v.trim()).filter((v) => v.length > 0))];
}

/**
 * The owner's local rendering of an instant, e.g. "Mon 30 Nov 2026, 14:02 (Europe/London)".
 * Falls back to UTC, labelled, when the owner has no timezone on file.
 */
export function formatOwnerLocalTime(instant: Date, timezone?: string | null): string {
  const tz = normalizeTimezone(timezone);
  const formatted = new Intl.DateTimeFormat('en-GB', {
    timeZone: tz,
    weekday: 'short',
    day: 'numeric',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).format(instant);
  return `${formatted.replace(/ at /, ', ')} (${tz})`;
}

/**
 * Whether a watch may fire now, under the 24-fires-per-rolling-day cap. Returns
 * the window to record after the fire, or when the cap lifts.
 */
export function decideWatchFireWindow(input: {
  now: Date;
  windowStartedAt: Date | null;
  windowFireCount: number;
}): { allowed: true; windowStartedAt: Date; windowFireCount: number } | { allowed: false; retryAt: Date } {
  const { now, windowStartedAt, windowFireCount } = input;
  const windowOpen = windowStartedAt !== null && now.getTime() - windowStartedAt.getTime() < DAY_MS;
  if (!windowOpen) return { allowed: true, windowStartedAt: now, windowFireCount: 1 };
  if (windowFireCount >= WAKEUP_LIMITS.watchMaxFiresPerDay) {
    return { allowed: false, retryAt: new Date(windowStartedAt.getTime() + DAY_MS) };
  }
  return { allowed: true, windowStartedAt, windowFireCount: windowFireCount + 1 };
}
