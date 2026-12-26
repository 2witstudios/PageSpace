/**
 * Removed text leaves every summary a chat has, whichever scope the caller names.
 *
 * Requires DATABASE_URL → a migrated Postgres.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createId } from '@paralleldrive/cuid2';
import { db } from '@pagespace/db/db';
import { eq, inArray } from '@pagespace/db/operators';
import { users } from '@pagespace/db/schema/auth';
import { conversations } from '@pagespace/db/schema/conversations';
import { conversationCompactions } from '@pagespace/db/schema/ai-compaction';
import { factories } from '@pagespace/db/test/factories';
import { dropUndoneFromSummary, invalidate, upsertState, type CompactionScope } from '@/lib/ai/core/compaction/compaction-repository';
import { ensureTestDb } from '@/test/ensure-test-db';

const START = Date.now() - 60_000;
const at = (index: number) => new Date(START + index * 1000);
const PAGE: CompactionScope = { source: 'page', pageId: 'page-1' };
const OTHER_PAGE: CompactionScope = { source: 'page', pageId: 'page-2' };

describe('the summaries of one chat', () => {
  let userId: string;
  let chatId: string;
  let keptId: string;

  const summarise = (conversationId: string, scope: CompactionScope, upTo: number, expectedVersion: number | null = null) =>
    upsertState({
      conversationId, source: scope.source, pageId: scope.pageId, summary: `${scope.source} up to ${upTo}`, summaryTokens: 5,
      compactedUpToMessageId: `m${upTo}`, compactedUpToCreatedAt: at(upTo),
      summarizerModel: 'test-model', lastCompactedAt: new Date(), expectedVersion,
    });
  const summaries = async (conversationId: string) => Object.fromEntries(
    (await db.select().from(conversationCompactions).where(eq(conversationCompactions.conversationId, conversationId)))
      .map((row) => [row.source, row.summary]),
  );
  const undoFrom = (scope: CompactionScope, index: number) =>
    db.transaction((tx) => dropUndoneFromSummary(tx, chatId, scope, at(index)));

  beforeAll(ensureTestDb);

  beforeEach(async () => {
    userId = (await factories.createUser()).id;
    [chatId, keptId] = [createId(), createId()];
    await db.insert(conversations).values([chatId, keptId].map((id) => ({ id, userId, type: 'client', contextId: null })));
    await summarise(keptId, PAGE, 3);
  });

  afterEach(async () => {
    expect(await summaries(keptId)).toEqual({ page: 'page up to 3' });
    await db.delete(conversations).where(inArray(conversations.id, [chatId, keptId]));
    await db.delete(users).where(eq(users.id, userId));
  });

  describe.each([
    ['clearing', (scope: CompactionScope) => invalidate(chatId, scope)],
    ['undoing from message 2', (scope: CompactionScope) => undoFrom(scope, 2)],
  ])('%s', (_name, act) => {
    it.each([
      ['its page', 'another page', PAGE, OTHER_PAGE],
      ['another page', 'its page', OTHER_PAGE, PAGE],
    ] as const)('named for %s, clears the one stored for %s, and one still being written loses', async (_named, _stored, named, stored) => {
      await summarise(chatId, stored, 3);
      await act(named);
      expect((await summaries(chatId))[stored.source]).toBe('');
      expect(await summarise(chatId, stored, 3, 1)).toBe(false);
      expect(await summarise(chatId, named, 3)).toBe(false);
      expect(Object.values(await summaries(chatId)).join('')).toBe('');
    });
  });

  it('an undo keeps one that ends before it, and refuses one still being written', async () => {
    await summarise(chatId, PAGE, 1);
    await undoFrom(OTHER_PAGE, 2);
    expect(await summarise(chatId, PAGE, 3, 1)).toBe(false);
    expect(await summaries(chatId)).toEqual({ page: 'page up to 1' });
  });
});
