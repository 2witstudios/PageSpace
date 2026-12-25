/**
 * conversation_moves against a REAL Postgres: what removes a row, and what may not be stored in one.
 *
 * Run with:
 *     DATABASE_URL=... bun run --filter '@pagespace/db' test:integration -- src/__tests__/conversation-moves.integration.test.ts
 */
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { getTableColumns } from 'drizzle-orm';
import { db, pool } from '../db';
import { eq, inArray } from '../operators';
import { users } from '../schema/auth';
import { conversationMoves } from '../schema/conversation-moves';
import { conversations } from '../schema/conversations';
import { drives, pages } from '../schema/core';
import { factories } from '../test/factories';
import { requireDbUrl } from '../test/require-db';
import { deleteDrives } from '../test/cleanup';

requireDbUrl(process.env.DATABASE_URL, 'DATABASE_URL', 'conversation-moves.integration.test.ts');

const userIds: string[] = [];
let userId: string;
let pageId: string;
let conversationId: string;

const move = (over: Partial<typeof conversationMoves.$inferInsert> = {}) =>
  db.insert(conversationMoves).values({ conversationId, userId, targetPageId: pageId, previousIsShared: false, runId: 'run', ...over });
const rows = () => db.select().from(conversationMoves).where(eq(conversationMoves.conversationId, conversationId));

beforeEach(async () => {
  userId = (await factories.createUser()).id;
  userIds.push(userId);
  const drive = await factories.createDrive(userId);
  pageId = (await factories.createPage(drive.id, { type: 'AI_CHAT' })).id;
  const [chat] = await db.insert(conversations).values({ userId, type: 'page', contextId: pageId }).returning();
  conversationId = chat.id;
});

afterAll(async () => {
  if (userIds.length > 0) {
    await deleteDrives(inArray(drives.ownerId, userIds));
    await db.delete(users).where(inArray(users.id, userIds));
  }
  await pool.end();
});

describe('conversation_moves (real Postgres)', () => {
  it('should hold ids and settings only, so no column for a title or a text', () => {
    expect(Object.keys(getTableColumns(conversationMoves)).sort()).toEqual([
      'conversationId', 'deliveryIds', 'movedAt', 'previousChosenWalletId', 'previousContextId', 'previousIsShared',
      'previousSummary', 'runId', 'targetPageId', 'userId', 'wakeupIds',
    ]);
  });

  it('should keep one row per chat', async () => {
    await move();
    await expect(move({ runId: 'another' })).rejects.toThrow();
    expect(await rows()).toMatchObject([{ runId: 'run', previousSummary: 'none', wakeupIds: [], deliveryIds: [] }]);
  });

  it('should go with its chat', async () => {
    await move();
    await db.delete(conversations).where(eq(conversations.id, conversationId));
    expect(await rows()).toEqual([]);
  });

  it('should go with its owner', async () => {
    await move();
    await db.delete(users).where(eq(users.id, userId));
    expect(await rows()).toEqual([]);
  });

  it('should outlive the page the chat was moved to, which it only records', async () => {
    await move();
    await db.delete(pages).where(eq(pages.id, pageId));
    expect(await rows()).toMatchObject([{ targetPageId: pageId }]);
  });

  it('should refuse a summary state it does not know', async () => {
    await expect(move({ previousSummary: 'the text of a summary' as 'none' })).rejects.toThrow();
  });
});
