/**
 * THE CONVERSATION REPORT AND THE DAILY COUNTS, against a real Postgres — no vi.mock. Requires DATABASE_URL, like every
 * other DB-backed test in this directory.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { sql } from 'drizzle-orm';
import { writeLogsToDatabase } from '@pagespace/lib/logging/logger-database';
import { CONVERSATION_USE_CATEGORY } from '@pagespace/lib/logging/conversation-use';
import { createTestDb, runMigrations, truncateAll, closePool, type TestDb } from './setup';
import { COUNT_NAMES, formatReport, parseReportArgs, readIds, readReport, type ConversationReport } from '../conversation-report';
import { formatConversationUse, parseDays, readConversationUse, startOfWindow } from '../conversation-use';
import { withReadOnly } from '../lib/read-only';

let db: TestDb;

beforeAll(async () => {
  db = createTestDb();
  await runMigrations(db);
});
afterAll(closePool);
beforeEach(async () => {
  await truncateAll(db);
  // Neither hangs off a table truncateAll clears; the activity log refuses DELETE.
  await db.execute(sql`TRUNCATE TABLE activity_logs, ai_usage_logs, system_logs CASCADE`);
});

const user = (id: string) => db.execute(sql`INSERT INTO users (id, email, name) VALUES (${id}, ${`${id}@report.example`}, ${`Name ${id}`})`);

const drive = (id: string, ownerId: string, kind: 'HOME' | 'STANDARD') =>
  db.execute(sql`INSERT INTO drives (id, name, slug, "ownerId", kind, "updatedAt") VALUES (${id}, 'Secret drive', ${id}, ${ownerId}, ${kind}, now())`);

/** An AI_CHAT page provisioning made as Imago: its `create` entry in the activity log is written as `system`. */
async function imagoPage(id: string, ownerId: string, driveId: string, { trashedDays, current = true }: { trashedDays?: number; current?: boolean } = {}) {
  await db.execute(sql`INSERT INTO pages (id, title, type, position, "driveId", "isTrashed", "trashedAt", "updatedAt")
    VALUES (${id}, 'Imago', 'AI_CHAT', 1, ${driveId}, ${trashedDays !== undefined},
      ${trashedDays === undefined ? null : sql`now() AT TIME ZONE 'UTC' - make_interval(days => ${trashedDays})`}, now())`);
  await db.execute(sql`INSERT INTO activity_logs (id, "userId", "actorEmail", operation, "resourceType", "resourceId", "resourceTitle", "driveId", "pageId", "changeGroupId", "changeGroupType")
    VALUES (${`log_${id}`}, ${ownerId}, 'x@report.example', 'create', 'page', ${id}, 'Imago', ${driveId}, ${id}, ${`group_${id}`}, 'system')`);
  if (current) await db.execute(sql`INSERT INTO user_builtin_agents (id, "userId", key, "pageId") VALUES (${`ptr_${id}`}, ${ownerId}, 'imago', ${id})`);
}

async function chat(id: string, userId: string, more: { type?: string; contextId?: string; isActive?: boolean; isShared?: boolean; wallet?: string; message?: boolean } = {}) {
  await db.execute(sql`INSERT INTO conversations (id, "userId", title, type, "contextId", "isActive", "isShared", "chosenWalletId", "updatedAt")
    VALUES (${id}, ${userId}, 'Secret title', ${more.type ?? 'global'}, ${more.contextId ?? null}, ${more.isActive ?? true}, ${more.isShared ?? false}, ${more.wallet ?? null}, now())`);
  if (more.message !== false) {
    await db.execute(sql`INSERT INTO messages (id, "conversationId", "userId", role, content) VALUES (${`msg_${id}`}, ${id}, ${userId}, 'user', 'Secret words')`);
  }
}

const openIn = async (chatId: string, workspaceId: string, driveId: string) => {
  await db.execute(sql`INSERT INTO agent_workspaces (id, "driveId", "ownerId", name, "updatedAt") VALUES (${workspaceId}, ${driveId}, 'ok', 'Secret workspace', now())`);
  await db.execute(sql`INSERT INTO agent_workspace_nodes (id, "rootId", "parentId", position, "nodeType", "updatedAt") VALUES ('root', ${workspaceId}, NULL, 0, 'root', now())`);
  await db.execute(sql`INSERT INTO agent_workspace_nodes (id, "rootId", "parentId", position, "nodeType", "targetKind", "targetId", "updatedAt")
    VALUES ('pane', ${workspaceId}, 'root', 0, 'pane', 'chat', ${chatId}, now())`);
};

const usage = (conversationId: string, userId: string, pageId: string | null) =>
  db.execute(sql`INSERT INTO ai_usage_logs (id, user_id, provider, model, conversation_id, page_id)
    VALUES (${`use_${conversationId}`}, ${userId}, 'p', 'm', ${conversationId}, ${pageId})`);

/** One person of each kind the report tells apart. */
async function seed() {
  await user('ok');
  await drive('ok_home', 'ok', 'HOME');
  await drive('ok_work', 'ok', 'STANDARD');
  await imagoPage('ok_imago', 'ok', 'ok_home');
  await imagoPage('ok_replaced', 'ok', 'ok_home', { trashedDays: 25, current: false });
  await chat('g_plain', 'ok');
  await chat('g_empty', 'ok', { message: false });
  await chat('g_deleted', 'ok', { isActive: false });
  await chat('g_shared', 'ok', { isShared: true, wallet: 'w1' });
  await chat('p_current', 'ok', { type: 'page', contextId: 'ok_imago' });
  await chat('p_replaced', 'ok', { type: 'page', contextId: 'ok_replaced' });
  await openIn('g_plain', 'ws_home', 'ok_home');
  await openIn('g_shared', 'ws_work', 'ok_work');
  await db.execute(sql`INSERT INTO conversation_compactions (conversation_id, source, summary) VALUES ('g_plain', 'global', 'Secret summary'), ('g_empty', 'global', '')`);
  await db.execute(sql`INSERT INTO agent_wakeups (id, "userId", "conversationId", kind, prompt, status)
    VALUES ('wk1', 'ok', 'g_plain', 'at', 'Secret prompt', 'pending'), ('wk2', 'ok', 'g_shared', 'at', 'Secret prompt', 'fired')`);

  await user('homeless');
  await chat('g_homeless', 'homeless');

  await user('outside');
  await drive('outside_home', 'outside', 'HOME');
  await drive('outside_work', 'outside', 'STANDARD');
  await imagoPage('outside_imago', 'outside', 'outside_work');

  await user('trashed');
  await drive('trashed_home', 'trashed', 'HOME');
  await imagoPage('trashed_imago', 'trashed', 'trashed_home', { trashedDays: 2 });
  await chat('p_trashed', 'trashed', { type: 'page', contextId: 'trashed_imago' });

  // An ordinary agent page titled Imago is not an Imago page.
  await db.execute(sql`INSERT INTO pages (id, title, type, position, "driveId", "isTrashed", "updatedAt") VALUES ('plain_agent', 'Imago', 'AI_CHAT', 2, 'ok_work', true, now())`);
  await chat('p_plain', 'ok', { type: 'page', contextId: 'plain_agent' });

  await chat('t_imago', 'ok', { type: 'client', contextId: 'ok_home' });
  await usage('t_imago', 'ok', 'ok_imago');
  await chat('t_other', 'ok', { type: 'client', contextId: 'ok_work' });
  await usage('t_other', 'ok', 'plain_agent');
  await chat('t_unused', 'ok', { type: 'client', contextId: 'ok_work' });
}

const EXPECTED: ConversationReport = {
  globalAll: 5,
  globalActive: 4,
  globalDeleted: 1,
  globalEmpty: 1,
  globalShared: 1,
  globalWithWallet: 1,
  globalWithSummary: 1,
  globalWithWakeup: 1,
  globalInOtherDrive: 1,
  peopleWithGlobal: 2,
  peopleWithoutHome: 1,
  peopleWithoutImago: 2,
  globalWithoutImago: 1,
  imagoOutsideHome: 1,
  chatsOnImago: 1,
  chatsOnTrashedImago: 2,
  chatsOnNearlyPurgedImago: 1,
  chatsOnReplacedImago: 1,
  replacedImagoPages: 1,
  clientThreadsWithImago: 1,
};

describe('conversation-report', () => {
  it('given an empty database, should count nothing', async () => {
    const report = await readReport();
    expect(Object.values(report).every((n) => n === 0)).toBe(true);
  });

  it('given one person of each kind, should count each once', async () => {
    await seed();
    expect(await readReport()).toEqual(EXPECTED);
  });

  it('should print counts only: no titles, content, names, emails or ids', async () => {
    await seed();
    const printed = formatReport(await readReport());
    expect(printed).not.toMatch(/Secret|Name |@report|g_plain|ok_imago/);
    expect(printed.split('\n')).toHaveLength(COUNT_NAMES.length);
  });

  it('given --ids, should give the ids behind one count, up to the limit', async () => {
    await seed();
    expect(await readIds('imagoOutsideHome', 10)).toEqual(['outside']);
    expect(await readIds('chatsOnTrashedImago', 10)).toEqual(['p_replaced', 'p_trashed']);
    expect(await readIds('clientThreadsWithImago', 10)).toEqual(['t_imago']);
    expect(await readIds('globalAll', 2)).toEqual(['g_deleted', 'g_empty']);
  });

  it('should have as many ids behind every count as the count says', async () => {
    await seed();
    for (const name of COUNT_NAMES) expect([name, new Set(await readIds(name, 100)).size]).toEqual([name, EXPECTED[name]]);
  });

  it('should run where Postgres refuses a write', async () => {
    await seed();
    await expect(withReadOnly((tx) => tx.execute(sql`UPDATE conversations SET title = 'x'`))).rejects.toMatchObject({
      cause: { code: '25006' },
    });
  });

  it('should take only the flags it has', () => {
    expect(parseReportArgs([])).toEqual({ ids: null });
    expect(parseReportArgs(['--ids', 'globalAll'])).toEqual({ ids: 'globalAll', limit: 100 });
    expect(parseReportArgs(['--ids=globalAll', '--limit', '5'])).toEqual({ ids: 'globalAll', limit: 5 });
    for (const argv of [['--ids'], ['--ids', 'toString'], ['--limit', '5'], ['--dry-run'], ['--titles']]) {
      expect(() => parseReportArgs(argv)).toThrow();
    }
  });
});

describe('conversation-use', () => {
  const counted = (day: string, metadata: Record<string, string>, endpoint = '/api/ai/global') => ({
    timestamp: `${day}T12:00:00.000Z`,
    level: 'info',
    message: 'conversation route',
    context: { category: CONVERSATION_USE_CATEGORY, method: 'GET', endpoint },
    metadata,
    hostname: 'web',
    pid: 1,
  });

  it('should add up the calls of each day, and only since the start of the window', async () => {
    const call = { kind: 'route', signIn: 'session-cookie', client: 'browser', result: '200' };
    await writeLogsToDatabase([
      counted('2026-12-17', call),
      counted('2026-12-24', call),
      counted('2026-12-24', call),
      counted('2026-12-24', { ...call, result: '404' }),
      counted('2026-12-25', call),
      { ...counted('2026-12-25', call), context: { category: 'api' } },
    ]);
    const since = startOfWindow(7, new Date('2026-12-25T09:00:00Z'));
    const rows = await readConversationUse(since);
    expect(rows.map((row) => [row.day, row.result, row.calls])).toEqual([
      ['2026-12-24', '200', 2],
      ['2026-12-24', '404', 1],
      ['2026-12-25', '200', 1],
    ]);
    expect(rows[0]).toMatchObject({ kind: 'route', method: 'GET', at: '/api/ai/global', signIn: 'session-cookie', client: 'browser' });
    expect(formatConversationUse(rows, since)).toContain('2026-12-24  2      route  GET /api/ai/global  session-cookie  browser  200');
  });

  it('given nothing counted, should say so', () => {
    expect(formatConversationUse([], new Date('2026-12-19T00:00:00Z'))).toBe('No calls counted since 2026-12-19 (UTC).');
  });

  it('should take --days and nothing else', () => {
    expect([parseDays([]), parseDays(['--days', '30']), parseDays(['--days=1'])]).toEqual([7, 30, 1]);
    for (const argv of [['--days'], ['--days', '0'], ['--days', '7', 'x'], ['--limit', '7']]) expect(() => parseDays(argv)).toThrow();
  });
});
