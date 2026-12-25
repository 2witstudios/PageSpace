/**
 * The Imago page's chats when the page is replaced, and which pages stay — REAL Postgres, the real provisioner.
 *
 * Requires DATABASE_URL → a migrated Postgres. FAILS LOUDLY when none is reachable.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createId } from '@paralleldrive/cuid2';
import { db } from '@pagespace/db/db';
import { and, eq, inArray } from '@pagespace/db/operators';
import { agentDreams } from '@pagespace/db/schema/agent-dreams';
import { agentMessageDeliveries } from '@pagespace/db/schema/agent-messages';
import { agentWakeups } from '@pagespace/db/schema/agent-wakeups';
import { conversationCompactions } from '@pagespace/db/schema/ai-compaction';
import { users } from '@pagespace/db/schema/auth';
import { conversations, messages } from '@pagespace/db/schema/conversations';
import { drives, pages } from '@pagespace/db/schema/core';
import { driveEnvs } from '@pagespace/db/schema/drive-envs';
import { integrationConnections, integrationProviders, integrationToolGrants } from '@pagespace/db/schema/integrations';
import { driveAgentMembers, driveMembers, pagePermissions } from '@pagespace/db/schema/members';
import { activityLogs } from '@pagespace/db/schema/monitoring';
import { organizations, orgMembers, orgSubscriptions } from '@pagespace/db/schema/organizations';
import { pendingPageInvites } from '@pagespace/db/schema/pending-page-invites';
import { pageShareLinks } from '@pagespace/db/schema/share-links';
import { userBuiltinAgents } from '@pagespace/db/schema/user-builtin-agents';
import { factories } from '@pagespace/db/test/factories';
import { requireDb } from '@pagespace/db/test/require-db';
import { deleteDrives } from '@pagespace/db/test/cleanup';
import type { SessionClaims } from '../../auth/session-service';
import { EnforcedAuthContext } from '../../permissions/enforced-context';
import { redeemPageShareLink, resolveShareToken } from '../../permissions/share-link-service';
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
  if (!dbAvailable || !userIds.length) return;
  await deleteDrives(inArray(drives.ownerId, userIds));
  await db.delete(users).where(inArray(users.id, userIds));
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
  const share = async (pageId: string, createdBy: string) => {
    const token = createId();
    await db.insert(pageShareLinks).values({ pageId, token, permissions: ['VIEW', 'EDIT'], createdBy });
    return token;
  };
  const redeem = (userId: string, token: string) => {
    const claims: SessionClaims = {
      sessionId: 'sess', userId, userRole: 'user', tokenVersion: 1, adminRoleVersion: 0, type: 'user', scopes: ['*'],
      expiresAt: new Date(Date.now() + 3600_000), driveId: undefined,
    };
    return redeemPageShareLink(EnforcedAuthContext.fromSession(claims), token);
  };
  /** Everything a run could change about these pages. */
  const snapshot = async (pageIds: string[]) => ({
    pages: await db.select().from(pages).where(inArray(pages.id, pageIds)).orderBy(pages.id),
    grants: await db.select().from(driveAgentMembers).where(inArray(driveAgentMembers.agentPageId, pageIds)).orderBy(driveAgentMembers.id),
    chats: await db.select().from(conversations).where(inArray(conversations.contextId, pageIds)).orderBy(conversations.id),
    wakeups: await db.select().from(agentWakeups).where(inArray(agentWakeups.agentPageId, pageIds)).orderBy(agentWakeups.id),
    deliveries: await db.select().from(agentMessageDeliveries).where(inArray(agentMessageDeliveries.agentPageId, pageIds)).orderBy(agentMessageDeliveries.id),
    activity: (await db.select({ id: activityLogs.id }).from(activityLogs).where(inArray(activityLogs.pageId, pageIds))).length,
  });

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

  it('comes back to Home, and leaves the pages of that drive under it where they were', async () => {
    if (!dbAvailable) return;
    const { userId, homeId, imago } = await person();
    const other = await person();
    const team = await factories.createDrive(userId);
    const folder = await factories.createPage(team.id, { title: 'Folder', type: 'FOLDER' });
    const [env] = await db.insert(driveEnvs).values({ driveId: team.id, name: 'dev' }).returning();
    await db.update(pages).set({ driveId: team.id, parentId: folder.id, defaultEnvId: env.id }).where(eq(pages.id, imago));
    await db.update(drives).set({ homePageId: imago }).where(eq(drives.id, team.id));
    await db.delete(driveAgentMembers).where(eq(driveAgentMembers.agentPageId, imago));
    await db.insert(driveAgentMembers).values({ driveId: team.id, agentPageId: imago, role: 'MEMBER' });
    await factories.createPagePermission(imago, other.userId, { canView: true });
    await db.insert(pendingPageInvites).values({ tokenHash: createId(), email: `${createId()}@example.test`, invitedBy: userId, pageId: imago, permissions: ['VIEW'] });
    const child = await factories.createPage(team.id, { title: 'Theirs', parentId: imago, createdBy: other.userId });
    const grandchild = await factories.createPage(team.id, { title: 'Below', parentId: child.id });
    const binned = await factories.createPage(team.id, { title: 'Binned', parentId: imago, isTrashed: true, trashedAt: LONG_AGO });
    await factories.createPagePermission(child.id, other.userId, { canView: true });
    const chat = await fullChat(userId, imago, team.id);
    const theirs = await fullChat(other.userId, imago, team.id);
    const watch = createId();
    await db.insert(agentWakeups).values({ id: watch, userId, agentPageId: imago, conversationId: chat, driveId: team.id, kind: 'watch', prompt: 'Tell me' });

    const result = await provisionImagoAgents(userId);

    expect(result).toMatchObject({ agents: { imago }, created: [], movedToRootPageIds: [imago], removedGrants: 1 });
    expect(await stored(imago)).toMatchObject({ driveId: homeId, parentId: null, isTrashed: false, defaultEnvId: null });
    expect(await stored(child.id)).toMatchObject({ driveId: team.id, parentId: folder.id, isTrashed: false });
    expect(await stored(grandchild.id)).toMatchObject({ driveId: team.id, parentId: child.id });
    expect(await stored(binned.id)).toMatchObject({ driveId: team.id, parentId: folder.id, isTrashed: true });
    expect((await db.select().from(drives).where(eq(drives.id, team.id)))[0].homePageId).toBeNull();
    expect((await db.select().from(driveAgentMembers).where(eq(driveAgentMembers.agentPageId, imago))).map((row) => row.driveId)).toEqual([homeId]);
    expect(await db.select().from(pagePermissions).where(eq(pagePermissions.pageId, imago))).toEqual([]);
    expect(await db.select().from(pendingPageInvites).where(eq(pendingPageInvites.pageId, imago))).toEqual([]);
    expect(await db.select().from(pagePermissions).where(eq(pagePermissions.pageId, child.id))).toHaveLength(1);
    expect(await pagesOf(chat)).toEqual(allOn(imago));
    expect(await pagesOf(theirs)).toEqual(allOn(imago));
    const wakeups = await db.select().from(agentWakeups).where(eq(agentWakeups.conversationId, chat));
    expect(wakeups.find((row) => row.kind === 'at')?.driveId).toBe(homeId);
    expect(wakeups.find((row) => row.id === watch)?.driveId).toBe(team.id);
    const deliveryDrive = async (id: string) =>
      (await db.select().from(agentMessageDeliveries).where(eq(agentMessageDeliveries.conversationId, id)))[0].driveId;
    expect(await deliveryDrive(chat)).toBe(homeId);
    expect(await deliveryDrive(theirs)).toBe(team.id);
    const [move] = await db.select().from(activityLogs).where(and(eq(activityLogs.pageId, imago), eq(activityLogs.operation, 'move')));
    expect(move).toMatchObject({ driveId: homeId, previousValues: { driveId: team.id, parentId: folder.id }, newValues: { driveId: homeId, parentId: null } });
    const before = await snapshot([imago, child.id, grandchild.id, binned.id]);
    expect((await provisionImagoAgents(userId)).movedToRootPageIds).toEqual([]);
    expect(await snapshot([imago, child.id, grandchild.id, binned.id])).toEqual(before);
  });

  it('brings its memory and dream journals, and leaves a page somebody else put among them', async () => {
    if (!dbAvailable) return;
    const { userId, homeId, imago } = await person();
    const other = await person();
    const team = await factories.createDrive(userId);
    const folder = await factories.createPage(team.id, { title: 'Folder', type: 'FOLDER' });
    await db.update(pages).set({ driveId: team.id, parentId: folder.id }).where(eq(pages.id, imago));
    const add = (parentId: string, title: string, over: Partial<typeof pages.$inferInsert> = {}) =>
      factories.createPage(team.id, { parentId, title, createdBy: userId, ...over });
    const memory = await add(imago, 'Agent Memory', { content: '- Ships on Thursdays', createdBy: other.userId });
    const memoryNote = await add(memory.id, 'Details');
    const dreams = await add(imago, 'Dreams', { type: 'FOLDER', isPrivate: true });
    const day = await add(dreams.id, '2026-01-02', { isPrivate: true });
    const oldDay = await add(dreams.id, '2026-01-01', { isTrashed: true, trashedAt: LONG_AGO });
    const theirs = await add(dreams.id, 'Theirs', { createdBy: other.userId });
    const underTheirs = await add(theirs.id, 'Below theirs');
    // A dream's page goes by whose dream it was, not by who created the page.
    const ownDream = await add(dreams.id, '2026-01-03', { isPrivate: true, createdBy: other.userId });
    const theirDream = await add(dreams.id, '2026-01-04', { isPrivate: true });
    const sharedDay = await add(dreams.id, '2026-01-05', { isPrivate: true });
    await db.insert(agentDreams).values([
      [userId, ownDream.id], [other.userId, theirDream.id], [userId, sharedDay.id], [other.userId, sharedDay.id],
    ].map(([dreamer, journalPageId]) => ({
      agentPageId: imago, userId: dreamer, trigger: 'manual' as const, status: 'succeeded' as const, journalPageId, memoryPageId: memory.id,
    })));
    const nobodys = await add(memory.id, 'No creator', { createdBy: null });
    const trashedMemory = await add(imago, 'Agent Memory', { isTrashed: true, trashedAt: LONG_AGO, createdAt: LONG_AGO });
    const notes = await add(imago, 'Notes');
    const came = [memory.id, memoryNote.id, dreams.id, day.id, oldDay.id, ownDream.id];
    const [env] = await db.insert(driveEnvs).values({ driveId: team.id, name: 'dev' }).returning();
    await db.update(pages).set({ defaultEnvId: env.id }).where(inArray(pages.id, came));
    await db.update(drives).set({ homePageId: day.id }).where(eq(drives.id, team.id));
    const stayed = [theirs.id, underTheirs.id, theirDream.id, sharedDay.id, nobodys.id, trashedMemory.id, notes.id];
    const tokens: string[] = [];
    for (const id of [imago, ...came, ...stayed]) {
      await factories.createPagePermission(id, other.userId, { canView: true });
      await db.insert(pendingPageInvites).values({ tokenHash: createId(), email: `${createId()}@example.test`, invitedBy: userId, pageId: id, permissions: ['VIEW'] });
      tokens.push(await share(id, userId));
    }

    expect(await provisionImagoAgents(userId)).toMatchObject({ agents: { imago }, created: [], movedToRootPageIds: [imago] });

    expect(await stored(memory.id)).toMatchObject({ driveId: homeId, parentId: imago, content: '- Ships on Thursdays' });
    expect(await stored(memoryNote.id)).toMatchObject({ driveId: homeId, parentId: memory.id });
    expect(await stored(dreams.id)).toMatchObject({ driveId: homeId, parentId: imago, isPrivate: true });
    expect(await stored(day.id)).toMatchObject({ driveId: homeId, parentId: dreams.id, isPrivate: true });
    expect(await stored(oldDay.id)).toMatchObject({ driveId: homeId, parentId: dreams.id, isTrashed: true });
    expect(await stored(ownDream.id)).toMatchObject({ driveId: homeId, parentId: dreams.id, isPrivate: true });
    for (const id of came) expect((await stored(id)).defaultEnvId).toBeNull();
    expect((await db.select().from(drives).where(eq(drives.id, team.id)))[0].homePageId).toBeNull();
    for (const id of [theirs.id, theirDream.id, sharedDay.id, nobodys.id, trashedMemory.id, notes.id]) {
      expect(await stored(id)).toMatchObject({ driveId: team.id, parentId: folder.id });
    }
    expect(await stored(underTheirs.id)).toMatchObject({ driveId: team.id, parentId: theirs.id });
    const waysIn = async (ids: string[]) => [
      await db.$count(pagePermissions, inArray(pagePermissions.pageId, ids)),
      await db.$count(pendingPageInvites, inArray(pendingPageInvites.pageId, ids)),
      await db.$count(pageShareLinks, inArray(pageShareLinks.pageId, ids)),
    ];
    expect(await waysIn([imago, ...came])).toEqual([0, 0, 0]);
    expect(await waysIn(stayed)).toEqual([stayed.length, stayed.length, stayed.length]);

    // A link from before the move opens nothing and writes nothing.
    const guest = await person();
    for (const token of tokens.slice(0, 1 + came.length)) {
      expect(await redeem(guest.userId, token)).toEqual({ ok: false, error: 'NOT_FOUND' });
    }
    expect(await db.select().from(driveMembers).where(eq(driveMembers.userId, guest.userId))).toEqual([]);
    expect(await db.select().from(pagePermissions).where(eq(pagePermissions.userId, guest.userId))).toEqual([]);

    const all = [imago, ...came, ...stayed];
    const before = await snapshot(all);
    expect(await provisionImagoAgents(userId)).toMatchObject({ created: [], movedToRootPageIds: [], carriedChats: 0 });
    expect(await snapshot(all)).toEqual(before);
  });

  it("brings a private memory page only when it is the owner's", async () => {
    if (!dbAvailable) return;
    for (const own of [true, false]) {
      const { userId, homeId, imago } = await person();
      const other = await person();
      const team = await factories.createDrive(userId);
      await db.update(pages).set({ driveId: team.id }).where(eq(pages.id, imago));
      const memory = await factories.createPage(team.id, {
        title: 'Agent Memory', parentId: imago, isPrivate: true, createdBy: own ? userId : other.userId,
      });

      expect((await provisionImagoAgents(userId)).movedToRootPageIds).toEqual([imago]);
      expect(await stored(memory.id)).toMatchObject(own ? { driveId: homeId, parentId: imago } : { driveId: team.id, parentId: null, isPrivate: true });
      const before = await snapshot([imago, memory.id]);
      await provisionImagoAgents(userId);
      expect(await snapshot([imago, memory.id])).toEqual(before);
    }
  });

  it('admits nobody through a link to a page in Home', async () => {
    if (!dbAvailable) return;
    const { userId, homeId, imago } = await person();
    const guest = await person();
    const token = await share(imago, userId);

    expect(await redeem(guest.userId, token)).toEqual({ ok: false, error: 'NOT_FOUND' });
    expect(await resolveShareToken(token)).toBeNull();

    expect(await db.select().from(driveMembers).where(eq(driveMembers.driveId, homeId))).toEqual([]);
    expect(await db.select().from(pagePermissions).where(eq(pagePermissions.pageId, imago))).toEqual([]);
    expect((await db.select().from(pageShareLinks).where(eq(pageShareLinks.token, token)))[0].useCount).toBe(0);
  });

  it('is replaced when its owner may no longer edit it, and stays there with what is under it', async () => {
    if (!dbAvailable) return;
    const { userId, homeId, imago } = await person();
    const lead = await person();
    const team = await factories.createDrive(lead.userId);
    const third = await factories.createDrive(userId);
    const folder = await factories.createPage(team.id, { title: 'Folder', type: 'FOLDER' });
    await db.update(pages).set({ driveId: team.id, parentId: folder.id, systemPrompt: 'Our own rules' }).where(eq(pages.id, imago));
    await db.insert(driveAgentMembers).values([{ driveId: team.id, agentPageId: imago, role: 'MEMBER' }, { driveId: third.id, agentPageId: imago, role: 'MEMBER' }]);
    const memory = await factories.createPage(team.id, { title: 'Agent Memory', parentId: imago, createdBy: userId });
    const [provider] = await db.insert(integrationProviders).values({ slug: createId(), name: 'P', providerType: 'custom', config: {} }).returning();
    const [mine, teams] = await db.insert(integrationConnections).values([
      { providerId: provider.id, userId, name: 'Mine' }, { providerId: provider.id, driveId: team.id, name: 'Team' },
    ]).returning();
    await db.insert(integrationToolGrants).values([mine, teams].map((connection) => ({ agentId: imago, connectionId: connection.id })));
    const chat = await fullChat(userId, imago, team.id);
    const colleagues = await fullChat(lead.userId, imago, team.id, { isShared: true });

    const result = await provisionImagoAgents(userId);
    const current = result.agents.imago;

    expect(result).toMatchObject({ created: ['imago'], replacedPageIds: [imago], carriedChats: 1, movedToRootPageIds: [] });
    expect(current).not.toBe(imago);
    expect(await stored(current)).toMatchObject({ driveId: homeId, parentId: null, userScopedAccess: true });
    expect((await db.select().from(userBuiltinAgents).where(eq(userBuiltinAgents.userId, userId))).map((row) => row.pageId)).toEqual([current]);
    expect(await stored(imago)).toMatchObject({
      driveId: team.id, parentId: folder.id, isTrashed: false, systemPrompt: 'Our own rules', userScopedAccess: false, dreamEnabled: false,
    });
    expect(await stored(memory.id)).toMatchObject({ driveId: team.id, parentId: imago });
    expect((await db.select().from(driveAgentMembers).where(eq(driveAgentMembers.agentPageId, imago))).map((row) => row.driveId)).toEqual([team.id]);
    expect(await db.select().from(integrationToolGrants).where(eq(integrationToolGrants.agentId, imago))).toEqual([]);
    expect(await pagesOf(chat)).toEqual(allOn(current));
    expect(await pagesOf(colleagues)).toEqual(allOn(imago));
    expect((await db.select().from(agentWakeups).where(eq(agentWakeups.conversationId, chat)))[0].driveId).toBe(homeId);
    expect((await db.select().from(agentMessageDeliveries).where(eq(agentMessageDeliveries.conversationId, chat)))[0].driveId).toBe(homeId);

    const before = await snapshot([imago, current, memory.id]);
    expect(await provisionImagoAgents(userId)).toMatchObject({ agents: { imago: current }, created: [], replacedPageIds: [], carriedChats: 0, reconciledPageIds: [] });
    expect(await snapshot([imago, current, memory.id])).toEqual(before);
    await db.delete(integrationProviders).where(eq(integrationProviders.id, provider.id));
  });

  it("comes back from a colleague's drive for an admin there, and is replaced for a member who may only view it", async () => {
    if (!dbAvailable) return;
    for (const role of ['ADMIN', 'MEMBER'] as const) {
      const { userId, homeId, imago } = await person();
      const lead = await person();
      const team = await factories.createDrive(lead.userId);
      await factories.createDriveMember(team.id, userId, { role });
      await db.update(pages).set({ driveId: team.id }).where(eq(pages.id, imago));

      expect((await provisionImagoAgents(userId)).created).toEqual(role === 'ADMIN' ? [] : ['imago']);
      expect((await stored(imago)).driveId).toBe(role === 'ADMIN' ? homeId : team.id);
    }
  });

  it('stops and changes nothing when the access check fails, whichever of its reads it is', async () => {
    if (!dbAvailable) return;
    const { userId, imago } = await person();
    const lead = await person();
    const team = await factories.createDrive(lead.userId);
    await factories.createDriveMember(team.id, userId, { role: 'MEMBER' });
    await db.update(pages).set({ driveId: team.id }).where(eq(pages.id, imago));
    await fullChat(userId, imago, team.id);
    const before = await snapshot([imago]);

    // The client keeps the real reads; the access check reads through `db`.
    const select = db.select.bind(db);
    const client = new Proxy(db, { get: (target, key) => (key === 'select' ? select : Reflect.get(target, key)) });
    let failing = 0;
    for (let stopped = true; stopped;) {
      failing += 1;
      let reads = 0;
      const spy = vi.spyOn(db, 'select').mockImplementation(((...args: Parameters<typeof db.select>) => {
        reads += 1;
        if (reads === failing) throw new Error('read failed');
        return select(...args);
      }) as typeof db.select);
      try {
        const run = provisionImagoAgents(userId, client);
        // Past the last read nothing fails any more, and this member gets a new page.
        stopped = await run.then(() => reads >= failing, () => true);
      } finally {
        spy.mockRestore();
      }
      if (stopped) expect(await snapshot([imago])).toEqual(before);
    }
    expect(failing).toBeGreaterThan(3);
    expect((await db.select().from(userBuiltinAgents).where(eq(userBuiltinAgents.userId, userId)))[0].pageId).not.toBe(imago);
  });

  it("waits in a lapsed organization's drive also when its owner cannot edit it there", async () => {
    if (!dbAvailable) return;
    const { userId, imago } = await person();
    const lead = await person();
    const [org] = await db.insert(organizations).values({ name: 'Northwind', slug: `nw-${createId()}`, ownerId: lead.userId }).returning();
    await db.insert(orgMembers).values({ orgId: org.id, userId: lead.userId, role: 'OWNER' });
    await factories.createOrgSubscription(org.id, { status: 'canceled' });
    const team = await factories.createDrive(lead.userId, { orgId: org.id });
    await db.update(pages).set({ driveId: team.id }).where(eq(pages.id, imago));
    const mode = process.env.DEPLOYMENT_MODE;
    process.env.DEPLOYMENT_MODE = 'cloud';
    try {
      const before = (await stored(imago));
      expect(await provisionImagoAgents(userId)).toMatchObject({ agents: { imago }, created: [], reconciledPageIds: [] });
      expect(await stored(imago)).toEqual(before);
      await db.update(orgSubscriptions).set({ status: 'active' }).where(eq(orgSubscriptions.orgId, org.id));
      expect((await provisionImagoAgents(userId)).created).toEqual(['imago']);
    } finally {
      if (mode === undefined) delete process.env.DEPLOYMENT_MODE;
      else process.env.DEPLOYMENT_MODE = mode;
      await deleteDrives(eq(drives.id, team.id));
      await db.delete(orgSubscriptions).where(eq(orgSubscriptions.orgId, org.id));
      await db.delete(organizations).where(eq(organizations.id, org.id));
    }
  });

  it("stays in a lapsed organization's drive until the organization is active again", async () => {
    if (!dbAvailable) return;
    const { userId, homeId, imago } = await person();
    const [org] = await db.insert(organizations).values({ name: 'Northwind', slug: `nw-${createId()}`, ownerId: userId }).returning();
    await db.insert(orgMembers).values({ orgId: org.id, userId, role: 'OWNER' });
    await factories.createOrgSubscription(org.id, { status: 'canceled' });
    const team = await factories.createDrive(userId, { orgId: org.id });
    await db.update(pages).set({ driveId: team.id }).where(eq(pages.id, imago));
    const mode = process.env.DEPLOYMENT_MODE;
    process.env.DEPLOYMENT_MODE = 'cloud';
    try {
      expect((await provisionImagoAgents(userId)).agents.imago).toBe(imago);
      expect((await stored(imago)).driveId).toBe(team.id);
      await db.update(orgSubscriptions).set({ status: 'active' }).where(eq(orgSubscriptions.orgId, org.id));
      await provisionImagoAgents(userId);
      expect((await stored(imago)).driveId).toBe(homeId);
    } finally {
      if (mode === undefined) delete process.env.DEPLOYMENT_MODE;
      else process.env.DEPLOYMENT_MODE = mode;
      await deleteDrives(eq(drives.id, team.id));
      await db.delete(orgSubscriptions).where(eq(orgSubscriptions.orgId, org.id));
      await db.delete(organizations).where(eq(organizations.id, org.id));
    }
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
