/**
 * The Imago page's chats when the page is replaced, and which pages stay — REAL Postgres, the real provisioner.
 *
 * Requires DATABASE_URL → a migrated Postgres. FAILS LOUDLY when none is reachable.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createId } from '@paralleldrive/cuid2';
import { db } from '@pagespace/db/db';
import { eq, inArray } from '@pagespace/db/operators';
import { agentMessageDeliveries } from '@pagespace/db/schema/agent-messages';
import { agentWakeups } from '@pagespace/db/schema/agent-wakeups';
import { conversationCompactions } from '@pagespace/db/schema/ai-compaction';
import { users } from '@pagespace/db/schema/auth';
import { conversations, messages } from '@pagespace/db/schema/conversations';
import { drives, pages } from '@pagespace/db/schema/core';
import { userBuiltinAgents } from '@pagespace/db/schema/user-builtin-agents';
import { factories } from '@pagespace/db/test/factories';
import { requireDb } from '@pagespace/db/test/require-db';
import { accountRepository } from '../../repositories/account-repository';
import { findBuiltinImagoPages, findImagoPagesToKeep, wouldTakeImagoOutOfHome } from '../imago-page-care';
import { provisionImagoAgents } from '../provision-imago-agents';

let dbAvailable = false;
const userIds: string[] = [];
const LONG_AGO = new Date('2026-01-02T03:04:05Z');

async function person() {
  const user = await factories.createUser();
  userIds.push(user.id);
  const home = await factories.createDrive(user.id, { kind: 'HOME', name: 'Home', slug: 'home' });
  const imago = (await provisionImagoAgents(user.id)).agents.imago;
  return { userId: user.id, homeId: home.id, imago };
}

/** A chat with a message, a summary, a wakeup and a delivery. */
async function fullChat(userId: string, pageId: string, driveId: string, over: Partial<typeof conversations.$inferInsert> = {}) {
  const id = createId();
  await db.insert(conversations).values({
    id, userId, type: 'page', contextId: pageId, lastMessageAt: LONG_AGO, createdAt: LONG_AGO, updatedAt: LONG_AGO, ...over,
  });
  await db.insert(messages).values({ conversationId: id, userId, role: 'user', content: 'Hello' });
  await db.insert(conversationCompactions).values({ conversationId: id, source: 'page', pageId, summary: 'So far' });
  await db.insert(agentWakeups).values({ userId, agentPageId: pageId, conversationId: id, driveId, kind: 'at', prompt: 'Look again', fireAt: LONG_AGO });
  await db.insert(agentMessageDeliveries).values({
    userId, agentPageId: pageId, driveId, conversationId: id, messageId: createId(), agentName: 'Imago', title: 'T', message: 'M',
    outcome: 'held', reason: 'quiet_hours', localDate: '2026-01-02',
  });
  return id;
}

/** The page each of the chat's rows names. */
async function pagesOf(conversationId: string) {
  const [chat] = await db.select().from(conversations).where(eq(conversations.id, conversationId));
  const [summary] = await db.select().from(conversationCompactions).where(eq(conversationCompactions.conversationId, conversationId));
  const [wakeup] = await db.select().from(agentWakeups).where(eq(agentWakeups.conversationId, conversationId));
  const [delivery] = await db.select().from(agentMessageDeliveries).where(eq(agentMessageDeliveries.conversationId, conversationId));
  return [chat?.type === 'client' ? chat.agentPageId : chat?.contextId, summary?.pageId, wakeup?.agentPageId, delivery?.agentPageId];
}
const allOn = (pageId: string) => [pageId, pageId, pageId, pageId];
const trash = (pageId: string) =>
  db.update(pages).set({ isTrashed: true, trashedAt: LONG_AGO }).where(eq(pages.id, pageId));

beforeAll(async () => {
  try {
    await db.select({ id: pages.id }).from(pages).limit(1);
    dbAvailable = true;
  } catch (error) {
    requireDb('imago-page-care.integration.test.ts', error);
  }
});

afterAll(async () => {
  if (dbAvailable && userIds.length) await db.delete(users).where(inArray(users.id, userIds));
});

describe('replacing the Imago page', () => {
  it('brings its chats, summaries, wakeups and deliveries to the new page, with their dates', async () => {
    if (!dbAvailable) return;
    const { userId, homeId, imago } = await person();
    const chat = await fullChat(userId, imago, homeId);
    const deleted = await fullChat(userId, imago, homeId, { isActive: false });
    const client = await fullChat(userId, imago, homeId, { type: 'client', contextId: homeId, agentPageId: imago });
    await trash(imago);

    const result = await provisionImagoAgents(userId);

    expect(result).toMatchObject({ replacedPageIds: [imago], carriedChats: 3 });
    expect(result.agents.imago).not.toBe(imago);
    for (const id of [chat, deleted, client]) expect(await pagesOf(id)).toEqual(allOn(result.agents.imago));
    const rows = await db.select().from(conversations).where(inArray(conversations.id, [chat, deleted, client]));
    for (const row of rows) expect(row).toMatchObject({ rev: 1, lastMessageAt: LONG_AGO, updatedAt: LONG_AGO, isActive: row.id !== deleted });
    expect(rows.find((row) => row.id === client)?.contextId).toBe(homeId);
    expect(await db.select().from(messages).where(eq(messages.conversationId, chat))).toHaveLength(1);
    expect((await provisionImagoAgents(userId)).carriedChats).toBe(0);
  });

  it('also brings chats left on a page replaced earlier, and leaves every other page alone', async () => {
    if (!dbAvailable) return;
    const { userId, homeId, imago: first } = await person();
    await trash(first);
    const second = (await provisionImagoAgents(userId)).agents.imago;
    // On the first page after it was replaced.
    const left = await fullChat(userId, first, homeId);
    const lookalike = await factories.createPage(homeId, { title: 'Imago', type: 'AI_CHAT', isTrashed: true, trashedAt: LONG_AGO, userScopedAccess: true, createdBy: userId });
    const own = await fullChat(userId, lookalike.id, homeId);
    const global = createId();
    await db.insert(conversations).values({ id: global, userId, type: 'global' });

    expect(await provisionImagoAgents(userId)).toMatchObject({ created: [], carriedChats: 1 });
    expect(await pagesOf(left)).toEqual(allOn(second));
    expect(await pagesOf(own)).toEqual(allOn(lookalike.id));
    expect((await pagesOf(global))[0]).toBeNull();
  });

  it('puts right what a turn running during the replacement wrote for the old page', async () => {
    if (!dbAvailable) return;
    const { userId, homeId, imago } = await person();
    const page = await fullChat(userId, imago, homeId);
    const client = await fullChat(userId, imago, homeId, { type: 'client', contextId: homeId, agentPageId: imago });
    const other = await factories.createPage(homeId, { title: 'Agent', type: 'AI_CHAT' });
    const elsewhere = await fullChat(userId, other.id, homeId);
    await trash(imago);
    const current = (await provisionImagoAgents(userId)).agents.imago;
    for (const id of [page, client]) {
      await db.update(conversationCompactions).set({ pageId: imago }).where(eq(conversationCompactions.conversationId, id));
      await db.update(agentWakeups).set({ agentPageId: imago }).where(eq(agentWakeups.conversationId, id));
      await db.update(agentMessageDeliveries).set({ agentPageId: imago }).where(eq(agentMessageDeliveries.conversationId, id));
    }

    expect((await provisionImagoAgents(userId)).carriedChats).toBe(0);
    for (const id of [page, client]) expect(await pagesOf(id)).toEqual(allOn(current));
    expect(await pagesOf(elsewhere)).toEqual(allOn(other.id));
  });

  it('runs again once when Postgres stops it for a deadlock, and not for another error', async () => {
    if (!dbAvailable) return;
    const { userId, imago } = await person();
    const failing = (code: string, times: number) => {
      let calls = 0;
      const transaction = (...args: Parameters<typeof db.transaction>) => {
        calls += 1;
        return calls <= times ? Promise.reject(Object.assign(new Error('stopped'), { code })) : db.transaction(...args);
      };
      const client = new Proxy(db, { get: (target, key) => (key === 'transaction' ? transaction : Reflect.get(target, key)) });
      return { client, calls: () => calls };
    };

    expect((await provisionImagoAgents(userId, failing('40P01', 1).client)).agents.imago).toBe(imago);
    for (const [code, times, calls] of [['40P01', 2, 2], ['55P03', 1, 1]] as const) {
      const broken = failing(code, times);
      await expect(provisionImagoAgents(userId, broken.client)).rejects.toThrow('stopped');
      expect(broken.calls()).toBe(calls);
    }
  });

  it("does not bring somebody else's chats on the page", async () => {
    if (!dbAvailable) return;
    const { userId, homeId, imago } = await person();
    const other = await person();
    const theirs = await fullChat(other.userId, imago, homeId);
    await trash(imago);

    expect((await provisionImagoAgents(userId)).carriedChats).toBe(0);
    expect(await pagesOf(theirs)).toEqual(allOn(imago));
  });

  it('leaves a former Imago page that was taken out of the trash with its chats', async () => {
    if (!dbAvailable) return;
    const { userId, homeId, imago } = await person();
    await trash(imago);
    await provisionImagoAgents(userId);
    await db.update(pages).set({ isTrashed: false, trashedAt: null }).where(eq(pages.id, imago));
    const chat = await fullChat(userId, imago, homeId);

    expect((await provisionImagoAgents(userId)).carriedChats).toBe(0);
    expect(await pagesOf(chat)).toEqual(allOn(imago));
  });
});

describe('where the live Imago page is', () => {
  const stored = async (id: string) => (await db.select().from(pages).where(eq(pages.id, id)))[0];

  it('stays, with what is under it, when a retired page above it is trashed', async () => {
    if (!dbAvailable) return;
    const { userId, homeId, imago } = await person();
    const retired = await factories.createPage(homeId, { title: 'Imago Planner', type: 'AI_CHAT' });
    await db.insert(userBuiltinAgents).values({ userId, key: 'imago-planner', pageId: retired.id });
    const middle = await factories.createPage(homeId, { title: 'Folder', type: 'FOLDER', parentId: retired.id });
    await db.update(pages).set({ parentId: middle.id }).where(eq(pages.id, imago));
    const under = await factories.createPage(homeId, { title: 'Notes', parentId: imago });

    const result = await provisionImagoAgents(userId);

    expect(result).toMatchObject({ agents: { imago }, created: [], movedToRootPageIds: [imago] });
    expect(new Set(result.retiredPageIds)).toEqual(new Set([retired.id, middle.id]));
    expect(await stored(imago)).toMatchObject({ isTrashed: false, parentId: null, driveId: homeId });
    expect(await stored(under.id)).toMatchObject({ isTrashed: false, parentId: imago });
  });
});

describe('which pages stay', () => {
  it('keeps the current page, and a replaced one only while it holds chats of its owner', async () => {
    if (!dbAvailable) return;
    const { userId, homeId, imago: first } = await person();
    await trash(first);
    const current = (await provisionImagoAgents(userId)).agents.imago;
    const ordinary = await factories.createPage(homeId, { title: 'Agent', type: 'AI_CHAT' });
    await fullChat(userId, ordinary.id, homeId);
    const retired = await factories.createPage(homeId, { title: 'Imago Planner', type: 'AI_CHAT' });
    await db.insert(userBuiltinAgents).values({ userId, key: 'imago-planner', pageId: retired.id });
    const ids = [first, current, ordinary.id, retired.id];

    expect([...await findBuiltinImagoPages(ids)]).toEqual([current]);
    expect([...await findImagoPagesToKeep(ids)]).toEqual([current]);
    await fullChat(userId, first, homeId);
    expect((await findImagoPagesToKeep(ids))).toEqual(new Set([current, first]));
    await provisionImagoAgents(userId);
    expect([...await findImagoPagesToKeep(ids)]).toEqual([current]);
    expect((await findImagoPagesToKeep([])).size).toBe(0);
  });

  it('lets the page go to its own Home only', async () => {
    if (!dbAvailable) return;
    const me = await person();
    const other = await person();
    const team = await factories.createDrive(me.userId);

    expect(await wouldTakeImagoOutOfHome([me.imago], me.homeId)).toBe(false);
    expect(await wouldTakeImagoOutOfHome([me.imago], team.id)).toBe(true);
    expect(await wouldTakeImagoOutOfHome([me.imago], other.homeId)).toBe(true);
    expect(await wouldTakeImagoOutOfHome([], team.id)).toBe(false);
  });
});

describe('erasing an account', () => {
  it('removes Home, the Imago pages and every chat, with or without the drives deleted first', async () => {
    if (!dbAvailable) return;
    for (const drivesFirst of [true, false]) {
      const { userId, homeId, imago: first } = await person();
      await trash(first);
      const current = (await provisionImagoAgents(userId)).agents.imago;
      const chats = [await fullChat(userId, current, homeId), await fullChat(userId, first, homeId)];

      if (drivesFirst) await accountRepository.checkAndDeleteSoloDrives(userId, async () => undefined);
      await accountRepository.deleteUser(userId);

      expect(await db.select().from(users).where(eq(users.id, userId))).toEqual([]);
      expect(await db.select().from(drives).where(eq(drives.id, homeId))).toEqual([]);
      expect(await db.select().from(pages).where(inArray(pages.id, [first, current]))).toEqual([]);
      expect(await db.select().from(conversations).where(inArray(conversations.id, chats))).toEqual([]);
      expect(await db.select().from(messages).where(inArray(messages.conversationId, chats))).toEqual([]);
      expect(await db.select().from(agentWakeups).where(eq(agentWakeups.userId, userId))).toEqual([]);
    }
  });
});
