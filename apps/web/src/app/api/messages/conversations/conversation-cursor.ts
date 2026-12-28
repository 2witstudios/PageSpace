import { sql, type SQL } from '@pagespace/db/operators';
import { parseMessageCursor } from '@pagespace/lib/services/message-cursor';

/**
 * Where one page of the DM conversations ends and the next begins: `<lastMessageAt>|<id>`, the time as the database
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

/** The cursor of the row `c`. */
export const CONVERSATION_CURSOR = sql`coalesce(to_char(c."lastMessageAt", 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'), '') || '|' || c.id`;

/** The conversations `c` past the cursor: further down the list, or with `before` further up. */
export const pastCursor = ({ lastMessageAt, id }: ConversationCursor, direction: 'before' | 'after'): SQL => {
  if (direction === 'before') {
    if (lastMessageAt === null) return sql`(c."lastMessageAt" IS NOT NULL OR c.id > ${id})`;
    return id === null
      ? sql`c."lastMessageAt" > ${lastMessageAt}::timestamp`
      : sql`(c."lastMessageAt", c.id) > (${lastMessageAt}::timestamp, ${id})`;
  }
  if (lastMessageAt === null) return sql`(c."lastMessageAt" IS NULL AND c.id < ${id})`;
  return id === null
    ? sql`(c."lastMessageAt" < ${lastMessageAt}::timestamp OR c."lastMessageAt" IS NULL)`
    : sql`((c."lastMessageAt", c.id) < (${lastMessageAt}::timestamp, ${id}) OR c."lastMessageAt" IS NULL)`;
};
