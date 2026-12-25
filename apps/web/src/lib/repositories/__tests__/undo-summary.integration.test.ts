/**
 * Undone text does not stay in a long chat's summary.
 *
 * Requires DATABASE_URL → a migrated Postgres.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createId } from '@paralleldrive/cuid2';
import { db } from '@pagespace/db/db';
import { eq, sql } from '@pagespace/db/operators';
import { users } from '@pagespace/db/schema/auth';
import { drives } from '@pagespace/db/schema/core';
import { conversations, messages } from '@pagespace/db/schema/conversations';
import { conversationCompactions } from '@pagespace/db/schema/ai-compaction';
import { factories } from '@pagespace/db/test/factories';
import { deleteDrives } from '@pagespace/db/test/cleanup';
import { credentialActor } from '@pagespace/lib/permissions/access-actor';
import { dropUndoneFromSummary, invalidate, upsertState } from '@/lib/ai/core/compaction/compaction-repository';
import { executeAiUndo } from '@/services/api/ai-undo-service';
import { ensureTestDb } from '@/test/ensure-test-db';

const START = Date.now() - 60_000;
const at = (index: number) => new Date(START + index * 1000);

describe.each(['page', 'global'] as const)('undo and the summary of a %s chat', (source) => {
  let userId: string;
  let driveId: string;
  let pageId: string | null;
  let conversationId: string;
  let messageIds: string[];

  beforeAll(ensureTestDb);

  beforeEach(async () => {
    userId = (await factories.createUser()).id;
    driveId = (await factories.createDrive(userId)).id;
    pageId = source === 'page' ? (await factories.createPage(driveId, { type: 'AI_CHAT' })).id : null;
    conversationId = createId();
    messageIds = Array.from({ length: 6 }, () => createId());
    await db.insert(conversations).values({ id: conversationId, userId, type: source, contextId: pageId });
    await db.insert(messages).values(messageIds.map((id, i) => ({
      id, conversationId, userId, role: i % 2 ? 'assistant' : 'user', content: `m${i}`, createdAt: at(i),
    })));
  });

  afterEach(async () => {
    // The undo's activity entry is written after it returns, and can deadlock with these deletes.
    await vi.waitFor(async () => {
      await db.delete(conversations).where(eq(conversations.userId, userId));
      await deleteDrives(eq(drives.id, driveId));
      await db.delete(users).where(eq(users.id, userId));
    }, { timeout: 8_000 });
  });

  /** Store a summary of the messages up to and including `upTo`. */
  const summarise = (upTo: number, expectedVersion: number | null) => upsertState({
    conversationId, source, pageId, summary: `covers m0 to m${upTo}`, summaryTokens: 5,
    compactedUpToMessageId: messageIds[upTo], compactedUpToCreatedAt: at(upTo),
    summarizerModel: 'test-model', lastCompactedAt: new Date(), expectedVersion,
  });
  const state = async () =>
    (await db.select().from(conversationCompactions).where(eq(conversationCompactions.conversationId, conversationId)))[0];
  const undoFrom = async (index: number) => {
    expect(await executeAiUndo(messageIds[index], credentialActor(userId, null), 'messages_only')).toMatchObject({ success: true });
  };

  it.each([[2, 3], [2, 2]])('undo from message %i clears a summary up to message %i', async (from, upTo) => {
    await summarise(upTo, null);
    await undoFrom(from);
    expect(await state()).toMatchObject({ summary: '', compactedUpToMessageId: null, compactedUpToCreatedAt: null });
  });

  it('keeps a summary that ends before the undone messages, and refuses one still being written', async () => {
    await summarise(1, null);
    const { summaryVersion } = await state();

    await undoFrom(4);

    expect(await state()).toMatchObject({ summary: 'covers m0 to m1', compactedUpToMessageId: messageIds[1] });
    expect(await summarise(5, summaryVersion)).toBe(false);
    expect((await state()).summary).toBe('covers m0 to m1');
  });

  it.each([
    ['a first summary', () => summarise(3, null)],
    ['an edited message', () => invalidate(conversationId, { source, pageId })],
  ])('%s that starts while an undo holds the chat waits for it, and neither fails', async (_name, write) => {
    let other: Promise<unknown> = Promise.resolve();
    await db.transaction(async (tx) => {
      // What the undo does, in its order: the chat's row first, the summary after.
      const { rows: [{ pid }] } = await tx.execute<{ pid: number }>(sql`SELECT pg_backend_pid() AS pid`);
      await tx.select({ id: conversations.id }).from(conversations).where(eq(conversations.id, conversationId)).for('update');
      other = write();
      other.catch(() => {});
      // The other connection is really stopped by this one before the undo goes on.
      await vi.waitFor(async () => {
        const { rows } = await db.execute(sql`SELECT 1 FROM pg_stat_activity WHERE ${pid} = ANY(pg_blocking_pids(pid))`);
        expect(rows).toHaveLength(1);
      }, { timeout: 5_000 });
      await dropUndoneFromSummary(tx, conversationId, { source, pageId }, at(2));
    });

    await expect(other).resolves.not.toBe(true);
    expect(await state()).toMatchObject({ summary: '', compactedUpToMessageId: null });
  });

  it('refuses a first summary that was still being written', async () => {
    await undoFrom(2);
    expect(await summarise(3, null)).toBe(false);
    expect((await state()).summary).toBe('');
  });
});
