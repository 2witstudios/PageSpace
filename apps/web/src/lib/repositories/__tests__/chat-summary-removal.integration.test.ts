/**
 * The summary kept for a long chat goes when its chat goes, on every way a chat can be removed.
 *
 * Deleting a chat empties its summary and keeps the empty row, so a summary still
 * being written loses. Removing the chat's row takes the summary's row with it (foreign key).
 * Each case also keeps a second chat's summary, which must stay exactly as it was.
 *
 * Requires DATABASE_URL → a migrated Postgres.
 */
import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from 'vitest';
import { createId } from '@paralleldrive/cuid2';

vi.mock('@/lib/websocket/conversation-events', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/websocket/conversation-events')>()),
  conversationEvents: {
    created: vi.fn().mockResolvedValue(undefined),
    updated: vi.fn().mockResolvedValue(undefined),
    deleted: vi.fn().mockResolvedValue(undefined),
  },
}));

import { db } from '@pagespace/db/db';
import { eq } from '@pagespace/db/operators';
import { users } from '@pagespace/db/schema/auth';
import { drives } from '@pagespace/db/schema/core';
import { conversations } from '@pagespace/db/schema/conversations';
import { conversationCompactions } from '@pagespace/db/schema/ai-compaction';
import { factories } from '@pagespace/db/test/factories';
import { deleteDrives } from '@pagespace/db/test/cleanup';
import {
  deleteConversationsForDrive,
  deleteConversationsForPages,
} from '@pagespace/lib/repositories/conversation-cleanup';
import { cleanupSoftDeletedChatRecords } from '@pagespace/lib/compliance/retention/retention-engine';
import { invalidate, upsertState } from '@/lib/ai/core/compaction/compaction-repository';
import { conversationRepository } from '../conversation-repository';
import { ensureTestDb } from '@/test/ensure-test-db';

type Kind = 'page' | 'client' | 'drive';
const TEXT = 'What the long chat was about';
const YEAR_MS = 365 * 86_400_000;
const LONG_AGO = new Date(Date.now() - 10 * YEAR_MS);

describe('a chat summary goes with its chat', () => {
  let userId: string;
  let driveId: string;
  let pageId: string;
  let keptId: string;
  let keptBefore: unknown;

  const summaryOf = (id: string) =>
    db.select().from(conversationCompactions).where(eq(conversationCompactions.conversationId, id));

  /** A chat on a page and drive nothing here removes. */
  async function keptChat(): Promise<string> {
    const otherDrive = await factories.createDrive(userId);
    const otherPage = await factories.createPage(otherDrive.id, { type: 'AI_CHAT' });
    const id = createId();
    await db.insert(conversations).values({ id, userId, type: 'page', contextId: otherPage.id });
    expect(await upsertState({ ...summaryInput(id, 'page'), pageId: otherPage.id, expectedVersion: null })).toBe(true);
    return id;
  }

  const summaryInput = (conversationId: string, kind: Kind) => ({
    conversationId,
    source: 'page' as const,
    pageId: kind === 'drive' ? null : pageId,
    summary: TEXT,
    summaryTokens: 7,
    compactedUpToMessageId: 'm1',
    compactedUpToCreatedAt: new Date(),
    summarizerModel: 'test-model',
    lastCompactedAt: new Date(),
  });

  async function chat(kind: Kind, over: { isActive?: boolean; updatedAt?: Date } = {}): Promise<string> {
    const id = createId();
    await db.insert(conversations).values({
      id,
      userId,
      type: kind,
      contextId: kind === 'page' ? pageId : driveId,
      agentPageId: kind === 'client' ? pageId : null,
      ...over,
    });
    return id;
  }

  async function summarised(kind: Kind, over: { isActive?: boolean; updatedAt?: Date } = {}): Promise<string> {
    const id = await chat(kind, over);
    expect(await upsertState({ ...summaryInput(id, kind), expectedVersion: null })).toBe(true);
    return id;
  }

  beforeAll(ensureTestDb);

  beforeEach(async () => {
    const user = await factories.createUser();
    userId = user.id;
    driveId = (await factories.createDrive(userId)).id;
    pageId = (await factories.createPage(driveId, { type: 'AI_CHAT' })).id;
    keptId = await keptChat();
    keptBefore = await summaryOf(keptId);
  });

  afterEach(async () => {
    expect(await summaryOf(keptId)).toEqual(keptBefore);
    await db.delete(conversations).where(eq(conversations.userId, userId));
    await deleteDrives(eq(drives.ownerId, userId));
    await db.delete(users).where(eq(users.id, userId));
  });

  /** Nothing of the summary is left, and one still being written cannot be stored. */
  async function expectEmptied(id: string, kind: Kind) {
    const rows = await summaryOf(id);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ summary: '', summaryTokens: 0, compactedUpToMessageId: null });
    expect(await upsertState({ ...summaryInput(id, kind), expectedVersion: null })).toBe(false);
    expect(await upsertState({ ...summaryInput(id, kind), expectedVersion: 1 })).toBe(false);
    expect((await summaryOf(id))[0].summary).toBe('');
  }

  async function expectGone(id: string, kind: Kind) {
    expect(await db.select().from(conversations).where(eq(conversations.id, id))).toEqual([]);
    expect(await summaryOf(id)).toEqual([]);
    // A summary finishing late has no chat to belong to, and neither has an invalidation.
    expect(await upsertState({ ...summaryInput(id, kind), expectedVersion: null })).toBe(false);
    await expect(
      invalidate(id, { source: 'page', pageId }),
    ).resolves.toBeUndefined();
    expect(await summaryOf(id)).toEqual([]);
  }

  describe('deleting a chat', () => {
    it('empties it for a page chat', async () => {
      const id = await summarised('page');
      await conversationRepository.softDeleteConversation(pageId, id);
      await expectEmptied(id, 'page');
    });

    it.each<Kind>(['page', 'client', 'drive'])('empties it for a %s chat deleted by id', async (kind) => {
      const id = await summarised(kind);
      await conversationRepository.softDeleteConversationById(id);
      await expectEmptied(id, kind);
    });
  });

  describe('removing a chat for good', () => {
    it.each<Kind>(['page', 'client'])('takes it with the page of a %s chat', async (kind) => {
      const id = await summarised(kind);
      await db.transaction((tx) => deleteConversationsForPages(tx, [pageId]));
      await expectGone(id, kind);
    });

    it.each<Kind>(['page', 'client', 'drive'])('takes it with the drive of a %s chat', async (kind) => {
      const id = await summarised(kind);
      await db.transaction((tx) => deleteConversationsForDrive(tx, driveId));
      await expectGone(id, kind);
    });

    it.each<Kind>(['page', 'client'])('takes it when the purge removes a deleted %s chat', async (kind) => {
      const id = await summarised(kind, { isActive: false, updatedAt: LONG_AGO });
      const living = await summarised(kind, { updatedAt: LONG_AGO });
      await conversationRepository.purgeInactiveConversations(new Date(Date.now() - 9 * YEAR_MS));
      await expectGone(id, kind);
      expect((await summaryOf(living))[0].summary).toBe(TEXT);
    });

    it('takes it when retention removes a deleted chat', async () => {
      vi.stubEnv('RETENTION_CHAT_SOFT_DELETE_DAYS', String(9 * 365));
      try {
        const id = await summarised('page', { isActive: false, updatedAt: LONG_AGO });
        await cleanupSoftDeletedChatRecords(db);
        await expectGone(id, 'page');
      } finally {
        vi.unstubAllEnvs();
      }
    });
  });
});
