// @vitest-environment node
/**
 * Which agents, and which details of them, each agent list returns, against PostgreSQL: the workflow agent picker,
 * the drive's agent members, and the list_agents and multi_drive_list_agents tools.
 */
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { createId } from '@paralleldrive/cuid2';
import { db } from '@pagespace/db/db';
import { eq, inArray } from '@pagespace/db/operators';
import { users } from '@pagespace/db/schema/auth';
import { pages } from '@pagespace/db/schema/core';
import { driveAgentMembers, pagePermissions } from '@pagespace/db/schema/members';
import { conversations, messages } from '@pagespace/db/schema/conversations';
import { factories } from '@pagespace/db/test/factories';
import { sessionService } from '@pagespace/lib/auth/session-service';
import { credentialActor } from '@pagespace/lib/permissions/access-actor';

import { pageSpaceTools } from '@/lib/ai/core/ai-tools';
import { GET as workflowAgents } from '@/app/api/workflows/agents/route';
import { GET as agentMembers } from '@/app/api/drives/[driveId]/agents/members/route';

const createdUsers: string[] = [];

/** A drive with an owner, an admin and a member; agents each may or may not view, one from another drive, and two in trash. */
async function fixture() {
  const [owner, admin, member] = [await factories.createUser(), await factories.createUser(), await factories.createUser()];
  createdUsers.push(owner.id, admin.id, member.id);
  const drive = await factories.createDrive(owner.id);
  const elsewhere = await factories.createDrive(owner.id);
  await factories.createDriveMember(drive.id, admin.id, { role: 'ADMIN' });
  await factories.createDriveMember(drive.id, member.id);
  const openFolder = await factories.createPage(drive.id, { title: 'Open folder', type: 'FOLDER' });
  const closedFolder = await factories.createPage(drive.id, { title: 'Closed folder', type: 'FOLDER', isPrivate: true });
  const agent = (title: string, extra: Record<string, unknown> = {}, driveId = drive.id) => factories.createPage(driveId, { title, type: 'AI_CHAT', content: '', ...extra });
  const open = await agent('Open', { parentId: openFolder.id });
  const nested = await agent('Nested', { parentId: closedFolder.id });
  const closed = await agent('Closed', { isPrivate: true });
  const shared = await agent('Shared', { isPrivate: true });
  const trashed = await agent('Trashed', { isTrashed: true });
  const guest = await agent('Guest', {}, elsewhere.id);
  const trashedGuest = await agent('Trashed guest', { isTrashed: true }, elsewhere.id);
  await db.insert(pagePermissions).values({ pageId: shared.id, userId: member.id, canView: true, canEdit: false, canShare: false, canDelete: false, grantedBy: owner.id });
  await db.insert(driveAgentMembers).values([open, nested, closed, shared, trashed, guest, trashedGuest].map((page) => ({ driveId: drive.id, agentPageId: page.id, role: 'MEMBER' as const, addedBy: owner.id })));
  return { owner, admin, member, drive, openFolder, closedFolder, agents: { open, closed } };
}

beforeAll(() => {
  if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is required for this integration suite');
});
afterEach(async () => {
  if (createdUsers.length) await db.delete(users).where(inArray(users.id, createdUsers.splice(0)));
});

const request = async (userId: string, path: string) => {
  const token = await sessionService.createSession({
    userId, type: 'user', scopes: ['*'], expiresInMs: 3_600_000, authentication: { authenticatedAtMs: Date.now(), assurance: 'single_factor' },
  });
  return new Request(`https://app.test${path}`, { headers: { authorization: `Bearer ${token}` } });
};
const titles = (rows: { title: string | null }[]) => rows.map((row) => row.title).sort();

describe('agent lists', () => {
  it('the workflow agent picker lists the drive\'s agents the caller can view', async () => {
    const f = await fixture();
    const listed = async (userId: string) => {
      const res = await workflowAgents(await request(userId, `/api/workflows/agents?driveId=${f.drive.id}`));
      expect(res.status).toBe(200);
      return titles(await res.json());
    };
    expect(await listed(f.member.id)).toEqual(['Nested', 'Open', 'Shared']);
    expect(await listed(f.owner.id)).toEqual(['Closed', 'Nested', 'Open', 'Shared']);
  });

  it('agent members lists a member the agents they can view and the guests, and a manager every row', async () => {
    const f = await fixture();
    const listed = async (userId: string) => {
      const res = await agentMembers(await request(userId, `/api/drives/${f.drive.id}/agents/members`), { params: Promise.resolve({ driveId: f.drive.id }) });
      expect(res.status).toBe(200);
      return titles((await res.json()).agentMembers);
    };
    expect(await listed(f.member.id)).toEqual(['Guest', 'Nested', 'Open', 'Shared']);
    const all = ['Closed', 'Guest', 'Nested', 'Open', 'Shared', 'Trashed', 'Trashed guest'];
    expect(await listed(f.owner.id)).toEqual(all);
    expect(await listed(f.admin.id)).toEqual(all);
  });

  it.each(['list_agents', 'multi_drive_list_agents'] as const)('%s names an agent\'s parent page when the actor can view it', async (name) => {
    const f = await fixture();
    type Agent = { title: string; parentId?: string; parentTitle?: string };
    type Tool = { execute: (input: unknown, options: unknown) => Promise<{ success: boolean; agents: Agent[] }> };
    const parents = async (userId: string) => {
      const context = { userId, accessActor: credentialActor(userId, null), timezone: 'UTC' };
      const result = await (pageSpaceTools[name] as unknown as Tool).execute(
        { driveId: f.drive.id, includeSystemPrompt: false, includeTools: false, groupByDrive: false },
        { toolCallId: 'call', messages: [], experimental_context: context },
      );
      expect(result.success).toBe(true);
      return new Map(result.agents.map((agent) => [agent.title, [agent.parentId, agent.parentTitle]]));
    };

    const members = await parents(f.member.id);
    expect(members.get('Open')).toEqual([f.openFolder.id, 'Open folder']);
    expect(members.has('Nested')).toBe(true);
    expect(members.get('Nested')).toEqual([undefined, undefined]);
    expect(members.has('Closed')).toBe(false);

    expect((await parents(f.owner.id)).get('Nested')).toEqual([f.closedFolder.id, 'Closed folder']);
    await db.update(pages).set({ isPrivate: false }).where(eq(pages.id, f.closedFolder.id));
    expect((await parents(f.member.id)).get('Nested')).toEqual([f.closedFolder.id, 'Closed folder']);
  });

  it.each(['list_agents', 'multi_drive_list_agents'] as const)('%s reports history from conversations the actor can open', async (name) => {
    const f = await fixture();
    type Tool = { execute: (input: unknown, options: unknown) => Promise<{ success: boolean; agents: { title: string; hasConversationHistory: boolean }[] }> };
    const withHistory = async (userId: string) => {
      const context = { userId, accessActor: credentialActor(userId, null), timezone: 'UTC' };
      const result = await (pageSpaceTools[name] as unknown as Tool).execute(
        { driveId: f.drive.id, includeSystemPrompt: false, includeTools: false, groupByDrive: false },
        { toolCallId: 'call', messages: [], experimental_context: context },
      );
      expect(result.success).toBe(true);
      return titles(result.agents.filter((agent) => agent.hasConversationHistory));
    };
    const chat = async (agentId: string, userId: string, isShared: boolean) => {
      const id = createId();
      await db.insert(conversations).values({ id, userId, type: 'page', contextId: agentId, isShared, updatedAt: new Date() });
      await db.insert(messages).values({ id: createId(), conversationId: id, userId, role: 'user', content: 'Hello' });
    };
    // More agents than are checked at once, the last of them with a chat of the member's own.
    const extra = [];
    for (let i = 0; i < 12; i += 1) extra.push(await factories.createPage(f.drive.id, { title: `Extra ${i}`, type: 'AI_CHAT', content: '' }));
    for (const agent of extra) await chat(agent.id, f.owner.id, false);
    await chat(extra[11].id, f.member.id, false);
    await chat(f.agents.open.id, f.owner.id, true);
    await chat(f.agents.closed.id, f.owner.id, true);

    expect(await withHistory(f.member.id)).toEqual(['Extra 11', 'Open']);
    expect(await withHistory(f.owner.id)).toEqual([...extra.map((agent) => agent.title), 'Closed', 'Open'].sort());
  });
});
