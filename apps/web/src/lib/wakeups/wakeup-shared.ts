/**
 * Wakeup shapes the BROWSER reads: the transcript label's data part and the
 * listing rows the Scheduled UI renders. No server imports, so client
 * components can take it without pulling Drizzle into the bundle.
 */

/** The `messages.source` value of a delivered wakeup turn (mirrors `MESSAGE_SOURCE_WAKEUP`). */
export const WAKEUP_MESSAGE_SOURCE = 'wakeup';

/** The UI part type that carries a wakeup turn's label data. */
export const WAKEUP_DATA_PART_TYPE = 'data-wakeup';

export type WakeupKind = 'at' | 'watch';
export type WakeupCreator = 'agent' | 'dream';

export interface WakeupChangeView {
  at: string;
  actor: string;
  operation: string;
  pageId: string | null;
  title: string | null;
}

/** What a delivered wakeup turn's `data-wakeup` part holds. */
export interface WakeupTurnData {
  wakeupId: string;
  kind: WakeupKind;
  /** When the wakeup or watch was set (ISO). */
  setAt: string;
  createdBy: WakeupCreator;
  prompt: string;
  changes: WakeupChangeView[];
  overflow: number;
  targetTitles: string[];
}

/** Why an agent may not watch a drive: that drive or its own is in the trash, Imago is off there, it is someone else's Imago, or it isn't in the drive. */
export type WatchBar = 'in-trash' | 'imago-off' | 'not-their-imago' | 'not-in-drive';

/** One pending wakeup or active watch, as `GET /api/wakeups` lists it. */
export interface WakeupListItem {
  id: string;
  kind: WakeupKind;
  prompt: string;
  status: 'pending' | 'firing';
  createdBy: WakeupCreator;
  /** Next fire (ISO); null for an idle watch. */
  fireAt: string | null;
  expiresAt: string | null;
  createdAt: string;
  conversationId: string;
  conversationTitle: string | null;
  agentPageId: string | null;
  agentTitle: string | null;
  /** For a watch: what it observes, readable. */
  watchTarget: string | null;
  /** Changes buffered for the next fire of a watch. */
  pendingChangeCount: number;
  /** For a watch that gets no changes at present: why. It starts again by itself once that is over. */
  quiet: WatchBar | null;
}

export function isWakeupTurnData(value: unknown): value is WakeupTurnData {
  if (typeof value !== 'object' || value === null) return false;
  const v = value as Record<string, unknown>;
  return (
    typeof v.wakeupId === 'string' &&
    (v.kind === 'at' || v.kind === 'watch') &&
    typeof v.setAt === 'string' &&
    typeof v.prompt === 'string'
  );
}

const PAST_TENSE: Record<string, string> = {
  create: 'created',
  update: 'updated',
  delete: 'deleted',
  trash: 'trashed',
  restore: 'restored',
  move: 'moved',
  reorder: 'reordered',
  rollback: 'rolled back',
};

/** Longest page title or name a change summary carries. */
export const UNTRUSTED_TEXT_MAX = 120;

/**
 * Page titles and display names are written by OTHER people, so they are untrusted when they reach a model:
 * flattened to one line (no newline can start a fake "instructions" block), control characters removed, and capped.
 */
export function flattenUntrusted(value: string, max: number = UNTRUSTED_TEXT_MAX): string {
  const flat = value.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

/**
 * "Ada updated \"Roadmap\" (2 times)", grouped by actor, operation and page in first-seen order. With `quote`
 * (the model-facing form) every name and title is a JSON string, so embedded quotes are escaped and the text reads
 * unambiguously as data.
 */
export function summarizeChanges(changes: WakeupChangeView[], options: { quote?: boolean } = {}): string[] {
  const groups = new Map<string, { change: WakeupChangeView; count: number }>();
  for (const change of changes) {
    const key = `${change.actor}\u0000${change.operation}\u0000${change.pageId ?? ''}`;
    const group = groups.get(key);
    if (group) group.count += 1;
    else groups.set(key, { change, count: 1 });
  }
  return [...groups.values()].map(({ change, count }) => {
    const verb = PAST_TENSE[change.operation] ?? flattenUntrusted(change.operation, 32);
    const actor = flattenUntrusted(change.actor) || 'Someone';
    const title = change.title ? flattenUntrusted(change.title) : null;
    const who = options.quote ? JSON.stringify(actor) : actor;
    const target = title ? (options.quote ? JSON.stringify(title) : `"${title}"`) : 'a page';
    return `${who} ${verb} ${target}${count > 1 ? ` (${count} times)` : ''}`;
  });
}
