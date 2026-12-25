/**
 * startOnboarding / getOnboardingState against real Postgres: which conversation may
 * be a person's first, and that two tabs starting at once agree on one.
 *
 * As in drive-setup-race.integration.test.ts, each racing side has its own connection
 * and the loser is observed waiting on the row lock, so the race cannot pass merely
 * because the two calls did not overlap.
 *
 * Requires DATABASE_URL → a migrated Postgres. Fails loudly without one
 * (ALLOW_SKIP_DB_TESTS=1 opts out).
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { Pool } from 'pg';
import { drizzle } from 'drizzle-orm/node-postgres';
import { createId } from '@paralleldrive/cuid2';
import { db } from '@pagespace/db/db';
import { eq, inArray, sql } from '@pagespace/db/operators';
import { schema } from '@pagespace/db/schema';
import { users } from '@pagespace/db/schema/auth';
import { conversationMoves } from '@pagespace/db/schema/conversation-moves';
import { conversations } from '@pagespace/db/schema/conversations';
import { drives, pages } from '@pagespace/db/schema/core';
import { userBuiltinAgents } from '@pagespace/db/schema/user-builtin-agents';
import { factories } from '@pagespace/db/test/factories';
import { requireDb } from '@pagespace/db/test/require-db';
import { deleteDrives } from '@pagespace/db/test/cleanup';
import { getOnboardingState, markOnboardingComplete, startOnboarding } from '../onboarding-state';

let dbAvailable = false;
const userIds: string[] = [];
const pools: Pool[] = [];

interface Person { userId: string; imagoPageId: string; otherAgentPageId: string }

async function person(): Promise<Person> {
  // The factory makes people who have already onboarded.
  const user = await factories.createUser({ onboardingCompletedAt: null });
  userIds.push(user.id);
  const drive = await factories.createDrive(user.id);
  const imago = await factories.createPage(drive.id, { title: 'Imago', type: 'AI_CHAT' });
  const other = await factories.createPage(drive.id, { title: 'Other', type: 'AI_CHAT' });
  await db.insert(userBuiltinAgents).values({ userId: user.id, key: 'imago', pageId: imago.id });
  return { userId: user.id, imagoPageId: imago.id, otherAgentPageId: other.id };
}

async function conversation(userId: string, over: Partial<typeof conversations.$inferInsert>): Promise<string> {
  const id = createId();
  await db.insert(conversations).values({ id, userId, type: 'page', isActive: true, ...over });
  return id;
}

const recorded = async (userId: string) =>
  (await db.select({ id: users.onboardingConversationId }).from(users).where(eq(users.id, userId)))[0].id;

describe('starting onboarding (Postgres)', () => {
  let me: Person;

  beforeAll(async () => {
    try {
      await db.select().from(users).limit(1);
      dbAvailable = true;
    } catch (error) {
      requireDb('onboarding-start.integration.test.ts', error);
    }
  });

  beforeEach(async () => {
    if (dbAvailable) me = await person();
  });

  afterAll(async () => {
    await Promise.all(pools.map((pool) => pool.end().catch(() => undefined)));
    if (userIds.length === 0) return;
    await deleteDrives(inArray(drives.ownerId, userIds));
    await db.delete(users).where(inArray(users.id, userIds));
  });

  it('given their own conversation with their own Imago, should record it as started, not finished', async () => {
    if (!dbAvailable) return;
    const id = await conversation(me.userId, { contextId: me.imagoPageId });
    expect(await startOnboarding(me.userId, id)).toEqual({ status: 'started', conversationId: id });
    expect(await getOnboardingState(me.userId)).toEqual({ completed: false, conversationId: id });
  });

  it('given a second start, should answer with the first conversation and keep it', async () => {
    if (!dbAvailable) return;
    const first = await conversation(me.userId, { contextId: me.imagoPageId });
    const second = await conversation(me.userId, { contextId: me.imagoPageId });
    await startOnboarding(me.userId, first);
    expect(await startOnboarding(me.userId, second)).toEqual({ status: 'started', conversationId: first });
    expect(await recorded(me.userId)).toBe(first);
  });

  it('given a conversation that is not theirs with their own Imago, should refuse and record nothing', async () => {
    if (!dbAvailable) return;
    const them = await person();
    const ineligible = {
      'does not exist': createId(),
      'with another agent': await conversation(me.userId, { contextId: me.otherAgentPageId }),
      'a global one': await conversation(me.userId, { type: 'global', contextId: null }),
      'deleted': await conversation(me.userId, { contextId: me.imagoPageId, isActive: false }),
      "someone else's": await conversation(them.userId, { contextId: them.imagoPageId }),
      "theirs, with someone else's Imago": await conversation(me.userId, { contextId: them.imagoPageId }),
      "someone else's, with their Imago": await conversation(them.userId, { contextId: me.imagoPageId }),
    };
    for (const [why, id] of Object.entries(ineligible)) {
      expect(await startOnboarding(me.userId, id), why).toEqual({ status: 'not_eligible' });
    }
    expect(await recorded(me.userId)).toBeNull();
  });

  it('given an older chat that was moved to their Imago, should not take it for a first conversation', async () => {
    if (!dbAvailable) return;
    const moved = await conversation(me.userId, { contextId: me.imagoPageId });
    await db.insert(conversationMoves).values({
      conversationId: moved, userId: me.userId, targetPageId: me.imagoPageId, previousIsShared: false, runId: 'run',
    });
    expect(await startOnboarding(me.userId, moved)).toEqual({ status: 'not_eligible' });
    expect(await getOnboardingState(me.userId)).toEqual({ completed: false, conversationId: null });
    const first = await conversation(me.userId, { contextId: me.imagoPageId });
    expect(await startOnboarding(me.userId, first)).toEqual({ status: 'started', conversationId: first });
  });

  it('given onboarding already finished or skipped, should refuse and record nothing', async () => {
    if (!dbAvailable) return;
    const id = await conversation(me.userId, { contextId: me.imagoPageId });
    await markOnboardingComplete(me.userId);
    expect(await startOnboarding(me.userId, id)).toEqual({ status: 'already_completed' });
    expect(await recorded(me.userId)).toBeNull();
  });

  it('given the recorded conversation was deleted, should stop offering it and let a new one replace it', async () => {
    if (!dbAvailable) return;
    const first = await conversation(me.userId, { contextId: me.imagoPageId });
    await startOnboarding(me.userId, first);
    await db.update(conversations).set({ isActive: false }).where(eq(conversations.id, first));
    expect(await getOnboardingState(me.userId)).toEqual({ completed: false, conversationId: null });

    const second = await conversation(me.userId, { contextId: me.imagoPageId });
    expect(await startOnboarding(me.userId, second)).toEqual({ status: 'started', conversationId: second });
  });

  it("given Imago's page in the trash, should not start there", async () => {
    if (!dbAvailable) return;
    const id = await conversation(me.userId, { contextId: me.imagoPageId });
    await db.update(pages).set({ isTrashed: true }).where(eq(pages.id, me.imagoPageId));
    expect(await startOnboarding(me.userId, id)).toEqual({ status: 'not_eligible' });
  });

  it('given two tabs starting at once, should give both the same conversation', async () => {
    if (!dbAvailable) return;
    const a = await conversation(me.userId, { contextId: me.imagoPageId });
    const b = await conversation(me.userId, { contextId: me.imagoPageId });

    // Hold the user row until BOTH starts are waiting on it, so they truly overlap.
    const pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 1 });
    pools.push(pool);
    let release: () => void = () => undefined;
    const released = new Promise<void>((resolve) => { release = resolve; });
    let announce: () => void = () => undefined;
    const held = new Promise<void>((resolve) => { announce = resolve; });
    const holding = drizzle(pool, { schema }).transaction(async (tx) => {
      await tx.execute(sql`SELECT 1 FROM users WHERE id = ${me.userId} FOR UPDATE`);
      announce();
      await released;
    });
    await held;

    const starts = Promise.all([startOnboarding(me.userId, a), startOnboarding(me.userId, b)]);
    let waiting = 0;
    for (let attempt = 0; attempt < 150 && waiting < 2; attempt++) {
      const rows = await db.execute(sql`
        SELECT 1 FROM pg_stat_activity
        WHERE wait_event_type = 'Lock' AND query ILIKE '%onboardingConversationId%for update%'
      `);
      waiting = rows.rows.length;
      if (waiting < 2) await new Promise((resolve) => setTimeout(resolve, 20));
    }
    release();
    await holding;
    const [first, second] = await starts;

    expect(waiting).toBe(2);
    expect(first.status).toBe('started');
    expect(second).toEqual(first);
    expect([a, b]).toContain(await recorded(me.userId));
    expect(first).toEqual({ status: 'started', conversationId: await recorded(me.userId) });
  });
});
