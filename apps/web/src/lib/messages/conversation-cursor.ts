import { sql, type SQL } from '@pagespace/db/operators';
import { parseMessageCursor } from '@pagespace/lib/services/message-cursor';

/**
 * Where one page of the DM conversations, or of the inbox, ends and the next begins: `<lastMessageAt>|<id>`, the time as the database
 * writes it, to the microsecond, and empty for a conversation nobody has written in. Those come last.
 */
export interface ConversationCursor {
  lastMessageAt: string | null;
  /** null in a cursor from before #3555, which was a time only. */
  id: string | null;
}

/** Reads a cursor of this format or the older one; null when it is neither. */
export const parseConversationCursor = (text: string): ConversationCursor | null => {
  if (text.startsWith('|')) return text.length > 1 ? { lastMessageAt: null, id: text.slice(1) } : null;
  const timeOnly = !text.includes('|');
  const parsed = parseMessageCursor(timeOnly ? `${text}|-` : text);
  return parsed && { lastMessageAt: parsed.createdAt, id: timeOnly ? null : parsed.id };
};

/** The columns a list is sorted by, both descending: when the row was last written in, nulls last, and its id. */
export interface ConversationSort {
  time: SQL;
  id: SQL;
}

/** Selects the row's own cursor. */
export const cursorOf = ({ time, id }: ConversationSort): SQL =>
  sql`coalesce(to_char(${time}, 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'), '') || '|' || ${id}`;

/** The rows past the cursor: further down the list, or with `before` further up. */
export const pastCursor = ({ time, id: rowId }: ConversationSort, { lastMessageAt, id }: ConversationCursor, direction: 'before' | 'after'): SQL => {
  if (direction === 'before') {
    if (lastMessageAt === null) return sql`(${time} IS NOT NULL OR ${rowId} > ${id})`;
    return id === null
      ? sql`${time} > ${lastMessageAt}::timestamp`
      : sql`(${time}, ${rowId}) > (${lastMessageAt}::timestamp, ${id})`;
  }
  if (lastMessageAt === null) return sql`(${time} IS NULL AND ${rowId} < ${id})`;
  return id === null
    ? sql`(${time} < ${lastMessageAt}::timestamp OR ${time} IS NULL)`
    : sql`((${time}, ${rowId}) < (${lastMessageAt}::timestamp, ${id}) OR ${time} IS NULL)`;
};

/** Puts rows of several lists in one, by their cursors. Each list must have its ids in byte order (`COLLATE "C"`), as this has. */
export const byCursor = (a: { cursor: string }, b: { cursor: string }): number => {
  const [aEmpty, bEmpty] = [a.cursor.startsWith('|'), b.cursor.startsWith('|')];
  if (aEmpty !== bEmpty) return aEmpty ? 1 : -1;
  if (a.cursor === b.cursor) return 0;
  return a.cursor < b.cursor ? 1 : -1;
};
