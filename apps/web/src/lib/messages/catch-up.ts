import { isPending } from './reconcile-optimistic';
import { mergeSnapshot } from './merge-snapshot';

/** One page of a history that is read from its newest message back. Oldest first within the page. */
export interface HistoryPage<T> {
  messages: T[];
  /** Asks for the page before this one; null when there is none. */
  nextCursor: string | null;
}

/** The newest stretch of a history, without holes. */
export interface HistoryRange<T> {
  rows: T[];
  nextCursor: string | null;
  /** It reaches back to what is already loaded, so what is loaded before it can stay. */
  joins: boolean;
}

/** How many pages one catch-up reads before it gives up joining and starts again from the latest. */
export const MAX_CATCH_UP_PAGES = 5;

export const sentAt = (row: { createdAt: string | Date }): number => new Date(row.createdAt).getTime();

/**
 * Reads pages back from the latest until they reach `since`, the time up to which the history on
 * screen is known to be complete (null: nothing is, so the latest page is the answer). Past
 * MAX_CATCH_UP_PAGES the answer is the latest page alone: keeping what was loaded before it would
 * leave a hole nothing shows.
 */
export async function fetchBackTo<T extends { createdAt: string | Date }>(
  fetchPage: (cursor: string | null) => Promise<HistoryPage<T>>,
  since: number | null,
  wanted: () => boolean = () => true,
): Promise<HistoryRange<T>> {
  const latest = await fetchPage(null);
  let { messages: rows, nextCursor } = latest;
  for (let pages = 1; ; pages += 1) {
    // Earlier, not equal: a missed message can be stored in the same millisecond as the last one seen.
    const joins = since !== null && rows.length > 0 && sentAt(rows[0]) < since;
    // With no older page, the range is the whole history: a row before it no longer exists.
    if (since === null || joins || nextCursor === null) return { rows, nextCursor, joins: joins && nextCursor !== null };
    if (pages === MAX_CATCH_UP_PAGES || !wanted()) return { rows: latest.messages, nextCursor: latest.nextCursor, joins: false };
    const older = await fetchPage(nextCursor);
    rows = [...older.messages, ...rows];
    nextCursor = older.nextCursor;
  }
}

/**
 * The history on screen with `range` put in: the server's rows inside the range (so an edit, a
 * deletion or a reply count is the server's), what was loaded before it when it joins, and the
 * unfinished sends after it.
 */
export function mergeRange<T extends { id: string; createdAt: string | Date }>(
  held: HistoryPage<T>,
  range: HistoryRange<T>,
  authorOf: (row: T) => string | null | undefined,
  looksLikeSameSend: (pending: T, confirmed: T) => boolean,
): HistoryPage<T> {
  const inRange = new Set(range.rows.map((row) => row.id));
  // A row stored in the same millisecond as the range's first may be from the page before: it stays.
  const older = range.joins
    ? held.messages.filter((row) => !isPending(row) && !inRange.has(row.id) && sentAt(row) <= sentAt(range.rows[0]))
    : [];
  return {
    messages: [...older, ...mergeSnapshot(held.messages, range.rows, authorOf, looksLikeSameSend)],
    nextCursor: older.length > 0 ? held.nextCursor : range.nextCursor,
  };
}
