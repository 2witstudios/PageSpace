/**
 * Where one page of a message list ends and the next begins: `<createdAt>|<id>`.
 *
 * Postgres keeps `createdAt` in microseconds and a JavaScript Date only in milliseconds. A cursor made
 * from a Date is therefore earlier than its own message, and paging by it skips messages of the same
 * millisecond in one direction and repeats them in the other. So the time is written by the database
 * and handed back to it as text, never through a Date.
 *
 * @module @pagespace/lib/services/message-cursor
 */

import { and, eq, gt, lt, or, sql, type SQL } from '@pagespace/db/operators';
import type { channelMessages } from '@pagespace/db/schema/chat';
import type { directMessages } from '@pagespace/db/schema/social';

type MessageTable = typeof channelMessages | typeof directMessages;

export interface MessageCursor {
  /** ISO 8601 in UTC, to the microsecond. */
  createdAt: string;
  id: string;
  /** Written before cursors had microseconds: the time is cut to its millisecond. */
  cut: boolean;
}

/** Reads a cursor of this format or the older one (milliseconds); null when it is neither. */
export function parseMessageCursor(text: string): MessageCursor | null {
  const separator = text.lastIndexOf('|');
  if (separator === -1) return null;
  const time = text.slice(0, separator);
  const id = text.slice(separator + 1);
  const date = new Date(time);
  if (Number.isNaN(date.getTime()) || !id) return null;
  const written = date.toISOString();
  // Past the year 9999 it is written in a way Postgres does not read.
  if (!/^\d{4}-/.test(written)) return null;
  const micros = /\.\d{3}(\d{1,3})/.exec(time)?.[1];
  return { createdAt: `${written.slice(0, -1)}${(micros ?? '').padEnd(3, '0')}Z`, id, cut: micros === undefined };
}

/** Selects each row's own cursor, for a list query's `extras`. */
export const cursorOf = (table: MessageTable) =>
  sql<string>`to_char(${table.createdAt}, 'YYYY-MM-DD"T"HH24:MI:SS.US"Z|"') || ${table.id}`.as('cursor');

const timeOf = (table: MessageTable, cursor: MessageCursor): SQL => {
  const written = sql`${cursor.createdAt}::timestamp`;
  if (!cursor.cut) return written;
  // What was cut off is still on the message the cursor names, unless that was purged.
  return sql`coalesce((select named."createdAt" from ${table} named where named.id = ${cursor.id} and date_trunc('milliseconds', named."createdAt") = ${written}), ${written})`;
};

/** The rows after the cursor in a list that runs from the newest message back. */
export const beforeCursor = (table: MessageTable, cursor: MessageCursor) => {
  const time = timeOf(table, cursor);
  return or(lt(table.createdAt, time), and(eq(table.createdAt, time), lt(table.id, cursor.id)));
};

/** The rows after the cursor in a list that runs from the oldest message on. */
export const afterCursor = (table: MessageTable, cursor: MessageCursor) => {
  const time = timeOf(table, cursor);
  return or(gt(table.createdAt, time), and(eq(table.createdAt, time), gt(table.id, cursor.id)));
};

/** One page of a list that was asked for one row more than `limit`, and the cursor of the next. */
export function pageOf<T extends { cursor: string }>(rows: readonly T[], limit: number) {
  const hasMore = rows.length > limit;
  const messages = rows.slice(0, limit).map(({ cursor: _cursor, ...message }) => message);
  return { messages, hasMore, nextCursor: hasMore ? rows[limit - 1].cursor : null };
}
