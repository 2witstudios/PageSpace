// @vitest-environment node
/**
 * A changed message and the summaries of its chat, through the routes that change one.
 *
 * Requires DATABASE_URL → a migrated Postgres.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createId } from '@paralleldrive/cuid2';
import { db } from '@pagespace/db/db';
import { eq, sql } from '@pagespace/db/operators';
import { users } from '@pagespace/db/schema/auth';
import { drives } from '@pagespace/db/schema/core';
import { conversationCompactions } from '@pagespace/db/schema/ai-compaction';
import { conversations, messages } from '@pagespace/db/schema/conversations';
import { activityLogs } from '@pagespace/db/schema/monitoring';
import { factories } from '@pagespace/db/test/factories';
import { deleteDrives } from '@pagespace/db/test/cleanup';
import { generateCSRFToken } from '@pagespace/lib/auth/csrf-utils';
import { sessionService } from '@pagespace/lib/auth/session-service';
import { POST as rollback } from '@/app/api/activities/[activityId]/rollback/route';
import * as pageMessage from '@/app/api/ai/chat/messages/[messageId]/route';
import * as agentMessage from '@/app/api/ai/page-agents/[agentId]/conversations/[conversationId]/messages/[messageId]/route';
import { upsertState } from '@/lib/ai/core/compaction/compaction-repository';
import { COOKIE_CONFIG } from '@/lib/auth/cookie-config';
import { ensureTestDb } from '@/test/ensure-test-db';

const START = Date.now() - 60_000;
const at = (index: number) => new Date(START + index * 1000);

let userId: string;
let driveId: string;
let pageId: string;
let headers: Record<string, string>;
let chatId: string;
let messageIds: string[];

beforeAll(async () => {
  await ensureTestDb();
  userId = (await factories.createUser()).id;
  driveId = (await factories.createDrive(userId)).id;
  pageId = (await factories.createPage(driveId, { type: 'AI_CHAT' })).id;
  const token = await sessionService.createSession({ userId, type: 'user', scopes: ['*'], expiresInMs: 3_600_000, authentication: null });
  const claims = await sessionService.validateSession(token);
  headers = {
    cookie: `${COOKIE_CONFIG.session.name}=${token}`, 'content-type': 'application/json',
    'x-csrf-token': generateCSRFToken(claims!.sessionId), origin: process.env.WEB_APP_URL ?? 'http://localhost',
  };
});

afterAll(async () => {
  // Activity entries are written after a route returns, and can deadlock with these deletes.
  await vi.waitFor(async () => {
    await db.delete(activityLogs).where(eq(activityLogs.userId, userId));
    await db.delete(conversations).where(eq(conversations.userId, userId));
    await deleteDrives(eq(drives.id, driveId));
    await db.delete(users).where(eq(users.id, userId));
  }, { timeout: 8_000 });
});

const params = <T extends Record<string, string>>(value: T) => ({ params: Promise.resolve(value) });
const request = (method: string, body?: object) =>
  new Request('http://localhost/x', { method, headers, ...(body && { body: JSON.stringify(body) }) });

/** The two routes, each for message 2 of the chat. */
const ROUTES = {
  chat: { route: pageMessage, context: () => params({ messageId: messageIds[2] }) },
  agent: { route: agentMessage, context: () => params({ agentId: pageId, conversationId: chatId, messageId: messageIds[2] }) },
} as const;
const edit = (name: keyof typeof ROUTES) => (): Promise<Response> =>
  ROUTES[name].route.PATCH(request('PATCH', { content: 'changed' }), ROUTES[name].context() as never);
const remove = (name: keyof typeof ROUTES) => (): Promise<Response> =>
  ROUTES[name].route.DELETE(request('DELETE'), ROUTES[name].context() as never);

/** Roll back an entry of the activity log about message 2, or one that says it was rolled back. */
const fromLog = (row: Partial<typeof activityLogs.$inferInsert>) => async (): Promise<Response> => {
  const activityId = createId();
  await db.insert(activityLogs).values({
    id: activityId, userId, actorEmail: 'someone@example.com', operation: 'message_update', resourceType: 'message',
    resourceId: messageIds[2], driveId, pageId,
    metadata: { conversationType: 'ai_chat' },
    previousValues: { content: 'before' }, newValues: { content: 'm2' }, ...row,
  });
  return rollback(request('POST', { context: 'page' }), params({ activityId }));
};
const redo = { operation: 'rollback', rollbackSourceOperation: 'message_update' } as const;
const redoDelete = { operation: 'rollback', rollbackSourceOperation: 'message_delete', previousValues: { isActive: false }, newValues: { isActive: true } } as const;

const CHANGES: Array<[string, () => Promise<Response>, { content?: string; isActive?: boolean }]> = [
  ['an edit in a page chat', edit('chat'), { content: 'changed' }],
  ['a delete in a page chat', remove('chat'), { isActive: false }],
  ['an edit by the agent route', edit('agent'), { content: 'changed' }],
  ['a delete by the agent route', remove('agent'), { isActive: false }],
  ['a rollback', fromLog({}), { content: 'before' }],
  ['a redo of an edit', fromLog(redo), { content: 'before' }],
  ['a redo of a delete', fromLog(redoDelete), { isActive: false }],
];

describe.each(CHANGES)('%s', (_name, change, expected) => {
  beforeEach(async () => {
    chatId = createId();
    messageIds = Array.from({ length: 5 }, () => createId());
    await db.insert(conversations).values({ id: chatId, userId, type: 'page', contextId: pageId });
    await db.insert(messages).values(messageIds.map((id, i) => ({
      id, conversationId: chatId, userId, role: i % 2 ? 'assistant' : 'user', content: `m${i}`, createdAt: at(i),
    })));
  });

  /** Store a summary of the messages up to and including `upTo`. */
  const summarise = (upTo: number, expectedVersion: number | null) => upsertState({
    conversationId: chatId, source: 'page', pageId, summary: `up to m${upTo}`, summaryTokens: 5,
    compactedUpToMessageId: messageIds[upTo], compactedUpToCreatedAt: at(upTo),
    summarizerModel: 'test-model', lastCompactedAt: new Date(), expectedVersion,
  });
  const stored = async () => db.select().from(conversationCompactions).where(eq(conversationCompactions.conversationId, chatId));
  const message = async () => (await db.select().from(messages).where(eq(messages.id, messageIds[2])))[0];
  const make = async () => {
    const response = await change();
    expect(response.status, await response.clone().text()).toBe(200);
    expect(await message()).toMatchObject(expected);
  };

  it('clears a summary that reaches the message', async () => {
    await summarise(3, null);
    await make();
    expect((await stored()).map((row) => row.summary)).toEqual(['']);
  });

  it('keeps a summary that ends before the message, and refuses one still being written', async () => {
    await summarise(1, null);
    const [{ summaryVersion }] = await stored();
    await make();
    expect(await summarise(3, summaryVersion)).toBe(false);
    expect((await stored()).map((row) => row.summary)).toEqual(['up to m1']);
  });

  it('refuses one still being written when there is none, or an emptied one', async () => {
    await make();
    expect(await summarise(3, null)).toBe(false);
    const [{ summaryVersion }] = await stored();
    // Changed back by hand: the second change has to be a change.
    await db.update(messages).set({ content: 'm2', isActive: true }).where(eq(messages.id, messageIds[2]));
    await make();
    expect(await summarise(3, summaryVersion)).toBe(false);
    expect((await stored()).map((row) => row.summary)).toEqual(['']);
  });

  it('waits for the chat before it takes the message', async () => {
    let running: Promise<unknown> = Promise.resolve();
    await db.transaction(async (tx) => {
      const { rows: [{ pid }] } = await tx.execute<{ pid: number }>(sql`SELECT pg_backend_pid() AS pid`);
      await tx.select({ id: conversations.id }).from(conversations).where(eq(conversations.id, chatId)).for('update');
      running = make();
      running.catch(() => {});
      await vi.waitFor(async () => {
        const { rows } = await db.execute(sql`SELECT 1 FROM pg_stat_activity WHERE ${pid} = ANY(pg_blocking_pids(pid))`);
        expect(rows).toHaveLength(1);
      }, { timeout: 5_000 });
      // Not held by the one that waits.
      await tx.execute(sql`SELECT id FROM messages WHERE id = ${messageIds[2]} FOR UPDATE NOWAIT`);
    });
    await running;
  });

  it('is not made when the summary cannot be cleared', async () => {
    const before = await message();
    await summarise(3, null);
    const failing = vi.spyOn(await import('@/lib/ai/core/compaction/compaction-repository'), 'dropUndoneFromSummary');
    failing.mockImplementationOnce(async (tx) => { await (tx as typeof db).execute(sql`SELECT 1 / 0`); });
    try {
      expect((await change()).status).toBeGreaterThanOrEqual(400);
    } finally {
      failing.mockRestore();
    }
    expect(await message()).toEqual(before);
  });
});
