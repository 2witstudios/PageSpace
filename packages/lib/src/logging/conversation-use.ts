/** Reading the counts apps/web writes in `lib/monitoring/conversation-use.ts`: days, kinds and totals, never a person. */

import type { ClickHouseClient } from '@clickhouse/client';
import { sql, type SQL } from '@pagespace/db/operators';
import { systemLogs } from '@pagespace/db/schema/monitoring';
import { toClickHouseDateTime64 } from '../observability/analytics-rows';

/** The `system_logs.category` of every such row, and of nothing else. */
export const CONVERSATION_USE_CATEGORY = 'conversation_use';

export interface ConversationUseRow {
  /** UTC day, `2026-12-25`. */
  day: string;
  /** `route` for a call, `created` for a new conversation. */
  kind: string;
  method: string;
  at: string;
  signIn: string;
  client: string;
  result: string;
  calls: number;
}

/** The columns are `ConversationUseRow`'s; `calls` is an int, so drivers read it as a number. */
export const conversationUseQuery = (since: Date): SQL => sql`
  SELECT to_char(${systemLogs.timestamp}, 'YYYY-MM-DD') AS "day",
    ${systemLogs.metadata}->>'kind' AS "kind",
    coalesce(${systemLogs.method}::text, '') AS "method",
    coalesce(${systemLogs.endpoint}, '') AS "at",
    ${systemLogs.metadata}->>'signIn' AS "signIn",
    ${systemLogs.metadata}->>'client' AS "client",
    ${systemLogs.metadata}->>'result' AS "result",
    count(*)::int AS "calls"
  FROM ${systemLogs}
  WHERE ${systemLogs.category} = ${CONVERSATION_USE_CATEGORY} AND ${systemLogs.timestamp} >= ${since.toISOString()}::timestamp
  GROUP BY 1, 2, 3, 4, 5, 6, 7
  ORDER BY 1, 2, 4, 3, 5, 6, 7`;

export async function readConversationUseFromClickHouse(client: ClickHouseClient, since: Date): Promise<ConversationUseRow[]> {
  const result = await client.query({
    query: `
      SELECT toString(toDate(timestamp)) AS day,
        JSONExtractString(metadata, 'kind') AS kind,
        ifNull(method, '') AS method_name,
        ifNull(endpoint, '') AS at,
        JSONExtractString(metadata, 'signIn') AS signIn,
        JSONExtractString(metadata, 'client') AS client,
        JSONExtractString(metadata, 'result') AS result,
        count() AS calls
      FROM system_logs
      WHERE category = {category:String} AND timestamp >= {since:DateTime64(3)}
      GROUP BY day, kind, method_name, at, signIn, client, result
      ORDER BY day, kind, at, method_name, signIn, client, result`,
    query_params: { category: CONVERSATION_USE_CATEGORY, since: toClickHouseDateTime64(since) },
    format: 'JSONEachRow',
  });
  const rows = await result.json<Omit<ConversationUseRow, 'calls' | 'method'> & { method_name: string; calls: unknown }>();
  return rows.map(({ method_name: method, calls, ...row }) => ({ ...row, method, calls: Number(calls) }));
}
