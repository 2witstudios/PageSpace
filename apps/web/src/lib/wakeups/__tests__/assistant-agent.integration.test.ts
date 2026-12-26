// @vitest-environment node
/**
 * A person's assistant is one agent, in the wakeups that name its page and in those saved before, which name none. Requires DATABASE_URL → a migrated Postgres.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createId } from '@paralleldrive/cuid2';
import { db } from '@pagespace/db/db';
import { eq, inArray, sql } from '@pagespace/db/operators';
import { agentWakeups } from '@pagespace/db/schema/agent-wakeups';
import { users } from '@pagespace/db/schema/auth';
import { conversations } from '@pagespace/db/schema/conversations';
import { drives, pages } from '@pagespace/db/schema/core';
import { factories } from '@pagespace/db/test/factories';
import { deleteDrives } from '@pagespace/db/test/cleanup';
import { provisionImagoAgents } from '@pagespace/lib/agents/provision-imago-agents';
import type { WorkflowTriggerEvent } from '@pagespace/lib/monitoring/activity-logger';
import { ensureTestDb } from '@/test/ensure-test-db';
import { ownedAgent } from '../assistant-agent';
import { cancelWakeup, createWakeup, createWatch, listWakeups } from '../wakeup-service';
import { matchActivityToWatches } from '../watch-matcher';
import { defaultWakeupDeliveryDeps, deliverDueWakeupsStep, type WakeupDeliveryDeps } from '../wakeup-engine';
import type { WakeupDispatchInput } from '../wakeup-dispatch';
import { WAKEUP_LIMITS } from '../wakeup-policy';

interface Person { userId: string; homeId: string; imagoPageId: string; agentPageId: string; unnamedChat: string; pageChat: string; agentChat: string }

const userIds: string[] = [];
let ada: Person;
let ben: Person;

async function person(): Promise<Person> {
  const userId = (await factories.createUser()).id;
  userIds.push(userId);
  const homeId = (await factories.createDrive(userId, { kind: 'HOME', name: 'Home', slug: 'home' })).id;
  const imagoPageId = (await provisionImagoAgents(userId)).agents.imago;
  const agentPageId = (await factories.createPage(homeId, { type: 'AI_CHAT', title: 'Planner' })).id;
  const [unnamedChat, pageChat, agentChat] = [createId(), createId(), createId()];
  await db.insert(conversations).values([
    { id: unnamedChat, userId, type: 'page', contextId: imagoPageId },
    { id: pageChat, userId, type: 'page', contextId: imagoPageId },
    { id: agentChat, userId, type: 'page', contextId: agentPageId },
  ]);
  return { userId, homeId, imagoPageId, agentPageId, unnamedChat, pageChat, agentChat };
}

type Kind = 'unnamed' | 'page' | 'agent';
const agentOf = (who: Person, kind: Kind) => ({ unnamed: null, page: who.imagoPageId, agent: who.agentPageId })[kind];
const chatOf = (who: Person, kind: Kind) => ({ unnamed: who.unnamedChat, page: who.pageChat, agent: who.agentChat })[kind];

const schedule = (who: Person, kind: Kind) => createWakeup({
  userId: who.userId, agentPageId: agentOf(who, kind), conversationId: chatOf(who, kind), driveId: null, prompt: kind, delaySeconds: 3600,
});
async function scheduled(who: Person, kind: Kind): Promise<string> {
  const made = await schedule(who, kind);
  if (!made.ok) throw new Error(made.refusal);
  return made.value.id;
}
const fill = (who: Person, count: number) => db.insert(agentWakeups).values(Array.from({ length: count }, (_, i) => ({
  userId: who.userId, agentPageId: i % 2 ? null : who.imagoPageId, conversationId: i % 2 ? who.unnamedChat : who.pageChat,
  kind: 'at' as const, prompt: 'x', fireAt: new Date(Date.now() + 86_400_000), expiresAt: new Date(Date.now() + 2 * 86_400_000),
})));
const prompts = async (who: Person, kind: Kind) =>
  (await listWakeups({ userId: who.userId, agentPageId: agentOf(who, kind) })).map((item) => item.prompt).sort();

beforeAll(ensureTestDb);
beforeEach(async () => { [ada, ben] = [await person(), await person()]; });
afterEach(async () => {
  await db.delete(conversations).where(inArray(conversations.userId, userIds));
  await deleteDrives(inArray(drives.ownerId, userIds));
  await db.delete(users).where(inArray(users.id, userIds.splice(0)));
});

describe('one list, one limit', () => {
  it('lists both kinds from either, and never another agent or another person', async () => {
    for (const kind of ['unnamed', 'page', 'agent'] as const) await scheduled(ada, kind);
    await scheduled(ben, 'page');
    expect(await prompts(ada, 'unnamed')).toEqual(['page', 'unnamed']);
    expect(await prompts(ada, 'page')).toEqual(['page', 'unnamed']);
    expect(await prompts(ada, 'agent')).toEqual(['agent']);
    // Asking about Ben's page as Ada finds nothing of Ben's, and nothing of Ada's assistant either.
    expect(await listWakeups({ userId: ada.userId, agentPageId: ben.imagoPageId })).toEqual([]);
  });

  it.each([['unnamed', 'page'], ['page', 'unnamed']] as const)('a turn as %s cancels a wakeup made as %s', async (from, made) => {
    const wakeupId = await scheduled(ada, made);
    const cancel = (who: Person, kind: Kind) => cancelWakeup({ userId: who.userId, wakeupId, agentPageId: agentOf(who, kind) });
    expect(await cancel(ada, 'agent')).toEqual({ cancelled: false, reason: 'not_found' });
    expect(await cancel(ben, from)).toEqual({ cancelled: false, reason: 'not_found' });
    expect(await cancel(ada, from)).toMatchObject({ cancelled: true });
  });

  it('counts both kinds against one limit, and leaves the other agents theirs', async () => {
    await fill(ada, WAKEUP_LIMITS.maxPendingPerAgent);
    expect((await schedule(ada, 'unnamed')).ok).toBe(false);
    expect((await schedule(ada, 'page')).ok).toBe(false);
    expect((await schedule(ada, 'agent')).ok).toBe(true);
    expect((await schedule(ben, 'page')).ok).toBe(true);
  });

  it('gives the last place to one of two made at once, one of each kind', async () => {
    await fill(ada, WAKEUP_LIMITS.maxPendingPerAgent - 1);
    const made = await Promise.all((['unnamed', 'page', 'unnamed', 'page'] as const).map((kind) => schedule(ada, kind)));
    expect(made.filter(({ ok }) => ok)).toHaveLength(1);
  });

  it.each(['unnamed', 'page'] as const)('one made in a chat (%s) waits for one still being made, and counts it', async (kind) => {
    await fill(ada, WAKEUP_LIMITS.maxPendingPerAgent - 1);
    let waiting!: ReturnType<typeof schedule>;
    await db.transaction(async (tx) => {
      const other = await ownedAgent(ada.userId, agentOf(ada, kind === 'unnamed' ? 'page' : 'unnamed'), tx);
      await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`agent_wakeups:${ada.userId}:${other.key}`}))`);
      waiting = schedule(ada, kind);
      await new Promise((resolve) => setTimeout(resolve, 200));
      await tx.insert(agentWakeups).values({
        userId: ada.userId, conversationId: ada.unnamedChat, kind: 'at', prompt: 'last place',
        fireAt: new Date(Date.now() + 3_600_000), expiresAt: new Date(Date.now() + 86_400_000),
      });
    });
    expect((await waiting).ok).toBe(false);
  });
});

describe("a change the assistant made itself", () => {
  const watches = async (who: Person, kind: Kind, pageId: string) => {
    const made = await createWatch({
      userId: who.userId, agentPageId: agentOf(who, kind), conversationId: chatOf(who, kind), driveId: ada.homeId,
      prompt: 'x', watch: { pageIds: [pageId], targetTitles: [] }, expiresAt: new Date(Date.now() + 86_400_000),
    });
    if (!made.ok) throw new Error(made.refusal);
  };
  const changedIn = (conversationId: string, userId: string, pageId: string) => matchActivityToWatches({
    operation: 'update', resourceType: 'page', resourceId: pageId, resourceTitle: 'Doc', pageId, driveId: ada.homeId, userId,
    isAiGenerated: true, aiConversationId: conversationId,
  } as unknown as WorkflowTriggerEvent, { ownerCanView: async () => true });

  it.each([['unnamed', 'page'], ['page', 'unnamed'], ['unnamed', 'unnamed'], ['page', 'page']] as const)(
    'does not wake a watch from a chat (%s) when it was made in a chat (%s)', async (watching, changing) => {
      const doc = (await factories.createPage(ada.homeId, { type: 'DOCUMENT' })).id;
      await watches(ada, watching, doc);
      // A second chat of that kind, so that the same-conversation rule does not answer for it.
      const other = createId();
      await db.insert(conversations).values({ id: other, userId: ada.userId, type: 'page', contextId: agentOf(ada, changing) ?? ada.imagoPageId });
      expect(await changedIn(other, ada.userId, doc)).toBe(0);
    });

  it.each(['unnamed', 'page'] as const)("wakes a watch from a chat (%s) for another agent, and for another person's assistant", async (watching) => {
    const doc = (await factories.createPage(ada.homeId, { type: 'DOCUMENT' })).id;
    await watches(ada, watching, doc);
    expect(await changedIn(ada.agentChat, ada.userId, doc)).toBe(1);
    expect(await changedIn(ben.pageChat, ben.userId, doc)).toBe(1);
    expect(await changedIn(ben.unnamedChat, ben.userId, doc)).toBe(1);
  });

  it("wakes another agent's watch", async () => {
    const doc = (await factories.createPage(ada.homeId, { type: 'DOCUMENT' })).id;
    await watches(ada, 'agent', doc);
    expect(await changedIn(ada.pageChat, ada.userId, doc)).toBe(1);
    expect(await changedIn(ada.unnamedChat, ada.userId, doc)).toBe(1);
  });
});

describe('delivering a wakeup that names no page', () => {
  async function deliver(conversationId: string, over: Partial<WakeupDeliveryDeps> = {}) {
    const [{ id }] = await db.insert(agentWakeups).values({
      userId: ada.userId, agentPageId: null, conversationId, kind: 'at', prompt: 'x',
      fireAt: new Date(Date.now() - 1000), expiresAt: new Date(Date.now() + 86_400_000),
    }).returning();
    const sent: WakeupDispatchInput[] = [];
    await deliverDueWakeupsStep({
      ...defaultWakeupDeliveryDeps, scopeIds: [conversationId], dispatch: async (input) => { sent.push(input); return { ok: true }; }, ...over,
    }).run(new Date());
    const [row] = await db.select().from(agentWakeups).where(eq(agentWakeups.id, id));
    return { pages: sent.map((input) => input.agentPageId), status: row.status };
  }

  it('goes to the page its chat is on, the Imago page or another', async () => {
    expect(await deliver(ada.pageChat)).toEqual({ pages: [ada.imagoPageId], status: 'fired' });
    expect(await deliver(ada.agentChat)).toEqual({ pages: [ada.agentPageId], status: 'fired' });
  });

  describe('while its chat is on no page', () => {
    const MINUTE = 60_000;
    const DAY = 24 * 60 * MINUTE;
    const start = new Date();
    const later = (ms: number) => new Date(start.getTime() + ms);
    let chat: string;

    beforeEach(async () => {
      chat = createId();
      await db.insert(conversations).values({ id: chat, userId: ada.userId, type: 'client', contextId: ada.homeId });
    });

    const change = { at: start.toISOString(), actor: 'Ben', operation: 'update', pageId: null, title: 'Doc' };
    const saved = async (kind: 'at' | 'watch') => {
      const [{ id }] = await db.insert(agentWakeups).values({
        userId: ada.userId, agentPageId: null, conversationId: chat, kind, prompt: 'x', fireAt: start,
        expiresAt: later(kind === 'at' ? DAY : 30 * DAY), ...(kind === 'watch' ? { watch: {}, pendingChanges: [change] } : {}),
      }).returning();
      return id;
    };
    const sent: WakeupDispatchInput[] = [];
    beforeEach(() => { sent.length = 0; });
    const tick = (now: Date) => deliverDueWakeupsStep({
      ...defaultWakeupDeliveryDeps, scopeIds: [chat], dispatch: async (input) => { sent.push(input); return { ok: true }; },
    }).run(now);
    const stored = async (id: string) => (await db.select().from(agentWakeups).where(eq(agentWakeups.id, id)))[0];

    it.each(['at', 'watch'] as const)('is held (%s), uses up no attempt and no fire, and is delivered once the chat is on a page', async (kind) => {
      const id = await saved(kind);
      const tries = WAKEUP_LIMITS.maxDeliveryAttempts + 2;
      for (let i = 0; i < tries; i += 1) expect(await tick(later(i * 10 * MINUTE))).toMatchObject({ claimed: 1, retrying: 1 });
      expect(await stored(id)).toMatchObject({
        status: 'pending', attempts: 0, fireCount: 0, windowFireCount: 0, inflightChanges: kind === 'watch' ? [change] : [],
      });

      await db.update(conversations).set({ type: 'page', contextId: ada.imagoPageId }).where(eq(conversations.id, chat));
      expect(await tick(later(tries * 10 * MINUTE))).toMatchObject({ delivered: 1 });
      expect(sent.map((input) => input.agentPageId)).toEqual([ada.imagoPageId]);
      if (kind === 'watch') expect(JSON.stringify(sent[0].turn)).toContain('Doc');
      expect((await stored(id)).status).toBe(kind === 'at' ? 'fired' : 'pending');
    });

    it.each(['at', 'watch'] as const)('fails after a day (%s), and keeps the reason', async (kind) => {
      const id = await saved(kind);
      await tick(start);
      expect(await tick(later(DAY - 5 * MINUTE))).toMatchObject({ failed: 1 });
      const row = await stored(id);
      expect(row.status).toBe('failed');
      expect(row.error).toContain('has no agent any more');
      expect(sent).toEqual([]);
    });

    it('a watch is held for a day after its newest waiting change, and then reports both bursts', async () => {
      const id = await saved('watch');
      await tick(start);
      const newer = { ...change, at: later(20 * 60 * MINUTE).toISOString(), title: 'Newer' };
      await db.update(agentWakeups).set({ pendingChanges: [newer] }).where(eq(agentWakeups.id, id));

      expect(await tick(later(DAY + 60 * MINUTE))).toMatchObject({ retrying: 1 });
      expect(await stored(id)).toMatchObject({ status: 'pending', inflightChanges: [change], pendingChanges: [newer] });

      await db.update(conversations).set({ type: 'page', contextId: ada.imagoPageId }).where(eq(conversations.id, chat));
      expect(await tick(later(DAY + 120 * MINUTE))).toMatchObject({ delivered: 1 });
      expect(await tick(later(DAY + 180 * MINUTE))).toMatchObject({ delivered: 1 });
      expect(sent.map((input) => JSON.stringify(input.turn).includes('Newer'))).toEqual([false, true]);
    });

    it('a watch fails a day after its newest waiting change', async () => {
      const id = await saved('watch');
      await tick(start);
      await db.update(agentWakeups).set({ pendingChanges: [{ ...change, at: later(20 * 60 * MINUTE).toISOString() }] }).where(eq(agentWakeups.id, id));
      expect(await tick(later(DAY + 20 * 60 * MINUTE - 5 * MINUTE))).toMatchObject({ failed: 1 });
      expect((await stored(id)).status).toBe('failed');
    });

    it('a watch is held for a week at most, however many changes follow', async () => {
      const id = await saved('watch');
      for (let day = 0; day < 7; day += 1) {
        expect(await tick(later(day * DAY))).toMatchObject({ retrying: 1 });
        const next = { ...change, at: later((day + 0.5) * DAY).toISOString() };
        await db.update(agentWakeups).set({ pendingChanges: sql`${agentWakeups.pendingChanges} || ${JSON.stringify([next])}::jsonb` }).where(eq(agentWakeups.id, id));
      }
      expect(await tick(later(7 * DAY - 5 * MINUTE))).toMatchObject({ failed: 1 });
      expect((await stored(id)).status).toBe('failed');
    });

    it.each(['at', 'watch'] as const)('can be cancelled while it is held (%s)', async (kind) => {
      const id = await saved(kind);
      await tick(start);
      expect(await cancelWakeup({ userId: ada.userId, wakeupId: id })).toMatchObject({ cancelled: true });
      expect(await tick(later(20 * MINUTE))).toMatchObject({ claimed: 0 });
      expect((await stored(id)).status).toBe('cancelled');
    });
  });

  it('is checked like one that names the page', async () => {
    expect(await deliver(ada.pageChat, { canViewAgent: async ({ agentPageId }) => agentPageId !== ada.imagoPageId })).toEqual({ pages: [], status: 'failed' });
    await db.update(pages).set({ isTrashed: true }).where(eq(pages.id, ada.imagoPageId));
    expect(await deliver(ada.pageChat)).toEqual({ pages: [], status: 'failed' });
  });
});
