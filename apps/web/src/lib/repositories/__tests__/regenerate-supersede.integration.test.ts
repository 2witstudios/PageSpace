/**
 * CHAT-3 — REGENERATE IS THE SERVER'S WRITE NOW.
 *
 * A Retry used to be the CLIENT deleting the trailing assistant rows one DELETE at a time and
 * then re-POSTing the whole history. Any DELETE that failed blocked the retry, and the retry body
 * dropped the model and the toggles. Now the client names `{ kind: 'regenerate', userMessageId }`
 * and the server supersedes the replies itself, through the message repository, so the write
 * owes the same contract as every other one (agent-sessions.md §3 clause 2, §3c):
 *
 *   tombstone + `conversations.rev` bump in ONE transaction; emit AFTER commit.
 *
 * ONE BUMP PER SUPERSEDED ROW, not one for the batch. Each `conversation:message_deleted`
 * carries the post-write rev and a subscriber applies an event only at `watermark + 1`, so a
 * batch of N events sharing one rev would apply the first and drop the other N-1 as stale —
 * the sender's own pane would keep showing replies the server had already superseded.
 *
 * Requires DATABASE_URL → a Postgres with migrations applied.
 */
import { describe, it, expect, beforeAll, beforeEach, vi } from 'vitest';
import { createId } from '@paralleldrive/cuid2';

vi.mock('@/lib/websocket/conversation-events', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/websocket/conversation-events')>();
  return {
    ...actual,
    conversationEvents: {
      created: vi.fn().mockResolvedValue(undefined),
      updated: vi.fn().mockResolvedValue(undefined),
      messageCreated: vi.fn().mockResolvedValue(undefined),
      messageUpdated: vi.fn().mockResolvedValue(undefined),
      messageDeleted: vi.fn().mockResolvedValue(undefined),
      undoApplied: vi.fn().mockResolvedValue(undefined),
    },
  };
});
vi.mock('@/lib/websocket/socket-utils', () => ({
  broadcastAiMessageEdited: vi.fn().mockResolvedValue(undefined),
  broadcastAiMessageDeleted: vi.fn().mockResolvedValue(undefined),
  broadcastAiUndoApplied: vi.fn().mockResolvedValue(undefined),
}));

import { db } from '@pagespace/db/db';
import { eq, and, sql } from '@pagespace/db/operators';
import { pages } from '@pagespace/db/schema/core';
import { conversations, messages } from '@pagespace/db/schema/conversations';
import { factories } from '@pagespace/db/test/factories';
import { getState, upsertState } from '@/lib/ai/core/compaction/compaction-repository';
import { messageRepository } from '@/lib/repositories/message-repository';
import { ConversationHistoryDeletedError } from '@/lib/repositories/resolve-or-create-conversation';
import { broadcastAiMessageDeleted } from '@/lib/websocket/socket-utils';
import { conversationEvents } from '@/lib/websocket/conversation-events';

let dbAvailable = false;

type Row = { role: 'user' | 'assistant'; status?: 'complete' | 'streaming' | 'interrupted'; isActive?: boolean };

/** u0 a1 u2 a3 a4 by default: the last user message has TWO replies (a reply and a continuation). */
async function seedThread(shape: Row[] = [
  { role: 'user' }, { role: 'assistant' }, { role: 'user' }, { role: 'assistant' }, { role: 'assistant' },
]) {
  const owner = await factories.createUser();
  const drive = await factories.createDrive(owner.id);
  const page = await factories.createPage(drive.id, { type: 'AI_CHAT', title: 'Agent' });
  const conversationId = createId();
  const base = Date.now() - 60_000;

  await db.insert(conversations).values({
    id: conversationId,
    userId: owner.id,
    type: 'page',
    contextId: page.id,
    isActive: true,
    lastMessageAt: new Date(base + (shape.length - 1) * 1000),
    updatedAt: new Date(),
  });

  const ids: string[] = [];
  for (const [i, row] of shape.entries()) {
    const id = createId();
    await db.insert(messages).values({
      id,
      conversationId,
      userId: row.role === 'user' ? owner.id : null,
      role: row.role,
      content: `m${i}`,
      isActive: row.isActive ?? true,
      status: row.status ?? 'complete',
      createdAt: new Date(base + i * 1000),
    });
    ids.push(id);
  }
  return { ownerId: owner.id, pageId: page.id, conversationId, ids, base };
}

const revOf = async (conversationId: string): Promise<number> => {
  const [row] = await db.select({ rev: conversations.rev }).from(conversations).where(eq(conversations.id, conversationId));
  return row.rev;
};

const activeIds = async (conversationId: string): Promise<string[]> =>
  (
    await db
      .select({ id: messages.id, createdAt: messages.createdAt })
      .from(messages)
      .where(and(eq(messages.conversationId, conversationId), eq(messages.isActive, true)))
      .orderBy(messages.createdAt)
  ).map((r) => r.id);

const supersede = (thread: Awaited<ReturnType<typeof seedThread>>, userMessageId: string) =>
  messageRepository.supersedeRepliesForRegenerate({
    conversationId: thread.conversationId,
    userMessageId,
    scope: { kind: 'page', pageId: thread.pageId },
    legacyChannelId: thread.pageId,
    triggeredBy: { userId: thread.ownerId, displayName: 'Owner', browserSessionId: 'browser-retry' },
  });

/** The emission is fire-and-forget after commit; let it drain. */
const flushEmits = () => new Promise((resolve) => setTimeout(resolve, 50));

describe('messageRepository.supersedeRepliesForRegenerate (CHAT-3)', () => {
  beforeAll(async () => {
    try {
      await db.select().from(pages).limit(1);
      dbAvailable = true;
    } catch {
      dbAvailable = false;
    }
  });

  beforeEach(() => {
    vi.mocked(conversationEvents.messageDeleted).mockClear();
    vi.mocked(broadcastAiMessageDeleted).mockClear();
  });

  it('given the last user message, should deactivate every active reply after it and nothing before it', async () => {
    if (!dbAvailable) throw new Error('DATABASE_URL must point at a migrated Postgres');
    const thread = await seedThread();
    const [u0, a1, u2, a3, a4] = thread.ids;

    const result = await supersede(thread, u2);

    expect(result).toMatchObject({ outcome: 'superseded', supersededIds: [a3, a4] });
    expect(await activeIds(thread.conversationId)).toEqual([u0, a1, u2]);
  });

  it('given N superseded replies, should bump the rev N times in the write and emit each delete with its own consecutive rev', async () => {
    if (!dbAvailable) throw new Error('DATABASE_URL must point at a migrated Postgres');
    const thread = await seedThread();
    const [, , u2, a3, a4] = thread.ids;
    const revBefore = await revOf(thread.conversationId);

    await supersede(thread, u2);
    // The bump is already durable when the call returns — before any emission ran.
    expect(await revOf(thread.conversationId)).toBe(revBefore + 2);

    await flushEmits();
    const deletes = vi.mocked(conversationEvents.messageDeleted).mock.calls.map(([ctx, id]) => ({ id, rev: ctx.rev }));
    expect(deletes).toEqual([
      { id: a3, rev: revBefore + 1 },
      { id: a4, rev: revBefore + 2 },
    ]);
    // Emitted from the retrying pane, so the legacy page-room event carries its actor too.
    expect(vi.mocked(broadcastAiMessageDeleted).mock.calls.map(([arg]) => arg.messageId)).toEqual([a3, a4]);
    expect(vi.mocked(conversationEvents.messageDeleted).mock.calls[0][0].triggeredBy).toMatchObject({
      browserSessionId: 'browser-retry',
    });
  });

  it('given superseded replies, should move the conversation sort key back to the newest surviving message', async () => {
    if (!dbAvailable) throw new Error('DATABASE_URL must point at a migrated Postgres');
    const thread = await seedThread();

    await supersede(thread, thread.ids[2]);

    const [row] = await db
      .select({ lastMessageAt: conversations.lastMessageAt })
      .from(conversations)
      .where(eq(conversations.id, thread.conversationId));
    expect(row.lastMessageAt?.getTime()).toBe(thread.base + 2 * 1000);
  });

  it('given a user message with no reply yet, should supersede nothing, bump nothing and emit nothing', async () => {
    if (!dbAvailable) throw new Error('DATABASE_URL must point at a migrated Postgres');
    const thread = await seedThread([{ role: 'user' }, { role: 'assistant' }, { role: 'user' }]);
    const revBefore = await revOf(thread.conversationId);

    const result = await supersede(thread, thread.ids[2]);
    await flushEmits();

    expect(result).toMatchObject({ outcome: 'superseded', supersededIds: [] });
    expect(await revOf(thread.conversationId)).toBe(revBefore);
    expect(conversationEvents.messageDeleted).not.toHaveBeenCalled();
  });

  it.each([
    ['clears a summary that reaches a superseded reply', 3, ''],
    ['keeps a summary that ends before the first of them', 2, 'stored'],
  ])('%s, and refuses one still being written', async (_label, upTo, left) => {
    if (!dbAvailable) throw new Error('DATABASE_URL must point at a migrated Postgres');
    const thread = await seedThread();
    const summary = {
      conversationId: thread.conversationId, source: 'page' as const, pageId: thread.pageId, summary: 'stored', summaryTokens: 5,
      compactedUpToMessageId: thread.ids[upTo], compactedUpToCreatedAt: new Date(thread.base + upTo * 1000),
      summarizerModel: 'test-model', lastCompactedAt: new Date(),
    };
    expect(await upsertState({ ...summary, expectedVersion: null })).toBe(true);

    await supersede(thread, thread.ids[2]);

    expect(await upsertState({ ...summary, summary: 'late', expectedVersion: 1 })).toBe(false);
    expect((await getState(thread.conversationId, summary))?.summary).toBe(left);
  });

  it('given a live streaming reply, should leave it to the takeover rather than tombstone a generation mid-write', async () => {
    if (!dbAvailable) throw new Error('DATABASE_URL must point at a migrated Postgres');
    const thread = await seedThread([{ role: 'user' }, { role: 'assistant' }, { role: 'assistant', status: 'streaming' }]);
    const [u0, a1, streaming] = thread.ids;

    const result = await supersede(thread, u0);

    expect(result).toMatchObject({ outcome: 'superseded', supersededIds: [a1] });
    expect(await activeIds(thread.conversationId)).toEqual([u0, streaming]);
  });

  it('given an earlier user message with a later one after it, should refuse rather than tombstone the later turn\'s replies', async () => {
    if (!dbAvailable) throw new Error('DATABASE_URL must point at a migrated Postgres');
    const thread = await seedThread();
    const revBefore = await revOf(thread.conversationId);

    const result = await supersede(thread, thread.ids[0]);

    expect(result).toEqual({ outcome: 'not_latest_user_message' });
    expect(await activeIds(thread.conversationId)).toEqual(thread.ids);
    expect(await revOf(thread.conversationId)).toBe(revBefore);
  });

  it.each([
    ['an assistant message', (t: Awaited<ReturnType<typeof seedThread>>) => t.ids[1]],
    ['an id that names nothing', () => createId()],
  ])('given %s as the user message, should refuse as not found and write nothing', async (_label, pick) => {
    if (!dbAvailable) throw new Error('DATABASE_URL must point at a migrated Postgres');
    const thread = await seedThread();
    const revBefore = await revOf(thread.conversationId);

    const result = await supersede(thread, pick(thread));

    expect(result).toEqual({ outcome: 'user_message_not_found' });
    expect(await activeIds(thread.conversationId)).toEqual(thread.ids);
    expect(await revOf(thread.conversationId)).toBe(revBefore);
  });

  it('given a user message from ANOTHER conversation, should refuse as not found (ids are scoped to the conversation)', async () => {
    if (!dbAvailable) throw new Error('DATABASE_URL must point at a migrated Postgres');
    const thread = await seedThread();
    const other = await seedThread();

    const result = await supersede(thread, other.ids[2]);

    expect(result).toEqual({ outcome: 'user_message_not_found' });
    expect(await activeIds(other.conversationId)).toEqual(other.ids);
  });

  it('given a soft-deleted user message, should refuse as not found', async () => {
    if (!dbAvailable) throw new Error('DATABASE_URL must point at a migrated Postgres');
    const thread = await seedThread([{ role: 'user', isActive: false }, { role: 'assistant' }]);

    expect(await supersede(thread, thread.ids[0])).toEqual({ outcome: 'user_message_not_found' });
  });

  it('given a history-deleted conversation, should throw the history-deleted refusal and write nothing', async () => {
    if (!dbAvailable) throw new Error('DATABASE_URL must point at a migrated Postgres');
    const thread = await seedThread();
    await db.update(conversations).set({ isActive: false }).where(eq(conversations.id, thread.conversationId));

    await expect(supersede(thread, thread.ids[2])).rejects.toBeInstanceOf(ConversationHistoryDeletedError);
    expect(await activeIds(thread.conversationId)).toEqual(thread.ids);
  });

  it('given two concurrent regenerates of the same message, should supersede each reply exactly once', async () => {
    if (!dbAvailable) throw new Error('DATABASE_URL must point at a migrated Postgres');
    const thread = await seedThread();
    const revBefore = await revOf(thread.conversationId);

    const [first, second] = await Promise.all([supersede(thread, thread.ids[2]), supersede(thread, thread.ids[2])]);

    const all = [
      ...(first.outcome === 'superseded' ? first.supersededIds : []),
      ...(second.outcome === 'superseded' ? second.supersededIds : []),
    ];
    // The conversation row lock serializes them: the second sees nothing left to supersede.
    expect(all.sort()).toEqual([thread.ids[3], thread.ids[4]].sort());
    expect(await revOf(thread.conversationId)).toBe(revBefore + 2);
  });

  // Review (/code-review on #3070): a row written with the database's own clock (`now()`, the
  // 0253 backfill) carries MICROseconds, while a JS Date holds milliseconds. Comparing the column
  // against the JS-truncated value made the user message sort "after" itself — so the
  // "a later user message exists" guard refused every Retry of it with a 409.
  it('given a user message stored with microsecond precision, should still supersede its replies', async () => {
    if (!dbAvailable) throw new Error('DATABASE_URL must point at a migrated Postgres');
    const thread = await seedThread([{ role: 'user' }, { role: 'assistant' }]);
    const [u0, a1] = thread.ids;
    await db.execute(sql`UPDATE messages SET "createdAt" = '2026-01-01 12:00:00.123456' WHERE id = ${u0}`);
    await db.execute(sql`UPDATE messages SET "createdAt" = '2026-01-01 12:00:01.000000' WHERE id = ${a1}`);

    const result = await supersede(thread, u0);

    expect(result).toEqual({ outcome: 'superseded', supersededIds: [a1] });
  });

  // The read-only pre-check the turn runs BEFORE taking the conversation over: same predicate as
  // the transaction (which stays authoritative), so a refused Retry interrupts nobody's stream.
  it('checkRegenerateTarget answers what the transaction would, without writing', async () => {
    if (!dbAvailable) throw new Error('DATABASE_URL must point at a migrated Postgres');
    const thread = await seedThread();
    const [u0, a1, u2] = thread.ids;
    const revBefore = await revOf(thread.conversationId);
    const check = (userMessageId: string) =>
      messageRepository.checkRegenerateTarget({ conversationId: thread.conversationId, userMessageId });

    expect(await check(u2)).toBe('ok');
    expect(await check(u0)).toBe('not_latest_user_message');
    expect(await check(a1)).toBe('user_message_not_found');
    expect(await check(createId())).toBe('user_message_not_found');
    expect(await revOf(thread.conversationId)).toBe(revBefore);
    expect(await activeIds(thread.conversationId)).toEqual(thread.ids);
  });

  it('streamingRepliesAfter names the replies after the target still in flight, and nothing else', async () => {
    if (!dbAvailable) throw new Error('DATABASE_URL must point at a migrated Postgres');
    const thread = await seedThread([
      { role: 'assistant', status: 'streaming' },
      { role: 'user' },
      { role: 'assistant', status: 'streaming' },
      { role: 'assistant' },
    ]);
    const [before, u1, after] = thread.ids;
    void before;

    expect(
      await messageRepository.streamingRepliesAfter({ conversationId: thread.conversationId, userMessageId: u1 }),
    ).toEqual([after]);
  });
});
