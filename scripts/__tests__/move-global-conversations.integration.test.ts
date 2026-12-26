/**
 * Moving chats onto the Imago page, against a real Postgres: nothing of a chat is lost or changed unsaid, a chat in use
 * waits, running it again or stopping halfway is safe, and a run can be put back.
 *
 * Requires DATABASE_URL, like every DB-backed test here.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createId } from '@paralleldrive/cuid2';
import { db, pool } from '@pagespace/db/db';
import { eq, sql } from '@pagespace/db/operators';
import { agentMessageDeliveries } from '@pagespace/db/schema/agent-messages';
import { agentWakeups } from '@pagespace/db/schema/agent-wakeups';
import { conversationCompactions } from '@pagespace/db/schema/ai-compaction';
import { aiStreamSessions } from '@pagespace/db/schema/ai-streams';
import { conversationMoves } from '@pagespace/db/schema/conversation-moves';
import { conversations, messages } from '@pagespace/db/schema/conversations';
import { pages } from '@pagespace/db/schema/core';
import { wallets } from '@pagespace/db/schema/wallets';
import { factories } from '@pagespace/db/test/factories';
import { provisionImagoAgents } from '@pagespace/lib/agents/provision-imago-agents';
import { closePool, createTestDb, runMigrations, truncateAll, type TestDb } from './setup';
import { exitCodeOf, main, parseArgs, publicResult, runMove, runRevert, runVerify, USAGE, UsageError } from '../move-global-conversations';

const SECRET = 'words of a private chat';
const HOUR = 3_600_000;
const ago = (ms: number) => new Date(Date.now() - ms);

let testDb: TestDb;
const printed: string[] = [];

beforeAll(async () => {
  process.env.ENCRYPTION_KEY ||= 'test-encryption-key-32-chars-minimum-required-length';
  testDb = createTestDb();
  await runMigrations(testDb);
});

beforeEach(async () => {
  await truncateAll(testDb);
  printed.length = 0;
  for (const method of ['log', 'error', 'warn'] as const) {
    vi.spyOn(console, method).mockImplementation((...args: unknown[]) => { printed.push(args.map(String).join(' ')); });
  }
});

afterAll(async () => {
  vi.restoreAllMocks();
  await closePool();
  await pool.end();
});

interface Person { id: string; homeId: string; pageId: string; walletId: string }

async function person(): Promise<Person> {
  const user = await factories.createUser();
  const home = await factories.createDrive(user.id, { kind: 'HOME', name: 'Home', slug: 'home' });
  const { agents } = await provisionImagoAgents(user.id);
  const [wallet] = await db.insert(wallets).values({ userId: user.id }).returning();
  return { id: user.id, homeId: home.id, pageId: agents.imago, walletId: wallet.id };
}

/** An assistant chat of two messages that has been quiet for hours. */
async function chatOf(userId: string, over: Partial<typeof conversations.$inferInsert> = {}): Promise<string> {
  const at = ago(5 * HOUR);
  const [chat] = await db.insert(conversations).values({
    userId, type: 'global', title: SECRET, rev: 3, lastMessageAt: at, createdAt: ago(9 * HOUR), updatedAt: at, ...over,
  }).returning();
  await db.insert(messages).values([
    { conversationId: chat.id, userId, role: 'user', content: SECRET, createdAt: at },
    { conversationId: chat.id, role: 'assistant', content: 'Reply', toolCalls: [{ id: 't' }], createdAt: at },
  ]);
  return chat.id;
}

const chatRow = async (id: string) => (await db.select().from(conversations).where(eq(conversations.id, id)))[0];
const moveRow = async (id: string) => (await db.select().from(conversationMoves).where(eq(conversationMoves.conversationId, id)))[0];
const messagesOf = (id: string) => db.select().from(messages).where(eq(messages.conversationId, id)).orderBy(messages.id);
const summariesOf = (id: string) => db.select().from(conversationCompactions).where(eq(conversationCompactions.conversationId, id));
const summary = (conversationId: string, source: 'page' | 'global', text: string, summaryVersion = 1, pageId: string | null = null) =>
  db.insert(conversationCompactions).values({ conversationId, source, summary: text, summaryVersion, pageId });

async function wakeup(userId: string, conversationId: string, over: Partial<typeof agentWakeups.$inferInsert> = {}) {
  const [row] = await db.insert(agentWakeups).values({ userId, conversationId, kind: 'at', prompt: SECRET, fireAt: new Date(Date.now() + HOUR), ...over }).returning();
  return row;
}
const wakeupRow = async (id: string) => (await db.select().from(agentWakeups).where(eq(agentWakeups.id, id)))[0];

async function delivery(userId: string, conversationId: string, over: Partial<typeof agentMessageDeliveries.$inferInsert> = {}) {
  const [row] = await db.insert(agentMessageDeliveries).values({
    userId, conversationId, messageId: createId(), agentName: 'Imago', title: SECRET, message: SECRET, outcome: 'held', reason: 'quiet_hours', localDate: '2026-12-25', ...over,
  }).returning();
  return row;
}
const deliveryRow = async (id: string) => (await db.select().from(agentMessageDeliveries).where(eq(agentMessageDeliveries.id, id)))[0];

/** Everything a run could write, to show that nothing was. */
async function everything(): Promise<string> {
  const tables = ['conversations', 'messages', 'conversation_compactions', 'agent_wakeups', 'agent_message_deliveries', 'conversation_moves', 'drives', 'pages', 'user_builtin_agents'];
  const dumps = await Promise.all(tables.map((table) => db.execute(sql.raw(`SELECT coalesce(string_agg(t::text, ';' ORDER BY t::text), '') AS dump FROM "${table}" t`))));
  return JSON.stringify(dumps.map(({ rows }) => rows));
}

const everyone = {};

describe('moving a chat', () => {
  it('should put it on the Imago page and leave its messages, dates, title and place in the list as they were', async () => {
    const { id: userId, pageId } = await person();
    const older = await chatOf(userId, { lastMessageAt: ago(8 * HOUR), updatedAt: ago(8 * HOUR) });
    const newer = await chatOf(userId);
    const before = { chat: await chatRow(older), messages: await messagesOf(older) };

    const result = await runMove(everyone);

    expect(result).toMatchObject({ done: 2, messages: 4, failed: 0, left: 0, stopped: null });
    expect(await chatRow(older)).toEqual({ ...before.chat, type: 'page', contextId: pageId, rev: 4 });
    expect(await messagesOf(older)).toEqual(before.messages);
    expect(await moveRow(older)).toMatchObject({
      userId, targetPageId: pageId, runId: result.runId, previousContextId: null, previousIsShared: false, previousChosenWalletId: null, previousSummary: 'none',
    });
    const list = await db.select({ id: conversations.id }).from(conversations).where(eq(conversations.contextId, pageId)).orderBy(sql`"lastMessageAt" DESC`);
    expect(list.map((row) => row.id)).toEqual([newer, older]);
    expect(Object.keys((await runVerify()).problems)).toEqual([]);
  });

  it('should keep a deleted chat deleted, with the date its purge counts from', async () => {
    const { id: userId, pageId } = await person();
    const id = await chatOf(userId, { isActive: false });
    const before = await chatRow(id);
    await runMove(everyone);
    expect(await chatRow(id)).toMatchObject({ type: 'page', contextId: pageId, isActive: false, updatedAt: before.updatedAt });
    await chatOf(userId);
    await runMove(everyone);
    expect(await runVerify()).toMatchObject({ moved: 2, deleted: 1, problems: {} });
    expect(printed.join('\n')).toContain('deleted by their owner: 1');
  });

  it('should leave chats of every other kind alone', async () => {
    const { id: userId, homeId } = await person();
    const agent = await factories.createPage(homeId, { type: 'AI_CHAT' });
    const ids = [
      await chatOf(userId, { type: 'page', contextId: agent.id }),
      await chatOf(userId, { type: 'client', contextId: homeId, agentPageId: agent.id }),
    ];
    const before = await Promise.all(ids.map(chatRow));
    expect(await runMove(everyone)).toMatchObject({ done: 0, left: 0 });
    expect(await Promise.all(ids.map(chatRow))).toEqual(before);
  });

  it('should keep the person\'s own wallet and no other', async () => {
    const { id: userId, walletId } = await person();
    const team = await factories.createDrive(userId);
    const [teamWallet] = await db.insert(wallets).values({ userId, subjectType: 'drive', subjectId: team.id, parentWalletId: walletId }).returning();
    const [own, other] = [await chatOf(userId, { chosenWalletId: walletId }), await chatOf(userId, { chosenWalletId: teamWallet.id })];
    await runMove(everyone);
    expect((await chatRow(own)).chosenWalletId).toBe(walletId);
    expect((await chatRow(other)).chosenWalletId).toBeNull();
    expect((await moveRow(other)).previousChosenWalletId).toBe(teamWallet.id);
  });

  it('should write its record from the clock after the lock, so that a message written while it waited is not new', async () => {
    const { id: userId } = await person();
    const id = await chatOf(userId);
    const holder = await pool.connect();
    try {
      await holder.query('BEGIN');
      await holder.query('SELECT 1 FROM users WHERE id = $1 FOR UPDATE', [userId]);
      const running = runMove(everyone);
      await new Promise((resolve) => setTimeout(resolve, 700));
      const written = new Date();
      await holder.query('COMMIT');
      expect((await running).done).toBe(1);
      expect((await moveRow(id)).movedAt.getTime()).toBeGreaterThanOrEqual(written.getTime());
    } finally {
      holder.release();
    }
  });

  it('should print ids and counts, never a title, a text or an address', async () => {
    const { id: userId } = await person();
    const { runId } = await (await chatOf(userId), runMove(everyone));
    await runVerify();
    await runRevert({ runId });
    expect(printed.join('\n')).toContain(userId);
    expect(printed.join('\n')).not.toMatch(new RegExp(`${SECRET}|@`));
  });
});

describe('what belongs to a chat', () => {
  it('should give pending wakeups, watches and held messages the agent page and nothing else', async () => {
    const { id: userId, pageId } = await person();
    const watched = await factories.createDrive(userId);
    const id = await chatOf(userId);
    const rows = [
      await wakeup(userId, id),
      await wakeup(userId, id, { kind: 'watch', driveId: watched.id, fireAt: null, watch: { pageIds: ['p'] } }),
    ];
    const fired = await wakeup(userId, id, { status: 'fired' });
    const [held, delivered] = [await delivery(userId, id), await delivery(userId, id, { outcome: 'delivered', reason: 'sent' })];

    await runMove(everyone);

    for (const row of rows) expect(await wakeupRow(row.id)).toEqual({ ...row, agentPageId: pageId });
    expect(await wakeupRow(fired.id)).toEqual(fired);
    expect(await deliveryRow(held.id)).toEqual({ ...held, agentPageId: pageId });
    expect(await deliveryRow(delivered.id)).toEqual(delivered);
    const move = await moveRow(id);
    expect([...move.wakeupIds].sort()).toEqual(rows.map((row) => row.id).sort());
    expect(move.deliveryIds).toEqual([held.id]);
  });

  it.each([
    ['none', [], []],
    ['global', ['global'], ['used']],
    ['both', ['global', 'page'], ['used']],
    // Nothing read this one while the chat had no page, and it may quote what was removed since.
    ['page', ['page'], []],
  ] as const)('should take over the summary the chat used (%s)', async (state, sources, expected) => {
    const { id: userId, pageId } = await person();
    const id = await chatOf(userId);
    for (const source of sources) await summary(id, source, source === 'global' ? 'used' : 'unused', source === 'global' ? 4 : 7, source === 'page' ? 'some-page' : null);
    await runMove(everyone);
    const stored = await summariesOf(id);
    expect(stored.map((row) => [row.source, row.pageId, row.summary])).toEqual(expected.map((text) => ['page', pageId, text]));
    // Above both, so one still being written for either is not stored.
    if (state === 'both') expect(stored[0].summaryVersion).toBe(8);
    expect((await moveRow(id)).previousSummary).toBe(state);
  });

  it('should put right on the next run what a server still wrote for the chat after its move', async () => {
    const { id: userId, pageId } = await person();
    const id = await chatOf(userId);
    await runMove(everyone);
    const [late, held] = [await wakeup(userId, id), await delivery(userId, id)];
    await summary(id, 'global', 'late');
    expect(Object.keys((await runVerify()).problems)).toHaveLength(3);

    expect(await runMove({ dryRun: true })).toMatchObject({ settled: 1 });
    expect((await wakeupRow(late.id)).agentPageId).toBeNull();
    expect(await runMove(everyone)).toMatchObject({ done: 0, settled: 1 });

    expect((await wakeupRow(late.id)).agentPageId).toBe(pageId);
    expect((await deliveryRow(held.id)).agentPageId).toBe(pageId);
    expect(await summariesOf(id)).toEqual([]);
    expect(await moveRow(id)).toMatchObject({ wakeupIds: [late.id], deliveryIds: [held.id] });
    expect((await runVerify()).problems).toEqual({});
  });
});

describe('a summary of the old kind on a chat that is not on the Imago page', () => {
  /** One chat on another agent's page, which has a summary of its own too, and one in a drive. */
  async function elsewhere() {
    const { id: userId, homeId } = await person();
    const agent = await factories.createPage(homeId, { type: 'AI_CHAT' });
    const onPage = await chatOf(userId, { type: 'page', contextId: agent.id });
    const inDrive = await chatOf(userId, { type: 'client', contextId: homeId, agentPageId: agent.id });
    await summary(onPage, 'global', SECRET);
    await summary(onPage, 'page', 'its own', 4, agent.id);
    await summary(inDrive, 'global', '');
    return { userId, onPage, inDrive };
  }
  const PROBLEM = 'other chats with a summary of the old kind';

  it('should be removed, and nothing else of the chat changed', async () => {
    const { userId, onPage, inDrive } = await elsewhere();
    const [late, held] = [await wakeup(userId, onPage), await delivery(userId, onPage)];
    const read = () => Promise.all([onPage, inDrive].map(async (id) => [await chatRow(id), await messagesOf(id)]));
    const [before, own] = [await read(), (await summariesOf(onPage)).filter(({ source }) => source === 'page')];

    expect(await runMove(everyone)).toMatchObject({ done: 0, settled: 2, oldSummaries: 0, failed: 0 });

    expect([await summariesOf(onPage), await summariesOf(inDrive)]).toEqual([own, []]);
    expect(await read()).toEqual(before);
    // Only a chat on the Imago page has its wakeups and held messages pointed there.
    expect([(await wakeupRow(late.id)).agentPageId, (await deliveryRow(held.id)).agentPageId]).toEqual([null, null]);
    expect((await runVerify()).problems).not.toHaveProperty(PROBLEM);
  });

  it('should be counted by the dry run, without an id, and named by --verify', async () => {
    const { onPage, inDrive } = await elsewhere();
    const before = await everything();
    expect(await runMove({ dryRun: true })).toMatchObject({ settled: 2, oldSummaries: 2 });
    expect(printed.join('\n')).toContain(`${PROBLEM} now: 2`);
    expect(printed.join('\n')).not.toMatch(new RegExp(`${onPage}|${inDrive}`));
    expect((await runVerify()).problems).toEqual({ [PROBLEM]: [onPage, inDrive].sort() });
    expect(await main(['--verify'])).toBe(1);
    expect(await everything()).toBe(before);
  });

  it('should be left for people who were not asked about', async () => {
    const [asked, other] = [await elsewhere(), await elsewhere()];
    expect(await runMove({ userIds: [asked.userId] })).toMatchObject({ settled: 2, oldSummaries: 0 });
    expect(await summariesOf(other.inDrive)).toHaveLength(1);
  });

  it('should wait while the chat is locked, and the run should say so', async () => {
    const { onPage } = await elsewhere();
    const holder = await pool.connect();
    try {
      await holder.query('BEGIN');
      await holder.query('SELECT 1 FROM conversations WHERE id = $1 FOR UPDATE', [onPage]);
      expect(await main(['--all'])).toBe(0);
      expect(printed.at(-1)).toMatch(/: some left, run again$/);
      expect(await summariesOf(onPage)).toHaveLength(2);
    } finally {
      await holder.query('ROLLBACK');
      holder.release();
    }
    expect(await runMove(everyone)).toMatchObject({ settled: 1, oldSummaries: 0 });
  });

  it('should stay with a chat that is on no page and could not be moved yet', async () => {
    const { id: userId } = await person();
    const busy = await chatOf(userId, { updatedAt: new Date() });
    await summary(busy, 'global', SECRET);
    expect(await runMove(everyone)).toMatchObject({ settled: 0, left: 1, oldSummaries: 0 });
    expect(await summariesOf(busy)).toMatchObject([{ source: 'global', summary: SECRET }]);
  });
});

describe('a chat in use', () => {
  const stream = (conversationId: string, userId: string, startedAt: Date) => db.insert(aiStreamSessions).values({
    messageId: createId(), channelId: 'another-channel', conversationId, userId, startedAt, lastHeartbeatAt: startedAt,
  });
  const cases: [string, string, (id: string, userId: string) => Promise<unknown>][] = [
    ['a running reply on any channel', 'replying', (id, userId) => stream(id, userId, ago(HOUR))],
    ['a reply that is being stored', 'replying', (id) => db.insert(messages).values({ conversationId: id, role: 'assistant', content: '', status: 'streaming', createdAt: ago(HOUR) })],
    ['a message a few minutes old', 'recent', (id, userId) => db.insert(messages).values({ conversationId: id, userId, role: 'user', content: 'x', createdAt: ago(60_000) })],
    ['an edit a few minutes ago', 'recent', (id) => db.update(conversations).set({ updatedAt: ago(60_000) }).where(eq(conversations.id, id))],
    ['a last message a few minutes ago', 'recent', (id) => db.update(conversations).set({ lastMessageAt: ago(60_000), updatedAt: ago(HOUR) }).where(eq(conversations.id, id))],
    ['a wakeup that is firing', 'wakeup_firing', (id, userId) => wakeup(userId, id, { status: 'firing' })],
  ];

  it.each(cases)('should wait: %s', async (_name, reason, given) => {
    const { id: userId } = await person();
    const [busy, quiet] = [await chatOf(userId), await chatOf(userId)];
    await given(busy, userId);
    const before = await everything();
    expect(await runMove({ dryRun: true })).toMatchObject({ done: 1, skipped: { [reason]: 1 } });
    expect(await everything()).toBe(before);

    expect(await runMove(everyone)).toMatchObject({ done: 1, failed: 0, left: 1, skipped: { [reason]: 1 } });
    expect((await chatRow(busy)).type).toBe('global');
    expect(await moveRow(busy)).toBeUndefined();
    expect((await chatRow(quiet)).type).toBe('page');
  });

  it('should wait while a turn holds the chat\'s lock, and while another transaction holds its row', async () => {
    const { id: userId } = await person();
    const [starting, locked] = [await chatOf(userId), await chatOf(userId)];
    const holder = await pool.connect();
    try {
      await holder.query('BEGIN');
      await holder.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`ai-send:${starting}`]);
      await holder.query('SELECT 1 FROM conversations WHERE id = $1 FOR UPDATE', [locked]);
      expect(await runMove(everyone)).toMatchObject({ done: 0, failed: 0, skipped: { locked: 2 } });
    } finally {
      await holder.query('ROLLBACK');
      holder.release();
    }
    expect(await runMove(everyone)).toMatchObject({ done: 2, left: 0 });
  });

  it('should wait for nothing while it holds the person: a turn that holds one of the chat\'s rows may want that next', async () => {
    const { id: userId, pageId } = await person();
    const inRun = async (hold: string, id: string, run: () => Promise<unknown>) => {
      const holder = await pool.connect();
      try {
        await holder.query('BEGIN');
        await holder.query(hold, [id]);
        const started = Date.now();
        expect(await run()).toMatchObject({ done: 0, settled: 0, failed: 0, skipped: { locked: 1 } });
        // The person's row can be waited for up to 5 s; Postgres breaks a deadlock after 1 s.
        expect(Date.now() - started).toBeLessThan(3_000);
      } finally {
        await holder.query('ROLLBACK');
        holder.release();
      }
    };
    const rows = {
      conversations: 'SELECT 1 FROM conversations WHERE id = $1 FOR UPDATE',
      agent_wakeups: 'SELECT 1 FROM agent_wakeups WHERE "conversationId" = $1 FOR UPDATE',
      agent_message_deliveries: 'SELECT 1 FROM agent_message_deliveries WHERE "conversationId" = $1 FOR UPDATE',
      conversation_compactions: 'SELECT 1 FROM conversation_compactions WHERE conversation_id = $1 FOR UPDATE',
    };
    const id = await chatOf(userId);
    await wakeup(userId, id);
    await delivery(userId, id);
    await summary(id, 'global', 'used');
    // The page: no lock is asked for, but a wakeup that points at it takes one.
    const page = 'SELECT 1 FROM pages WHERE id IN (SELECT "pageId" FROM user_builtin_agents a JOIN conversations c ON c."userId" = a."userId" AND c.id = $1) FOR UPDATE';
    for (const hold of [...Object.values(rows), page]) await inRun(hold, id, () => runMove(everyone));

    const { runId } = await runMove(everyone);
    for (const hold of Object.values(rows)) await inRun(hold, id, () => runRevert({ runId }));

    // Written late for a moved chat, and put right by the next run.
    await db.update(agentWakeups).set({ agentPageId: null }).where(eq(agentWakeups.conversationId, id));
    await db.update(agentMessageDeliveries).set({ agentPageId: null }).where(eq(agentMessageDeliveries.conversationId, id));
    await summary(id, 'global', 'late');
    for (const hold of Object.values(rows)) await inRun(hold, id, () => runMove(everyone));
    expect(await runMove(everyone)).toMatchObject({ settled: 1 });
    expect((await chatRow(id)).contextId).toBe(pageId);
  }, 60_000);

  it('should see a chat in use before it locks anything', async () => {
    const { id: userId } = await person();
    const id = await chatOf(userId);
    await stream(id, userId, ago(HOUR));
    const holder = await pool.connect();
    try {
      await holder.query('BEGIN');
      await holder.query('SELECT 1 FROM users WHERE id = $1 FOR UPDATE', [userId]);
      expect(await runMove(everyone)).toMatchObject({ done: 0, skipped: { replying: 1, locked: 0 } });
    } finally {
      await holder.query('ROLLBACK');
      holder.release();
    }
  });

  it('should not replace an Imago page while a chat on it is in use', async () => {
    const { id: userId, pageId } = await person();
    const onPage = await chatOf(userId, { type: 'page', contextId: pageId });
    const waiting = await chatOf(userId);
    await stream(onPage, userId, ago(HOUR));
    await db.update(pages).set({ isTrashed: true }).where(eq(pages.id, pageId));
    const before = await everything();
    expect(await runMove(everyone)).toMatchObject({ done: 0, failed: 0, provisioned: 0, left: 1, skipped: { replying: 1 } });
    expect(await everything()).toBe(before);
    await db.delete(aiStreamSessions);
    expect(await runMove(everyone)).toMatchObject({ done: 1, provisioned: 1, left: 0 });
    expect((await chatRow(waiting)).contextId).toBe((await chatRow(onPage)).contextId);
  });

  it('should not wait for ever for a reply that a crash cut off, or for a date in the future', async () => {
    const { id: userId } = await person();
    const crashed = await chatOf(userId);
    await stream(crashed, userId, ago(3 * HOUR));
    await db.insert(messages).values({ conversationId: crashed, role: 'assistant', content: '', status: 'streaming', createdAt: ago(3 * HOUR) });
    await chatOf(userId, { updatedAt: new Date(Date.now() + 48 * HOUR) });
    expect(await runMove(everyone)).toMatchObject({ done: 2, left: 0 });
  });
});

describe('a run', () => {
  it('should do nothing the second time', async () => {
    const { id: userId } = await person();
    await chatOf(userId);
    await runMove(everyone);
    const before = await everything();
    expect(await runMove(everyone)).toMatchObject({ done: 0, settled: 0, failed: 0, left: 0 });
    expect(await everything()).toBe(before);
  });

  it('should go on where an earlier one stopped, across people and pages of people', async () => {
    const people = await Promise.all([person(), person(), person()]);
    for (const { id } of people) { await chatOf(id); await chatOf(id); }
    expect(await runMove({ limit: 3, batchSize: 1 })).toMatchObject({ done: 3, left: 3 });
    expect(await runMove({ batchSize: 1 })).toMatchObject({ done: 3, left: 0 });
    expect((await runVerify())).toMatchObject({ moved: 6, problems: {} });
  });

  it('should touch only the people it was given', async () => {
    const [one, other] = [await person(), await person()];
    const [mine, theirs] = [await chatOf(one.id), await chatOf(other.id)];
    expect(await runMove({ userIds: [one.id] })).toMatchObject({ done: 1, left: 0 });
    expect([(await chatRow(mine)).type, (await chatRow(theirs)).type]).toEqual(['page', 'global']);
  });

  it('should first make a missing Home drive or Imago page, and write nothing on a dry run', async () => {
    const [bare, noPage] = [await factories.createUser(), await factories.createUser()];
    await factories.createDrive(noPage.id, { kind: 'HOME', name: 'Home', slug: 'home' });
    const ids = [await chatOf(bare.id), await chatOf(noPage.id)];
    const before = await everything();
    expect(await runMove({ dryRun: true })).toMatchObject({ dryRun: true, done: 2, provisioned: 2, left: 2 });
    expect(await everything()).toBe(before);
    expect(await runMove(everyone)).toMatchObject({ done: 2, provisioned: 2, failed: 0 });
    for (const id of ids) expect((await chatRow(id)).type).toBe('page');
    expect((await runVerify()).problems).toEqual({});
  });

  it.each([
    ['a message', (id: string) => sql`UPDATE messages SET content = 'other' WHERE "conversationId" = ${id} AND role = 'assistant'`],
    ['a message less', (id: string) => sql`DELETE FROM messages WHERE "conversationId" = ${id} AND role = 'assistant'`],
    ['its title', (id: string) => sql`UPDATE conversations SET title = 'other' WHERE id = ${id}`],
    ['its date', (id: string) => sql`UPDATE conversations SET "updatedAt" = now() WHERE id = ${id}`],
  ])('should take the chat back and stop when it would come out with a difference: %s', async (_name, change) => {
    const { id: userId } = await person();
    const ids = [await chatOf(userId), await chatOf(userId)];
    await wakeup(userId, ids[0]);
    await summary(ids[0], 'global', 'used');
    const before = await everything();
    const result = await runMove({ beforeCheck: async (tx, id) => { await tx.execute(change(id)); } });
    expect(result).toMatchObject({ done: 0, failed: 1, left: 2 });
    expect(result.stopped).toMatch(/would have changed/);
    expect(await everything()).toBe(before);
  });

  it('should go on with the next chat when one fails on its own', async () => {
    const { id: userId } = await person();
    const [first] = [await chatOf(userId), await chatOf(userId)].sort();
    const result = await runMove({ beforeCheck: async (_tx, id) => { if (id === first) throw new Error('only this one'); } });
    expect(result).toMatchObject({ done: 1, failed: 1, stopped: null, left: 1 });
  });

  it('should get through beside turns that take the chat and then the person', async () => {
    const { id: userId } = await person();
    const ids = await Promise.all(Array.from({ length: 6 }, () => chatOf(userId)));
    let [running, failedTurns] = [true, 0];
    const turns = (async () => {
      while (running) {
        for (const id of ids) {
          await db.transaction(async (tx) => {
            await tx.execute(sql`SELECT 1 FROM conversations WHERE id = ${id} FOR UPDATE`);
            await tx.execute(sql`SELECT 1 FROM users WHERE id = ${userId} FOR UPDATE`);
          }).catch(() => { failedTurns++; });
        }
      }
    })();
    const result = await runMove(everyone);
    // Again and again, so that many moves meet a turn halfway.
    for (let round = 0; round < 15; round++) await runRevert({ runId: (await runMove(everyone)).runId }).catch(() => undefined);
    running = false;
    await turns;
    expect(failedTurns).toBe(0);
    expect(result.failed).toBe(0);
    expect(result.done + result.skipped.locked).toBe(6);
    await runMove(everyone);
    expect((await runVerify())).toMatchObject({ moved: 6, problems: {} });
  });
});

describe('the count of chats and messages', () => {
  it('should cover every kind of chat of the people asked about, before and after', async () => {
    const [one, two] = [await person(), await person()];
    await chatOf(one.id);
    await chatOf(one.id, { type: 'page', contextId: one.pageId, isActive: false });
    await chatOf(two.id);
    const { runId, ...only } = await runMove({ userIds: [one.id] });
    expect(only).toMatchObject({ before: { chats: 2, messages: 4 }, after: { chats: 2, messages: 4 }, fewer: false });
    expect(await runRevert({ runId, userIds: [one.id] })).toMatchObject({ before: { chats: 2, messages: 4 }, after: { chats: 2, messages: 4 } });
    expect(await runMove({ dryRun: true })).toMatchObject({ before: { chats: 3, messages: 6 }, after: { chats: 3, messages: 6 } });
    expect(printed.join('\n')).toContain('3 chat(s) and 6 message(s) before, 3 and 6 after');
  });

  it('should say so and end with 1 when there are fewer afterwards, and not mind more', async () => {
    const { id: userId } = await person();
    const [old, moved] = [await chatOf(userId, { type: 'client', contextId: 'x' }), await chatOf(userId)];
    const more = await runMove({ beforeCheck: async () => { await db.insert(messages).values({ conversationId: old, role: 'user', content: 'x' }); } });
    expect(more).toMatchObject({ before: { messages: 4 }, after: { messages: 5 }, fewer: false });
    await runRevert({ runId: more.runId });
    const fewer = await runMove({ beforeCheck: async () => { await db.delete(messages).where(eq(messages.conversationId, old)); } });
    expect(fewer).toMatchObject({ done: 1, before: { chats: 2, messages: 5 }, after: { chats: 2, messages: 2 }, fewer: true });
    expect(exitCodeOf(fewer)).toBe(1);
    expect(exitCodeOf(more)).toBe(0);
    expect(printed.join('\n')).toContain('FEWER than before');
    expect(await messagesOf(moved)).toHaveLength(2);
  });
});

describe('putting a run back', () => {
  it('should give a chat all it had, and lose nothing of what was added on the page', async () => {
    const { id: userId, pageId, walletId } = await person();
    const team = await factories.createDrive(userId);
    const [teamWallet] = await db.insert(wallets).values({ userId, subjectType: 'drive', subjectId: team.id, parentWalletId: walletId }).returning();
    const id = await chatOf(userId, { chosenWalletId: teamWallet.id });
    const early = await wakeup(userId, id);
    await summary(id, 'global', 'used', 4);
    const before = await chatRow(id);
    const first = await runMove(everyone);

    await db.insert(messages).values({ conversationId: id, userId, role: 'user', content: 'on the page', createdAt: ago(HOUR) });
    const made = await wakeup(userId, id, { agentPageId: pageId });
    const added = await messagesOf(id);
    const [untouched, dry] = [await everything(), await runRevert({ runId: first.runId, dryRun: true })];
    expect(dry).toMatchObject({ done: 1, messages: 3 });
    expect(await everything()).toBe(untouched);

    expect(await runRevert({ runId: first.runId })).toMatchObject({ done: 1, failed: 0, left: 1 });
    expect(await chatRow(id)).toEqual({ ...before, rev: before.rev + 2 });
    expect(await messagesOf(id)).toEqual(added);
    for (const row of [early, made]) expect((await wakeupRow(row.id)).agentPageId).toBeNull();
    // No summary comes back into use; an empty one holds the place.
    const stored = await summariesOf(id);
    expect(stored.map((row) => [row.source, row.summary])).toEqual([['global', '']]);
    expect(stored[0].summaryVersion).toBeGreaterThan(5);
    expect(await moveRow(id)).toBeUndefined();

    expect(await runMove(everyone)).toMatchObject({ done: 1, left: 0 });
    expect(await messagesOf(id)).toEqual(added);
    for (const row of [early, made]) expect((await wakeupRow(row.id)).agentPageId).toBe(pageId);
    expect((await runVerify()).problems).toEqual({});
  });

  it('should keep a wallet chosen since the move', async () => {
    const { id: userId, walletId } = await person();
    const id = await chatOf(userId, { chosenWalletId: 'a-wallet-of-another-drive' });
    const { runId } = await runMove(everyone);
    await db.update(conversations).set({ chosenWalletId: walletId, updatedAt: ago(HOUR) }).where(eq(conversations.id, id));
    await runRevert({ runId });
    expect((await chatRow(id)).chosenWalletId).toBe(walletId);
  });

  it('should find a chat that was carried on to a newer Imago page, and leave one that is somewhere else', async () => {
    const { id: userId, homeId, pageId } = await person();
    const [carried, elsewhere] = [await chatOf(userId), await chatOf(userId)];
    const { runId } = await runMove(everyone);
    const agent = await factories.createPage(homeId, { type: 'AI_CHAT' });
    await db.update(conversations).set({ contextId: agent.id, updatedAt: ago(HOUR) }).where(eq(conversations.id, elsewhere));
    await db.execute(sql`UPDATE pages SET "isTrashed" = true WHERE id = ${pageId}`);
    await provisionImagoAgents(userId);
    expect((await chatRow(carried)).contextId).not.toBe(pageId);

    expect(await runRevert({ runId })).toMatchObject({ done: 1, elsewhere: 1, failed: 0 });
    expect((await chatRow(carried)).type).toBe('global');
    expect(await chatRow(elsewhere)).toMatchObject({ type: 'page', contextId: agent.id });
  });

  it('should skip a chat in use, and refuse a run it does not know', async () => {
    const { id: userId } = await person();
    const id = await chatOf(userId);
    const { runId } = await runMove(everyone);
    await db.insert(messages).values({ conversationId: id, userId, role: 'user', content: 'x' });
    expect(await runRevert({ runId })).toMatchObject({ done: 0, skipped: { recent: 1 } });
    await expect(runRevert({ runId: 'unknown' })).rejects.toThrow(UsageError);
  });
});

describe('--verify', () => {
  it('should name what is left and what is wrong, and end with 1', async () => {
    const { id: userId, homeId } = await person();
    const [left, broken] = [await chatOf(userId), await chatOf(userId)];
    await db.insert(messages).values({ conversationId: left, userId, role: 'user', content: 'x' });
    const orphan = await wakeup(userId, left);
    const held = await delivery(userId, left);
    await runMove(everyone);
    const agent = await factories.createPage(homeId, { type: 'AI_CHAT' });
    await db.update(conversations).set({ contextId: agent.id, chosenWalletId: 'gone' }).where(eq(conversations.id, broken));
    const before = await everything();
    expect((await runVerify()).problems).toEqual({
      'chats without a page left': [left],
      'moved chats not on their owner\'s live Imago page in Home': [broken],
      'moved chats with a wallet Home cannot use': [broken],
      'pending wakeups and watches without an agent page': [orphan.id],
      'held messages without an agent page': [held.id],
    });
    expect(await main(['--verify'])).toBe(1);
    expect(await everything()).toBe(before);
  });
});

describe('the end of the output', () => {
  const lines = () => printed.join('\n').split('\n');
  const last = () => lines().at(-1);

  it('should be one line for a public log: the mode, the run and a word, never a number or another id', async () => {
    const [busy, quiet] = [await person(), await person()];
    const waiting = await chatOf(busy.id, { updatedAt: new Date() });
    const moved = await chatOf(quiet.id);
    expect(await main(['--dry-run', '--all'])).toBe(0);
    expect(last()).toMatch(/^MOVE-CHATS dry-run [a-z0-9]{20,32}: done$/);
    expect(await main(['--verify'])).toBe(1);
    expect(last()).toBe('MOVE-CHATS verify: found problems');
    expect(await main(['--all'])).toBe(0);
    const { runId } = await moveRow(moved);
    expect(last()).toBe(`MOVE-CHATS move ${runId}: some left, run again`);
    await db.delete(conversations).where(eq(conversations.id, waiting));
    expect(await main(['--all'])).toBe(0);
    expect(last()).toMatch(/: done$/);
    expect(await main(['--verify'])).toBe(0);
    expect(last()).toBe(`MOVE-CHATS verify: clean; runs ${runId}`);
    expect(lines()).toContain(`  run ${runId}: 1 chat(s)`);
    expect(await main(['--revert', '--run', runId])).toBe(0);
    expect(last()).toBe(`MOVE-CHATS revert ${runId}: done`);
    // One more at the start of each run, before it wrote anything.
    expect(lines().filter((line) => line.startsWith('MOVE-CHATS') && !line.endsWith(': started'))).toHaveLength(6);
    expect(lines()).toContain(`MOVE-CHATS revert ${runId}: started`);
  });

  it('should have named the run before its first write, under the id it was given', async () => {
    const { id: userId } = await person();
    await chatOf(userId);
    const given = 'r0123456789abcdef01234567';
    expect(await main(['--all', '--as-run', given])).toBe(0);
    expect(lines()[0]).toBe(`MOVE-CHATS move ${given}: started`);
    expect(last()).toBe(`MOVE-CHATS move ${given}: done`);
    expect((await runVerify()).runs).toEqual([{ id: given, chats: 1 }]);
    for (const argv of [['--all', '--as-run', 'X'], ['--revert', '--run', given, '--as-run', given]]) expect(() => parseArgs(argv)).toThrow(UsageError);
  });

  it('should say that some are left while a run is not wholly put back, but not for chats that are elsewhere', async () => {
    const { id: userId, homeId } = await person();
    const ids = [await chatOf(userId), await chatOf(userId), await chatOf(userId)].sort();
    const { runId } = await runMove(everyone);
    await main(['--revert', '--run', runId, '--limit', '1']);
    expect(last()).toBe(`MOVE-CHATS revert ${runId}: some left, run again`);
    const other = await factories.createPage(homeId, { type: 'AI_CHAT' });
    await db.update(conversations).set({ contextId: other.id, updatedAt: ago(5 * HOUR) }).where(eq(conversations.id, ids[1]));
    expect(await main(['--revert', '--run', runId])).toBe(0);
    expect(last()).toBe(`MOVE-CHATS revert ${runId}: done`);
    expect((await chatRow(ids[1])).contextId).toBe(other.id);
  });

  it('should name what failed in the last few lines', async () => {
    const { id: userId } = await person();
    const [first, second] = [await chatOf(userId), await chatOf(userId)].sort();
    const failed = await runMove({ beforeCheck: async (_tx, id) => { if (id === first) throw new Error(SECRET); } });
    expect(lines().slice(-6).join('\n')).toContain(`failed: 1 — chat ${first}`);
    expect(publicResult('move', failed)).toBe(`MOVE-CHATS move ${failed.runId}: failed`);
    const changed = await runMove({ beforeCheck: async (tx) => { await tx.update(conversations).set({ title: 'other' }).where(eq(conversations.id, first)); } });
    expect(publicResult('move', changed)).toBe(`MOVE-CHATS move ${changed.runId}: stopped`);
    expect(publicResult('move', { ...changed, stopped: null, failed: 0, fewer: true })).toMatch(/: failed$/);
    expect((await chatRow(second)).type).toBe('page');
    expect(printed.join('\n')).not.toContain(SECRET);
  });
});

describe('the dry run on real numbers', () => {
  it('should tell how long the slowest fingerprint took and how large the largest chat is', async () => {
    const { id: userId } = await person();
    await chatOf(userId);
    const large = await chatOf(userId);
    await db.insert(messages).values(Array.from({ length: 5 }, () => ({ conversationId: large, role: 'assistant' as const, content: 'x'.repeat(10_000) })));
    await db.update(messages).set({ createdAt: ago(5 * HOUR) });
    const result = await runMove({ dryRun: true });
    expect(result.mostMessages).toBe(7);
    expect(result.mostBytes).toBeGreaterThan(50_000);
    expect(result.mostBytes).toBeLessThan(60_000);
    expect(result.slowestMs).toBeGreaterThan(0);
    expect(printed.join('\n')).toMatch(/slowest chat: \d+ ms for its two fingerprints; largest chat: 7 message\(s\), and 5\d KB/);
  });
});

describe('the command line', () => {
  it('should say when to run it', () => {
    expect(USAGE).toMatch(/quiet hour/);
    expect(USAGE).toMatch(/not beside the retention or purge crons/i);
  });

  it('should refuse to move anybody unless told whom', () => {
    for (const argv of [[], ['--dry-run'], ['--limit', '5'], ['--all', '--user', 'a'], ['--user'], ['--user', '--all'], ['--percent', '1', '--all'], ['--run', 'r', '--all'], ['--revert'], ['--revert', '--run', 'r', '--all'], ['--verify', '--all']]) {
      expect(() => parseArgs(argv), argv.join(' ')).toThrow(UsageError);
    }
  });

  it('should read its options', () => {
    expect(parseArgs(['--user', 'a', '--user=b', '--limit', '5', '--dry-run'])).toEqual({ mode: 'move', options: { userIds: ['a', 'b'], limit: 5, dryRun: true, batchSize: 100 } });
    expect(parseArgs(['--all'])).toMatchObject({ mode: 'move', options: { dryRun: false } });
    expect(parseArgs(['--revert', '--run', 'r', '--user', 'a'])).toMatchObject({ mode: 'revert', options: { runId: 'r', userIds: ['a'] } });
    expect(parseArgs(['--verify'])).toEqual({ mode: 'verify' });
  });

  it('should not start without the key provisioning needs', async () => {
    const { id: userId } = await person();
    await chatOf(userId);
    vi.stubEnv('ENCRYPTION_KEY', '');
    await expect(runMove(everyone)).rejects.toThrow(/ENCRYPTION_KEY/);
    vi.unstubAllEnvs();
    expect((await db.select().from(conversationMoves))).toEqual([]);
  });
});
