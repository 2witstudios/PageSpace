import 'dotenv/config';
import { describeError, isDatabaseProblem, parseArgs as parseSharedArgs } from './lib/backfill-cli';
import { withReadOnly, type ReadOnlyTx } from './lib/read-only';
import { inArray, sql, type SQL } from '@pagespace/db/operators';
import { isOrWasImagoPage } from '@pagespace/lib/agents/imago-page-origin';
import { BUILTIN_AGENT_KEYS } from '@pagespace/lib/agents/builtin-agents';

/**
 * Counts of assistant conversations, and of the Home drives and Imago pages they belong with.
 *
 * It only reads: everything runs in one READ ONLY transaction, so Postgres refuses a write and all counts are of the
 * same moment. It prints counts and nothing else: no titles, no content, no names. `--ids <count>` prints the ids behind one count
 * instead, for looking into it; `--limit` caps them (100 unless given).
 *
 * Usage:
 *   bun scripts/conversation-report.ts
 *   bun scripts/conversation-report.ts --ids imagoOutsideHome [--limit N]
 */

const DEFAULT_ID_LIMIT = 100;

/** Trashed pages are purged after 30 days; this many days in, a week is left. */
const NEARLY_PURGED_DAYS = 23;

interface Counted {
  readonly label: string;
  /** What an id is one of. */
  readonly of: 'conversation' | 'user' | 'page';
  /** Selects one text column, `id`, one distinct row for each thing counted. */
  readonly ids: SQL;
}

const globalChats = (condition: SQL = sql`true`): SQL =>
  sql`SELECT c."id" AS id FROM "conversations" c WHERE c."type" = 'global' AND (${condition})`;

const imagoKeys = inArray(sql`uba."key"`, [...BUILTIN_AGENT_KEYS]);

/** A chat on a page that is, or was, a built-in Imago page. */
const imagoPageChats = (condition: SQL): SQL => sql`
  SELECT c."id" AS id FROM "conversations" c
  INNER JOIN "pages" p ON p."id" = c."contextId"
  WHERE c."type" = 'page' AND (${condition}) AND ${isOrWasImagoPage(sql`p."id"`)}`;

const isCurrentImagoPage = sql`EXISTS (SELECT 1 FROM "user_builtin_agents" uba WHERE uba."pageId" = p."id" AND ${imagoKeys})`;

const COUNTS = {
  globalAll: { label: 'Global chats', of: 'conversation', ids: globalChats() },
  globalActive: { label: '  active', of: 'conversation', ids: globalChats(sql`c."isActive"`) },
  globalDeleted: { label: '  deleted by the person, not purged yet', of: 'conversation', ids: globalChats(sql`NOT c."isActive"`) },
  globalEmpty: {
    label: '  without any message',
    of: 'conversation',
    ids: globalChats(sql`NOT EXISTS (SELECT 1 FROM "messages" m WHERE m."conversationId" = c."id")`),
  },
  globalShared: { label: '  marked shared', of: 'conversation', ids: globalChats(sql`c."isShared"`) },
  globalWithWallet: { label: '  with a chosen wallet', of: 'conversation', ids: globalChats(sql`c."chosenWalletId" IS NOT NULL`) },
  globalWithSummary: {
    label: '  with a stored summary',
    of: 'conversation',
    ids: globalChats(sql`EXISTS (SELECT 1 FROM "conversation_compactions" s WHERE s."conversation_id" = c."id" AND s."summary" <> '')`),
  },
  globalWithWakeup: {
    label: '  with a pending or firing wakeup',
    of: 'conversation',
    ids: globalChats(sql`EXISTS (SELECT 1 FROM "agent_wakeups" w WHERE w."conversationId" = c."id" AND w."status" IN ('pending', 'firing'))`),
  },
  globalInOtherDrive: {
    label: '  open in a workspace of a drive other than their Home',
    of: 'conversation',
    ids: globalChats(sql`EXISTS (
      SELECT 1 FROM "agent_workspace_nodes" n
      INNER JOIN "agent_workspaces" w ON w."id" = n."rootId"
      INNER JOIN "drives" d ON d."id" = w."driveId"
      WHERE n."targetKind" = 'chat' AND n."targetId" = c."id" AND NOT (d."kind" = 'HOME' AND d."ownerId" = c."userId")
    )`),
  },
  peopleWithGlobal: {
    label: 'People with a global chat',
    of: 'user',
    ids: sql`SELECT DISTINCT c."userId" AS id FROM "conversations" c WHERE c."type" = 'global'`,
  },
  peopleWithoutHome: {
    label: 'People without a Home drive',
    of: 'user',
    ids: sql`SELECT u."id" AS id FROM "users" u
      WHERE NOT EXISTS (SELECT 1 FROM "drives" d WHERE d."ownerId" = u."id" AND d."kind" = 'HOME')`,
  },
  peopleWithoutImago: {
    label: 'People without a live Imago page',
    of: 'user',
    ids: sql`SELECT u."id" AS id FROM "users" u WHERE NOT EXISTS (
      SELECT 1 FROM "user_builtin_agents" uba INNER JOIN "pages" p ON p."id" = uba."pageId" AND NOT p."isTrashed"
      WHERE uba."userId" = u."id" AND ${imagoKeys})`,
  },
  globalWithoutImago: {
    label: '  of whom with a global chat',
    of: 'user',
    ids: sql`SELECT u."id" AS id FROM "users" u
      WHERE EXISTS (SELECT 1 FROM "conversations" c WHERE c."userId" = u."id" AND c."type" = 'global')
        AND NOT EXISTS (
          SELECT 1 FROM "user_builtin_agents" uba INNER JOIN "pages" p ON p."id" = uba."pageId" AND NOT p."isTrashed"
          WHERE uba."userId" = u."id" AND ${imagoKeys})`,
  },
  imagoOutsideHome: {
    label: 'People whose live Imago page is not in their own Home drive',
    of: 'user',
    ids: sql`SELECT DISTINCT uba."userId" AS id FROM "user_builtin_agents" uba
      INNER JOIN "pages" p ON p."id" = uba."pageId" AND NOT p."isTrashed"
      INNER JOIN "drives" d ON d."id" = p."driveId"
      WHERE ${imagoKeys} AND NOT (d."kind" = 'HOME' AND d."ownerId" = uba."userId")`,
  },
  chatsOnImago: {
    label: 'Chats on a live, current Imago page',
    of: 'conversation',
    ids: imagoPageChats(sql`NOT p."isTrashed" AND ${isCurrentImagoPage}`),
  },
  chatsOnTrashedImago: {
    label: 'Chats on an Imago page in the trash',
    of: 'conversation',
    ids: imagoPageChats(sql`p."isTrashed"`),
  },
  chatsOnNearlyPurgedImago: {
    label: `  in the trash for ${NEARLY_PURGED_DAYS} days or more`,
    of: 'conversation',
    ids: imagoPageChats(sql`p."isTrashed" AND p."trashedAt" <= now() AT TIME ZONE 'UTC' - make_interval(days => ${NEARLY_PURGED_DAYS})`),
  },
  chatsOnReplacedImago: {
    label: 'Chats on an Imago page that was replaced, in the trash or not',
    of: 'conversation',
    ids: imagoPageChats(sql`NOT ${isCurrentImagoPage}`),
  },
  replacedImagoPages: {
    label: '  on this many pages',
    of: 'page',
    ids: sql`SELECT p."id" AS id FROM "pages" p
      WHERE EXISTS (SELECT 1 FROM "conversations" c WHERE c."type" = 'page' AND c."contextId" = p."id")
        AND NOT ${isCurrentImagoPage} AND ${isOrWasImagoPage(sql`p."id"`)}`,
  },
  clientThreadsWithImago: {
    label: 'API threads (type client) with no agent page, used with an Imago page',
    of: 'conversation',
    // Usage logs are kept for a limited time (RETENTION_AI_USAGE_LOGS_DAYS), so older use does not show.
    ids: sql`SELECT c."id" AS id FROM "conversations" c
      WHERE c."type" = 'client' AND c."agentPageId" IS NULL AND EXISTS (
        SELECT 1 FROM "ai_usage_logs" l WHERE l."conversation_id" = c."id" AND l."page_id" IS NOT NULL
          AND ${isOrWasImagoPage(sql`l."page_id"`)})`,
  },
} as const satisfies Record<string, Counted>;

export type CountName = keyof typeof COUNTS;
export const COUNT_NAMES = Object.keys(COUNTS) as CountName[];

const isCountName = (name: string): name is CountName => Object.hasOwn(COUNTS, name);

export type ConversationReport = Record<CountName, number>;

async function countOf(tx: ReadOnlyTx, name: CountName): Promise<number> {
  const { rows } = await tx.execute<{ n: number }>(sql`SELECT count(*)::int AS n FROM (${COUNTS[name].ids}) counted`);
  return rows[0].n;
}

/** Every count, of one moment. */
export const readReport = (): Promise<ConversationReport> =>
  withReadOnly(async (tx) => {
    const report: Partial<ConversationReport> = {};
    for (const name of COUNT_NAMES) report[name] = await countOf(tx, name);
    return report as ConversationReport;
  });

export const readIds = (name: CountName, limit: number): Promise<string[]> =>
  withReadOnly(async (tx) => {
    const { rows } = await tx.execute<{ id: string }>(sql`SELECT id FROM (${COUNTS[name].ids}) counted ORDER BY id LIMIT ${limit}`);
    return rows.map((row) => row.id);
  });

export function formatReport(report: ConversationReport): string {
  const width = Math.max(...COUNT_NAMES.map((name) => COUNTS[name].label.length));
  return COUNT_NAMES.map((name) => `${COUNTS[name].label.padEnd(width)}  ${String(report[name]).padStart(8)}  [${name}]`).join('\n');
}

export class UsageError extends Error {}

export type ReportArgs = { readonly ids: null } | { readonly ids: CountName; readonly limit: number };

/** `--ids <count>`, with `--limit N` from the shared backfill flags; anything else throws. */
export function parseReportArgs(argv: readonly string[]): ReportArgs {
  const rest: string[] = [];
  let ids: CountName | null = null;
  for (let i = 0; i < argv.length; i++) {
    const [flag, inline] = argv[i].split('=', 2);
    if (flag !== '--ids') {
      rest.push(argv[i]);
      continue;
    }
    const name = inline ?? argv[++i] ?? '';
    if (!isCountName(name)) throw new UsageError(`--ids needs one of: ${COUNT_NAMES.join(', ')}`);
    ids = name;
  }
  if (rest.some((arg) => /^--(dry-run|batch-size)/.test(arg))) throw new UsageError('This only reads: it takes --ids and --limit');
  let limit: number | undefined;
  try {
    ({ limit } = parseSharedArgs(rest, DEFAULT_ID_LIMIT));
  } catch (error) {
    throw new UsageError(error instanceof Error ? error.message : 'Unknown argument');
  }
  if (ids === null) {
    if (limit !== undefined) throw new UsageError('--limit goes with --ids');
    return { ids };
  }
  return { ids, limit: limit ?? DEFAULT_ID_LIMIT };
}

async function main(argv: readonly string[]): Promise<void> {
  const args = parseReportArgs(argv);
  if (args.ids === null) {
    console.log(formatReport(await readReport()));
    return;
  }
  const ids = await readIds(args.ids, args.limit);
  console.log(`${args.ids}: ${COUNTS[args.ids].of} ids, at most ${args.limit}`);
  for (const id of ids) console.log(id);
}

if ((import.meta as ImportMeta & { main?: boolean }).main) {
  main(process.argv.slice(2))
    .then(() => process.exit(0))
    .catch((error) => {
      const what = describeError(error);
      if (error instanceof UsageError) console.error(error.message);
      else console.error(isDatabaseProblem(error) ? `The database could not be used (${what})` : `Report failed: ${what}`);
      process.exit(1);
    });
}
