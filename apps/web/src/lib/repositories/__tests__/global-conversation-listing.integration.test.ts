/**
 * The right sidebar's Conversation History, against a REAL Postgres.
 *
 * THE BUG THIS GUARDS. `listConversationsPaginated` is the Global Assistant
 * branch of `SidebarHistoryTab` (the page-agent branch has its own endpoint and
 * is correctly scoped). It filtered on `[userId, isActive, hasMessages]` and
 * nothing else, and `hasMessages` tests `EXISTS(messages …)`. That was an
 * ACCIDENTAL type filter: before the message-table merge (epic "Agent-Session
 * Single Source of Truth", Phase 4 / D6) `messages` held global-assistant rows
 * only, with page/client rows in `chat_messages`. The merge's backfill moved
 * every historical page-agent message into `messages`, the accident stopped
 * holding, and the sidebar filled with page-agent threads — 107 of one
 * account's first 180 rows, and the whole of another's first page.
 *
 * Two more defects rode in with them, both invisible while the listing
 * contained only globals:
 *
 *   * ORDERING. `ORDER BY lastMessageAt DESC` — a column only the two
 *     global-assistant message routes ever write. Page rows carry NULL, and
 *     Postgres orders `DESC` as NULLS FIRST, so they took the TOP of the
 *     list, tied, broken only by `id DESC` (a cuid2 — arbitrary).
 *   * PAGINATION. The cursor re-read its row live and guarded on
 *     `if (cursorConv?.lastMessageAt)`, which is FALSY for exactly those rows,
 *     falling through to an id-only comparison — two orderings inside one
 *     scroll, so "load more" could skip rows entirely.
 *
 * Mocked query-builder assertions cannot see any of this: NULLS FIRST is real
 * Postgres behaviour, and skipped rows only appear when a boundary is
 * evaluated against real data. Hence a real DB.
 *
 * Requires DATABASE_URL → a running Postgres with migrations applied
 * (scripts/test-with-db.sh, port 5433). FAILS LOUDLY when no DB is reachable —
 * a silent skip would be a green, zero-assertion pass. Local runs without
 * Docker opt out explicitly with ALLOW_SKIP_DB_TESTS=1.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { createId } from '@paralleldrive/cuid2';
import { db } from '@pagespace/db/db';
import { eq } from '@pagespace/db/operators';
import { pages } from '@pagespace/db/schema/core';
import { userBuiltinAgents } from '@pagespace/db/schema/user-builtin-agents';
import { conversations, messages } from '@pagespace/db/schema/conversations';
import { factories } from '@pagespace/db/test/factories';
import { requireDb } from '@pagespace/db/test/require-db';
import { globalConversationRepository } from '../global-conversation-repository';

let dbAvailable = false;

async function seedConversation(row: {
  userId: string;
  type: 'global' | 'page' | 'client';
  contextId?: string | null;
  title?: string | null;
  lastMessageAt?: Date | null;
  createdAt?: Date;
}): Promise<string> {
  const id = createId();
  await db.insert(conversations).values({
    id,
    userId: row.userId,
    type: row.type,
    contextId: row.contextId ?? null,
    title: row.title ?? null,
    isActive: true,
    lastMessageAt: row.lastMessageAt ?? null,
    ...(row.createdAt ? { createdAt: row.createdAt } : {}),
  });
  return id;
}

async function seedMessage(conversationId: string, createdAt?: Date): Promise<void> {
  await db.insert(messages).values({
    id: createId(),
    conversationId,
    role: 'user',
    content: 'hello',
    isActive: true,
    ...(createdAt ? { createdAt } : {}),
  });
}

describe('globalConversationRepository.listConversationsPaginated — real Postgres', () => {
  beforeAll(async () => {
    try {
      await db.select().from(pages).limit(1);
      dbAvailable = true;
    } catch (error) {
      requireDb('global-conversation-listing.integration.test.ts', error);
      dbAvailable = false;
    }
  });

  it('excludes a type: "page" conversation, which belongs to the page-agent tab', async () => {
    if (!dbAvailable) return;

    const owner = await factories.createUser();
    const drive = await factories.createDrive(owner.id);
    const agentPage = await factories.createPage(drive.id, { type: 'AI_CHAT', title: 'My Agent' });

    const globalId = await seedConversation({ userId: owner.id, type: 'global' });
    await seedMessage(globalId);
    const pageId = await seedConversation({
      userId: owner.id,
      type: 'page',
      contextId: agentPage.id,
    });
    await seedMessage(pageId);

    const result = await globalConversationRepository.listConversationsPaginated(owner.id);
    const ids = result.conversations.map((c) => c.id);

    expect(ids).toContain(globalId);
    expect(ids).not.toContain(pageId);
  });

  it('does not leak the internal sort key into a returned row', async () => {
    if (!dbAvailable) return;

    // `sortKeyValue` is selected only so the last row can be frozen into the
    // next cursor. It is this query's own ordering key, not part of what a
    // caller is handed — and `ConversationSummary` cannot catch it escaping,
    // because a spread through a mapped object is not subject to excess
    // property checking.
    const owner = await factories.createUser();
    const id = await seedConversation({ userId: owner.id, type: 'global', title: 'a thread' });
    await seedMessage(id);

    const result = await globalConversationRepository.listConversationsPaginated(owner.id);

    expect(result.conversations).toHaveLength(1);
    expect(Object.keys(result.conversations[0]).sort()).toEqual(
      ['contextId', 'createdAt', 'id', 'lastMessageAt', 'title', 'type'].sort(),
    );
  });

  it('excludes a type: "client" conversation, minted by the public API', async () => {
    if (!dbAvailable) return;

    const owner = await factories.createUser();
    const clientId = await seedConversation({ userId: owner.id, type: 'client' });
    await seedMessage(clientId);

    const result = await globalConversationRepository.listConversationsPaginated(owner.id);

    expect(result.conversations.map((c) => c.id)).not.toContain(clientId);
  });

  it('orders a NULL-lastMessageAt conversation by its real last message, not to the top', async () => {
    if (!dbAvailable) return;

    // The exact shape that shuffled the sidebar: `lastMessageAt` NULL. Under
    // `ORDER BY lastMessageAt DESC` Postgres puts NULLS FIRST, so this row
    // took position one regardless of when it was actually last used.
    const owner = await factories.createUser();

    const stale = await seedConversation({
      userId: owner.id,
      type: 'global',
      title: 'stale',
      lastMessageAt: null,
      createdAt: new Date('2026-01-01'),
    });
    await seedMessage(stale, new Date('2026-01-02'));

    const recent = await seedConversation({
      userId: owner.id,
      type: 'global',
      title: 'recent',
      lastMessageAt: new Date('2026-08-01'),
      createdAt: new Date('2026-07-01'),
    });
    await seedMessage(recent, new Date('2026-08-01'));

    const result = await globalConversationRepository.listConversationsPaginated(owner.id);
    const ids = result.conversations.map((c) => c.id);

    // Presence first: `indexOf` yields -1 for a missing row, so a bare
    // position comparison passes vacuously when the row under test is absent
    // entirely (review finding).
    expect(ids).toContain(recent);
    expect(ids).toContain(stale);
    expect(ids.indexOf(recent)).toBeLessThan(ids.indexOf(stale));
  });

  it('sorts a long stream by when it FINISHED, not when it started (review finding)', async () => {
    if (!dbAvailable) return;

    // A streaming placeholder is inserted at stream START and completed via
    // `saveGlobalMessage`, whose `onConflictDoUpdate` set does not include
    // `createdAt` — so the finished row keeps its start time, while the same
    // transaction bumps `conversations.lastMessageAt` to `now()`. Preferring
    // MAX(createdAt) therefore sorted a long answer by the moment it began,
    // letting anything used while it generated float above it.
    const owner = await factories.createUser();

    const longStream = await seedConversation({
      userId: owner.id,
      type: 'global',
      title: 'long stream',
      lastMessageAt: new Date('2026-08-01T10:05:00Z'), // finished
      createdAt: new Date('2026-08-01T09:59:00Z'),
    });
    await seedMessage(longStream, new Date('2026-08-01T10:00:00Z')); // started

    const interim = await seedConversation({
      userId: owner.id,
      type: 'global',
      title: 'used while it generated',
      lastMessageAt: new Date('2026-08-01T10:02:00Z'),
      createdAt: new Date('2026-08-01T10:01:00Z'),
    });
    await seedMessage(interim, new Date('2026-08-01T10:02:00Z'));

    const result = await globalConversationRepository.listConversationsPaginated(owner.id);
    const ids = result.conversations.map((c) => c.id);

    expect(ids).toContain(longStream);
    expect(ids).toContain(interim);
    expect(ids.indexOf(longStream)).toBeLessThan(ids.indexOf(interim));
  });

  it('resumes the same conversation that tops the history list', async () => {
    if (!dbAvailable) return;

    // Two answers to "which is most recent" is the drift this PR exists to
    // delete, and moving only the LISTING to the shared sort key would leave it
    // one function away: `getActiveGlobalConversation` ranks by the raw
    // `lastMessageAt` column with NULLS LAST.
    //
    // The shapes diverge exactly where the column is absent but real activity
    // is not — a global thread with messages and no `lastMessageAt`, of which
    // one production account holds 30. Ranked by the column that thread sorts
    // LAST; ranked by actual activity it sorts FIRST. The sidebar would show it
    // at the top of history while the assistant resumed a different one.
    const owner = await factories.createUser();

    const newestActivity = await seedConversation({
      userId: owner.id,
      type: 'global',
      title: 'no column, but used most recently',
      lastMessageAt: null,
      createdAt: new Date('2026-08-01T09:00:00Z'),
    });
    await seedMessage(newestActivity, new Date('2026-08-01T10:10:00Z'));

    const stampedButOlder = await seedConversation({
      userId: owner.id,
      type: 'global',
      title: 'column set, but older',
      lastMessageAt: new Date('2026-08-01T10:05:00Z'),
      createdAt: new Date('2026-08-01T09:30:00Z'),
    });
    await seedMessage(stampedButOlder, new Date('2026-08-01T10:05:00Z'));

    const listed = await globalConversationRepository.listConversationsPaginated(owner.id);
    const active = await globalConversationRepository.getActiveGlobalConversation(owner.id);

    expect(active).not.toBeNull();
    expect(listed.conversations[0].id).toBe(newestActivity);
    expect(active?.id).toBe(listed.conversations[0].id);
    expect(listed.conversations.map((c) => c.id)).toContain(stampedButOlder);
  });

  it('paginates conversations that share a sort key exactly, without skipping either', async () => {
    if (!dbAvailable) return;

    // The id tiebreak in the ORDER BY is not decoration. `olderThanCursor`
    // compares `(sortKey, id)` as a pair, so the ORDER BY has to break ties the
    // same way or the two disagree: with an unstable order between equal keys,
    // Postgres may hand back either row first, and the boundary derived from
    // whichever it chose can exclude the other one from every subsequent page.
    //
    // Identical timestamps are the case — not a contrived one, since a
    // conversation's `lastMessageAt` and its message's `createdAt` are written
    // in the same transaction.
    const owner = await factories.createUser();
    const sameInstant = new Date('2026-06-01T12:00:00.000Z');
    const both: string[] = [];
    for (let i = 0; i < 2; i++) {
      const id = await seedConversation({
        userId: owner.id,
        type: 'global',
        title: `tie-${i}`,
        lastMessageAt: sameInstant,
        createdAt: sameInstant,
      });
      await seedMessage(id, sameInstant);
      both.push(id);
    }

    const seen: string[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < 5; page++) {
      const result = await globalConversationRepository.listConversationsPaginated(owner.id, {
        limit: 1,
        cursor,
      });
      seen.push(...result.conversations.map((c) => c.id));
      if (!result.pagination.hasMore || !result.pagination.nextCursor) break;
      cursor = result.pagination.nextCursor;
    }

    expect(new Set(seen).size).toBe(seen.length);
    expect([...seen].sort()).toEqual([...both].sort());
  });

  it('clamps a non-positive limit instead of stranding the caller (review finding)', async () => {
    if (!dbAvailable) return;

    // `limit: 0` used to reach `.limit(1)` via `Math.min(limit, 100)`, which
    // made `hasMore` true off a single probe row while the returned page was
    // empty — so `nextCursor` was null and the caller was told there is more
    // with no way to ask for it. A negative reached Postgres as a negative
    // LIMIT and raised outright.
    const owner = await factories.createUser();
    for (let i = 0; i < 3; i++) {
      const id = await seedConversation({
        userId: owner.id,
        type: 'global',
        title: `c-${i}`,
        lastMessageAt: new Date(`2026-05-0${i + 1}`),
      });
      await seedMessage(id, new Date(`2026-05-0${i + 1}`));
    }

    const zero = await globalConversationRepository.listConversationsPaginated(owner.id, { limit: 0 });
    expect(zero.conversations).toHaveLength(1);
    expect(zero.pagination.limit).toBe(1);
    // UNCONDITIONAL: three rows match and one was returned, so there is more by
    // construction — and the contract that was broken is precisely that
    // claiming more exists implies a way to reach it. Guarding this behind
    // `if (hasMore)` would let the wrong answer pass silently (review finding).
    expect(zero.pagination.hasMore).toBe(true);
    expect(zero.pagination.nextCursor).not.toBeNull();

    // A negative must not reach Postgres as a negative LIMIT.
    const negative = await globalConversationRepository.listConversationsPaginated(owner.id, { limit: -5 });
    expect(negative.conversations).toHaveLength(1);
    expect(negative.pagination.limit).toBe(1);
    expect(negative.pagination.hasMore).toBe(true);
    expect(negative.pagination.nextCursor).not.toBeNull();
  });

  it('paginates across a NULL-lastMessageAt boundary with no skipped or repeated rows', async () => {
    if (!dbAvailable) return;

    // The history has to MIX the two shapes for this to bite, which is what a
    // real account looks like: some threads carry `lastMessageAt`, the ones
    // that arrived with the message-table merge do not. Under the old cursor a
    // page ending on a NULL row fell through to `id < cursorId`, which then
    // excluded every non-NULL row with a larger id — rows that sort AFTER the
    // boundary and were never returned by any page. With all rows NULL the
    // id-only comparison is accidentally self-consistent and the skip cannot
    // appear, so a uniform fixture proves nothing here.
    const owner = await factories.createUser();
    const expected: string[] = [];
    for (let i = 0; i < 6; i++) {
      const hasColumn = i % 2 === 0;
      const id = await seedConversation({
        userId: owner.id,
        type: 'global',
        title: `conv-${i}`,
        lastMessageAt: hasColumn ? new Date(`2026-0${i + 1}-03`) : null,
        createdAt: new Date(`2026-0${i + 1}-01`),
      });
      await seedMessage(id, new Date(`2026-0${i + 1}-02`));
      expected.push(id);
    }

    const seen: string[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < 10; page++) {
      const result = await globalConversationRepository.listConversationsPaginated(owner.id, {
        limit: 2,
        cursor,
      });
      seen.push(...result.conversations.map((c) => c.id));
      if (!result.pagination.hasMore || !result.pagination.nextCursor) break;
      cursor = result.pagination.nextCursor;
    }

    // No repeats, and every seeded conversation reached.
    expect(new Set(seen).size).toBe(seen.length);
    expect([...seen].sort()).toEqual([...expected].sort());
  });

  it('lists the newest message\'s time when it is later than the stored one, page after page', async () => {
    if (!dbAvailable) return;

    // Every row's newest message is later than its column, and the two orders are
    // opposite: a listing that ranks or shows the column gets both wrong.
    const owner = await factories.createUser();
    const expected: { id: string; at: string }[] = [];
    for (let i = 0; i < 5; i++) {
      const at = new Date(`2026-08-1${i}T10:00:00Z`);
      const id = await seedConversation({
        userId: owner.id,
        type: 'global',
        title: `conv-${i}`,
        lastMessageAt: new Date(`2026-07-1${9 - i}T10:00:00Z`),
        createdAt: new Date('2026-07-01T10:00:00Z'),
      });
      await seedMessage(id, at);
      expected.unshift({ id, at: at.toISOString() });
    }
    const shown = (rows: { id: string; lastMessageAt: Date | string | null }[]) =>
      rows.map((c) => ({ id: c.id, at: c.lastMessageAt && new Date(c.lastMessageAt).toISOString() }));

    expect(shown(await globalConversationRepository.listConversations(owner.id))).toEqual(expected);

    const seen: ReturnType<typeof shown> = [];
    let cursor: string | undefined;
    for (let page = 0; page < 10; page++) {
      const result = await globalConversationRepository.listConversationsPaginated(owner.id, { limit: 2, cursor });
      seen.push(...shown(result.conversations));
      if (!result.pagination.hasMore || !result.pagination.nextCursor) break;
      cursor = result.pagination.nextCursor;
    }
    expect(seen).toEqual(expected);
  });
});

describe('assistant chats on a global thread and on the own Imago page — real Postgres', () => {
  beforeAll(async () => {
    try {
      await db.select().from(pages).limit(1);
    } catch (error) {
      requireDb('global-conversation-listing.integration.test.ts', error);
    }
  });

  async function personWithImago() {
    const user = await factories.createUser();
    const drive = await factories.createDrive(user.id);
    const page = await factories.createPage(drive.id, { type: 'AI_CHAT', title: 'Imago' });
    await db.insert(userBuiltinAgents).values({ userId: user.id, key: 'imago', pageId: page.id });
    return { userId: user.id, driveId: drive.id, imagoPageId: page.id };
  }

  const chat = async (row: { userId: string; type: 'global' | 'page' | 'client'; contextId?: string }, day: number) => {
    const at = new Date(Date.UTC(2026, 6, day));
    const id = await seedConversation({ ...row, createdAt: at });
    await seedMessage(id, at);
    return id;
  };

  const ids = (rows: { id: string }[]) => rows.map((row) => row.id);

  it('lists both kinds in one order, and resumes the newest of either', async () => {
    const { userId, imagoPageId } = await personWithImago();
    const oldest = await chat({ userId, type: 'page', contextId: imagoPageId }, 1);
    const middle = await chat({ userId, type: 'global' }, 2);
    const newest = await chat({ userId, type: 'page', contextId: imagoPageId }, 3);

    const { conversations: listed } = await globalConversationRepository.listConversationsPaginated(userId);
    expect(ids(listed)).toEqual([newest, middle, oldest]);
    expect(ids(await globalConversationRepository.listConversations(userId))).toEqual([newest, middle, oldest]);
    expect(await globalConversationRepository.getActiveGlobalConversation(userId)).toEqual(listed[0]);
    expect(listed[0].lastMessageAt).toEqual(new Date(Date.UTC(2026, 6, 3)));
  });

  it('leaves out every other chat', async () => {
    const me = await personWithImago();
    const other = await personWithImago();
    const agentPage = await factories.createPage(me.driveId, { type: 'AI_CHAT', title: 'My Agent' });
    const mine = await chat({ userId: me.userId, type: 'page', contextId: me.imagoPageId }, 1);
    // Newer than mine, so any of them would be resumed too.
    await chat({ userId: me.userId, type: 'page', contextId: agentPage.id }, 2);
    await chat({ userId: me.userId, type: 'page', contextId: other.imagoPageId }, 3);
    await chat({ userId: me.userId, type: 'client', contextId: me.imagoPageId }, 4);
    await chat({ userId: other.userId, type: 'page', contextId: me.imagoPageId }, 5);
    await chat({ userId: other.userId, type: 'page', contextId: other.imagoPageId }, 6);

    expect(ids((await globalConversationRepository.listConversationsPaginated(me.userId)).conversations)).toEqual([mine]);
    expect((await globalConversationRepository.getActiveGlobalConversation(me.userId))?.id).toBe(mine);
  });

  it.each([1, 2, 3])('returns each chat once when chats change kind after page %i', async (changeAfter) => {
    const { userId, imagoPageId } = await personWithImago();
    const newestFirstIds: string[] = [];
    for (let day = 1; day <= 8; day++) {
      const kind = day % 3 === 0 ? { type: 'page' as const, contextId: imagoPageId } : { type: 'global' as const };
      newestFirstIds.unshift(await chat({ userId, ...kind }, day));
    }

    const seen: string[] = [];
    let cursor: string | undefined;
    for (let page = 1; page <= 4; page++) {
      const result = await globalConversationRepository.listConversationsPaginated(userId, { limit: 2, cursor });
      seen.push(...ids(result.conversations));
      cursor = result.pagination.nextCursor ?? undefined;
      if (page === changeAfter) {
        await db.update(conversations).set({ type: 'page', contextId: imagoPageId }).where(eq(conversations.userId, userId));
      }
    }

    expect(seen).toEqual(newestFirstIds);
    expect(cursor).toBeUndefined();
  });
});
