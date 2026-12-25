// @vitest-environment node
/**
 * A person's assistant is one agent in both kinds of chat: the account-wide kind, whose rows name no page, and a chat on
 * their own Imago page. Requires DATABASE_URL → a migrated Postgres.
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

interface Person { userId: string; homeId: string; imagoPageId: string; agentPageId: string; globalChat: string; pageChat: string; agentChat: string }

const userIds: string[] = [];
let ada: Person;
let ben: Person;

async function person(): Promise<Person> {
  const userId = (await factories.createUser()).id;
  userIds.push(userId);
  const homeId = (await factories.createDrive(userId, { kind: 'HOME', name: 'Home', slug: 'home' })).id;
  const imagoPageId = (await provisionImagoAgents(userId)).agents.imago;
  const agentPageId = (await factories.createPage(homeId, { type: 'AI_CHAT', title: 'Planner' })).id;
  const [globalChat, pageChat, agentChat] = [createId(), createId(), createId()];
  await db.insert(conversations).values([
    { id: globalChat, userId, type: 'global' },
    { id: pageChat, userId, type: 'page', contextId: imagoPageId },
    { id: agentChat, userId, type: 'page', contextId: agentPageId },
  ]);
  return { userId, homeId, imagoPageId, agentPageId, globalChat, pageChat, agentChat };
}

type Kind = 'global' | 'page' | 'agent';
const agentOf = (who: Person, kind: Kind) => ({ global: null, page: who.imagoPageId, agent: who.agentPageId })[kind];
const chatOf = (who: Person, kind: Kind) => ({ global: who.globalChat, page: who.pageChat, agent: who.agentChat })[kind];

const schedule = (who: Person, kind: Kind) => createWakeup({
  userId: who.userId, agentPageId: agentOf(who, kind), conversationId: chatOf(who, kind), driveId: null, prompt: kind, delaySeconds: 3600,
});
async function scheduled(who: Person, kind: Kind): Promise<string> {
  const made = await schedule(who, kind);
  if (!made.ok) throw new Error(made.refusal);
  return made.value.id;
}
const fill = (who: Person, count: number) => db.insert(agentWakeups).values(Array.from({ length: count }, (_, i) => ({
  userId: who.userId, agentPageId: i % 2 ? null : who.imagoPageId, conversationId: i % 2 ? who.globalChat : who.pageChat,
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
    for (const kind of ['global', 'page', 'agent'] as const) await scheduled(ada, kind);
    await scheduled(ben, 'page');
    expect(await prompts(ada, 'global')).toEqual(['global', 'page']);
    expect(await prompts(ada, 'page')).toEqual(['global', 'page']);
    expect(await prompts(ada, 'agent')).toEqual(['agent']);
    // Asking about Ben's page as Ada finds nothing of Ben's, and nothing of Ada's assistant either.
    expect(await listWakeups({ userId: ada.userId, agentPageId: ben.imagoPageId })).toEqual([]);
  });

  it.each([['global', 'page'], ['page', 'global']] as const)('a turn in a %s chat cancels a wakeup made in a %s chat', async (from, made) => {
    const wakeupId = await scheduled(ada, made);
    const cancel = (who: Person, kind: Kind) => cancelWakeup({ userId: who.userId, wakeupId, agentPageId: agentOf(who, kind) });
    expect(await cancel(ada, 'agent')).toEqual({ cancelled: false, reason: 'not_found' });
    expect(await cancel(ben, from)).toEqual({ cancelled: false, reason: 'not_found' });
    expect(await cancel(ada, from)).toMatchObject({ cancelled: true });
  });

  it('counts both kinds against one limit, and leaves the other agents theirs', async () => {
    await fill(ada, WAKEUP_LIMITS.maxPendingPerAgent);
    expect((await schedule(ada, 'global')).ok).toBe(false);
    expect((await schedule(ada, 'page')).ok).toBe(false);
    expect((await schedule(ada, 'agent')).ok).toBe(true);
    expect((await schedule(ben, 'page')).ok).toBe(true);
  });

  it('gives the last place to one of two made at once, one of each kind', async () => {
    await fill(ada, WAKEUP_LIMITS.maxPendingPerAgent - 1);
    const made = await Promise.all((['global', 'page', 'global', 'page'] as const).map((kind) => schedule(ada, kind)));
    expect(made.filter(({ ok }) => ok)).toHaveLength(1);
  });

  it.each(['global', 'page'] as const)('one made in a %s chat waits for one still being made, and counts it', async (kind) => {
    await fill(ada, WAKEUP_LIMITS.maxPendingPerAgent - 1);
    let waiting!: ReturnType<typeof schedule>;
    await db.transaction(async (tx) => {
      const other = await ownedAgent(ada.userId, agentOf(ada, kind === 'global' ? 'page' : 'global'), tx);
      await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`agent_wakeups:${ada.userId}:${other.key}`}))`);
      waiting = schedule(ada, kind);
      await new Promise((resolve) => setTimeout(resolve, 200));
      await tx.insert(agentWakeups).values({
        userId: ada.userId, conversationId: ada.globalChat, kind: 'at', prompt: 'last place',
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

  it.each([['global', 'page'], ['page', 'global'], ['global', 'global'], ['page', 'page']] as const)(
    'does not wake a watch from a %s chat when it was made in a %s chat', async (watching, changing) => {
      const doc = (await factories.createPage(ada.homeId, { type: 'DOCUMENT' })).id;
      await watches(ada, watching, doc);
      // A second chat of that kind, so that the same-conversation rule does not answer for it.
      const other = createId();
      await db.insert(conversations).values({ id: other, userId: ada.userId, type: changing, contextId: agentOf(ada, changing) });
      expect(await changedIn(other, ada.userId, doc)).toBe(0);
    });

  it.each(['global', 'page'] as const)("wakes a watch from a %s chat for another agent, and for another person's assistant", async (watching) => {
    const doc = (await factories.createPage(ada.homeId, { type: 'DOCUMENT' })).id;
    await watches(ada, watching, doc);
    expect(await changedIn(ada.agentChat, ada.userId, doc)).toBe(1);
    expect(await changedIn(ben.pageChat, ben.userId, doc)).toBe(1);
    expect(await changedIn(ben.globalChat, ben.userId, doc)).toBe(1);
  });

  it("wakes another agent's watch", async () => {
    const doc = (await factories.createPage(ada.homeId, { type: 'DOCUMENT' })).id;
    await watches(ada, 'agent', doc);
    expect(await changedIn(ada.pageChat, ada.userId, doc)).toBe(1);
    expect(await changedIn(ada.globalChat, ada.userId, doc)).toBe(1);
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

  it('goes to the Imago page its chat is on, and to no page for a global chat', async () => {
    expect(await deliver(ada.pageChat)).toEqual({ pages: [ada.imagoPageId], status: 'fired' });
    expect(await deliver(ada.globalChat)).toEqual({ pages: [null], status: 'fired' });
  });

  it('is checked like one that names the page', async () => {
    expect(await deliver(ada.pageChat, { canViewAgent: async ({ agentPageId }) => agentPageId !== ada.imagoPageId })).toEqual({ pages: [], status: 'failed' });
    await db.update(pages).set({ isTrashed: true }).where(eq(pages.id, ada.imagoPageId));
    expect(await deliver(ada.pageChat)).toEqual({ pages: [], status: 'failed' });
  });

  it('goes nowhere for a chat on another page', async () => {
    expect(await deliver(ada.agentChat)).toEqual({ pages: [], status: 'failed' });
  });
});
