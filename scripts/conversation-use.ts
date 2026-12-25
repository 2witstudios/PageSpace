import 'dotenv/config';
import { describeError, isDatabaseProblem } from './lib/backfill-cli';
import { withReadOnly } from './lib/read-only';
import { conversationUseQuery, readConversationUseFromClickHouse, type ConversationUseRow } from '@pagespace/lib/logging/conversation-use';
import { getClickHouseClient } from '@pagespace/lib/observability/clickhouse-client';

/**
 * Daily counts of the assistant conversation routes and of new assistant conversations: UTC day, route or place, how
 * the caller signed in, kind of client, result. apps/web writes them (`lib/monitoring/conversation-use.ts`); nothing in
 * them names a person or a conversation. Reads only, from ClickHouse when CLICKHOUSE_ENABLED is on.
 *
 * `system_logs` keeps 30 days (RETENTION_SYSTEM_LOGS_DAYS), so a longer window shows no more than that.
 *
 * Usage: bun scripts/conversation-use.ts [--days 7]
 */

const DEFAULT_DAYS = 7;

/** `--days N` (also `--days=N`); anything else throws. */
export function parseDays(argv: readonly string[]): number {
  if (argv.length === 0) return DEFAULT_DAYS;
  const [flag, inline] = argv[0].split('=', 2);
  const raw = inline ?? argv[1];
  if (flag !== '--days' || argv.length > (inline === undefined ? 2 : 1)) throw new Error('Usage: conversation-use.ts [--days N]');
  if (raw === undefined || !/^[1-9]\d{0,3}$/.test(raw)) throw new Error('--days needs a positive integer');
  return Number(raw);
}

/** The first moment of the UTC day `days - 1` days ago, so every day shown but today is a whole one. */
export function startOfWindow(days: number, now: Date): Date {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() - (days - 1)));
}

export async function readConversationUse(since: Date): Promise<ConversationUseRow[]> {
  const clickHouse = getClickHouseClient();
  if (clickHouse) return readConversationUseFromClickHouse(clickHouse, since);
  return withReadOnly(async (tx) => (await tx.execute<ConversationUseRow & Record<string, unknown>>(conversationUseQuery(since))).rows);
}

export function formatConversationUse(rows: readonly ConversationUseRow[], since: Date): string {
  const from = since.toISOString().slice(0, 10);
  if (rows.length === 0) return `No calls counted since ${from} (UTC).`;
  const header = ['day', 'calls', 'kind', 'where', 'sign-in', 'client', 'result'];
  const table = [
    header,
    ...rows.map((row) => [row.day, String(row.calls), row.kind, `${row.method} ${row.at}`.trim(), row.signIn, row.client, row.result]),
  ];
  const widths = header.map((_, column) => Math.max(...table.map((cells) => cells[column].length)));
  return table.map((cells) => cells.map((cell, column) => cell.padEnd(widths[column])).join('  ').trimEnd()).join('\n');
}

if ((import.meta as ImportMeta & { main?: boolean }).main) {
  Promise.resolve()
    .then(async () => {
      const since = startOfWindow(parseDays(process.argv.slice(2)), new Date());
      console.log(formatConversationUse(await readConversationUse(since), since));
      process.exit(0);
    })
    .catch((error) => {
      const what = describeError(error);
      const isUsage = error instanceof Error && error.message.includes('--days');
      console.error(isUsage ? error.message : isDatabaseProblem(error) ? `The database could not be used (${what})` : `Failed: ${what}`);
      process.exit(1);
    });
}
