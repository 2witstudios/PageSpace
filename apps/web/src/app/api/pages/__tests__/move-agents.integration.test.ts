// @vitest-environment node
/**
 * An agent page that moves to another drive takes its reach along — REAL Postgres, the bulk-move route, the move_page
 * tool, the check the move dialog asks first, and the resolver a run of the agent asks for its connections.
 *
 * Requires DATABASE_URL → a running Postgres with migrations applied. FAILS LOUDLY when no DB is reachable.
 */
import { describe, it, expect, beforeAll, beforeEach, afterEach, afterAll, vi } from 'vitest';
import { createId } from '@paralleldrive/cuid2';
import { db } from '@pagespace/db/db';
import { and, eq, inArray } from '@pagespace/db/operators';
import { factories } from '@pagespace/db/test/factories';
import { requireDb } from '@pagespace/db/test/require-db';
import { deleteDrives } from '@pagespace/db/test/cleanup';
import { users } from '@pagespace/db/schema/auth';
import { agentMessageDeliveries } from '@pagespace/db/schema/agent-messages';
import { agentWakeups } from '@pagespace/db/schema/agent-wakeups';
import { conversations } from '@pagespace/db/schema/conversations';
import { drives, pages } from '@pagespace/db/schema/core';
import { integrationConnections, integrationProviders, integrationToolGrants } from '@pagespace/db/schema/integrations';
import { driveAgentMembers, driveRoles } from '@pagespace/db/schema/members';
import type { AuthResult } from '@/lib/auth';
import type { ToolExecutionContext } from '@/lib/ai/core/types';

const caller = vi.hoisted(() => ({ auth: null as unknown }));
const audit = vi.hoisted(() => vi.fn());
const grantChanged = vi.hoisted(() => vi.fn(async (_payload: unknown) => undefined));
const scrub = vi.hoisted(() => ({ fail: false }));
vi.mock('@/lib/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/auth')>()),
  authenticateRequestWithOptions: vi.fn(async () => caller.auth),
}));
vi.mock('@/lib/websocket', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/websocket')>()),
  broadcastPageEvent: vi.fn(async () => undefined),
}));
vi.mock('@/lib/websocket/socket-utils', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/websocket/socket-utils')>()),
  broadcastAgentGrantChanged: grantChanged,
}));
// Runs after the reach has moved, so failing here shows what a failed move leaves.
vi.mock('@/services/api/task-sync-service', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/services/api/task-sync-service')>();
  return {
    ...actual,
    scrubDriveScopedTaskAssociations: (async (...args) => {
      if (scrub.fail) throw new Error('the move fails');
      return actual.scrubDriveScopedTaskAssociations(...args);
    }) as typeof actual.scrubDriveScopedTaskAssociations,
  };
});
// Written fire-and-forget after the response; they would race this file's cleanup.
vi.mock('@pagespace/lib/monitoring/activity-logger', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@pagespace/lib/monitoring/activity-logger')>()),
  logPageActivity: vi.fn(),
  logPermissionActivity: vi.fn(async () => undefined),
}));
vi.mock('@pagespace/lib/audit/audit-log', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@pagespace/lib/audit/audit-log')>()),
  audit,
  auditRequest: vi.fn(),
}));

import { POST as bulkMove } from '../bulk-move/route';
import { POST as moveCheck } from '../move-check/route';
import { pageWriteTools } from '@/lib/ai/tools/page-write-tools';
import { resolvePageAgentIntegrationTools } from '@/lib/ai/core/integration-tool-resolver';
import { credentialActor } from '@pagespace/lib/permissions/access-actor';
import { getAgentAccessLevel } from '@pagespace/lib/permissions/agent-permissions';

const created = { userIds: [] as string[], driveIds: [] as string[], providerIds: [] as string[] };
let dbAvailable = false;

/** `folder` holds `below`, which holds `trashed`; `alone` stands by itself. The last three are agents of `from`. */
interface World { owner: string; from: string; to: string; third: string; folder: string; below: string; trashed: string; alone: string }
let w: World;

const post = (path: string, body: object) =>
  new Request(`http://localhost/api/pages/${path}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
const move = async (pageId: string, over: object = {}) => {
  const response = await bulkMove(post('bulk-move', { pageIds: [pageId], targetDriveId: w.to, targetParentId: null, ...over }));
  return { status: response.status, body: await response.json() as { movedAgents?: unknown } };
};
const check = async (pageId: string, targetDriveId = w.to) =>
  (await (await moveCheck(post('move-check', { pageIds: [pageId], targetDriveId }))).json() as { movedAgents: unknown }).movedAgents;
const toolMove = async (pageId: string, targetDriveId = w.to) => ((await pageWriteTools.move_page.execute!(
  { title: 'Agent', pageId, targetDriveId, position: 1 },
  { toolCallId: 'call', messages: [], experimental_context: { userId: w.owner, accessActor: credentialActor(w.owner, null) } as ToolExecutionContext },
)) as { message: string }).message;

const drive = async (over: Parameters<typeof factories.createDrive>[1] = {}) => {
  const { id } = await factories.createDrive(w.owner, over);
  created.driveIds.push(id);
  return id;
};
const agentIn = async (driveId: string, over: Parameters<typeof factories.createPage>[1] = {}) => {
  const { id } = await factories.createPage(driveId, { title: 'Agent', type: 'AI_CHAT', ...over });
  await join(id, driveId);
  return id;
};
const join = (agentPageId: string, driveId: string, over: Partial<typeof driveAgentMembers.$inferInsert> = {}) =>
  db.insert(driveAgentMembers).values({ driveId, agentPageId, role: 'MEMBER', addedBy: w.owner, ...over });
const memberships = async (agentPageId: string) => Object.fromEntries(
  (await db.select().from(driveAgentMembers).where(eq(driveAgentMembers.agentPageId, agentPageId))).map(({ driveId, role }) => [driveId, role]));
/** A connection of a drive or a person, granted to the agents. */
const connect = async (scope: { driveId: string } | { userId: string }, name: string, ...agents: string[]) => {
  const slug = `${name}-${createId()}`;
  const [provider] = await db.insert(integrationProviders).values({
    slug, name: slug, providerType: 'custom',
    config: {
      id: slug, name: slug, authMethod: { type: 'none' }, baseUrl: 'https://example.test',
      tools: [{ id: 'read', name: 'Read', description: 'Read', category: 'read', inputSchema: { type: 'object', properties: {} }, execution: { type: 'http', config: { method: 'GET', pathTemplate: '/' } } }],
    },
  }).returning();
  created.providerIds.push(provider.id);
  const [connection] = await db.insert(integrationConnections).values({ ...scope, providerId: provider.id, name, status: 'active' }).returning();
  await db.insert(integrationToolGrants).values(agents.map((agentId) => ({ agentId, connectionId: connection.id, allowedTools: ['read'], readOnly: true })));
  return connection.id;
};
const granted = async (agentId: string) =>
  (await db.select({ name: integrationConnections.name }).from(integrationToolGrants)
    .innerJoin(integrationConnections, eq(integrationConnections.id, integrationToolGrants.connectionId))
    .where(eq(integrationToolGrants.agentId, agentId))).map(({ name }) => name).sort();

beforeAll(async () => {
  try {
    await db.select({ id: pages.id }).from(pages).limit(1);
    dbAvailable = true;
  } catch (error) {
    requireDb('move-agents.integration.test.ts', error);
  }
});

beforeEach(async () => {
  if (!dbAvailable) return;
  vi.clearAllMocks();
  scrub.fail = false;
  const owner = (await factories.createUser()).id;
  created.userIds.push(owner);
  w = { owner } as World;
  w.from = await drive();
  w.to = await drive();
  w.third = await drive();
  w.folder = (await factories.createPage(w.from, { title: 'Folder', type: 'FOLDER' })).id;
  w.below = await agentIn(w.from, { parentId: w.folder });
  w.trashed = await agentIn(w.from, { parentId: w.below, isTrashed: true });
  w.alone = await agentIn(w.from);
  caller.auth = { tokenType: 'session', userId: owner, sessionId: createId(), role: 'user', tokenVersion: 0, adminRoleVersion: 0 } satisfies AuthResult;
});

afterEach(async () => {
  if (created.driveIds.length) await deleteDrives(inArray(drives.id, created.driveIds.splice(0)));
  if (created.providerIds.length) await db.delete(integrationProviders).where(inArray(integrationProviders.id, created.providerIds.splice(0)));
});
afterAll(async () => {
  if (created.userIds.length) await db.delete(users).where(inArray(users.id, created.userIds));
});

describe('an agent page that moves to another drive', () => {
  it('should be a member there and no longer in the drive it left', async () => {
    expect((await move(w.alone)).status).toBe(200);

    expect(await memberships(w.alone)).toEqual({ [w.to]: 'MEMBER' });
    const [there, before] = [(await factories.createPage(w.to)).id, (await factories.createPage(w.from)).id];
    expect(await getAgentAccessLevel(w.alone, there)).toMatchObject({ canView: true });
    expect(await getAgentAccessLevel(w.alone, before)).toBeNull();
  });

  it('should leave the connections of that drive, and keep a person\'s and a third drive\'s', async () => {
    await join(w.alone, w.third);
    await connect({ driveId: w.from }, 'left', w.alone);
    await connect({ driveId: w.third }, 'third', w.alone);
    await connect({ userId: w.owner }, 'person', w.alone);

    await move(w.alone);

    expect(await granted(w.alone)).toEqual(['person', 'third']);
    const tools = await resolvePageAgentIntegrationTools({ agentId: w.alone, actor: credentialActor(w.owner, null), driveId: w.to, currentTools: {} });
    expect(Object.keys(tools).map((name) => name.split('__')[1].split('-')[0])).toEqual(['person', 'third']);
  });

  it('should keep the memberships it has in other drives, the new one included, as they are', async () => {
    const [role] = await db.insert(driveRoles).values({ driveId: w.third, name: 'Reader', permissions: {} }).returning();
    await join(w.alone, w.to, { role: 'ADMIN' });
    await join(w.alone, w.third, { customRoleId: role.id, includeContext: true });

    await move(w.alone);

    expect(await memberships(w.alone)).toEqual({ [w.to]: 'ADMIN', [w.third]: 'MEMBER' });
    const [third] = await db.select().from(driveAgentMembers).where(and(eq(driveAgentMembers.agentPageId, w.alone), eq(driveAgentMembers.driveId, w.third)));
    expect(third).toMatchObject({ customRoleId: role.id, includeContext: true });
  });

  it('should be the same for agents below the moved page and in the trash, and for no other agent', async () => {
    await connect({ driveId: w.from }, 'left', w.below, w.trashed, w.alone);

    expect((await move(w.folder)).body.movedAgents).toEqual({ count: 2, canReturn: true, workflows: 0 });

    for (const agent of [w.below, w.trashed]) {
      expect(await memberships(agent)).toEqual({ [w.to]: 'MEMBER' });
      expect(await granted(agent)).toEqual([]);
    }
    expect(await memberships(w.alone)).toEqual({ [w.from]: 'MEMBER' });
    expect(await granted(w.alone)).toEqual(['left']);
    expect(await memberships(w.folder)).toEqual({});
  });

  it('should become a member even if it was none before', async () => {
    await db.delete(driveAgentMembers).where(eq(driveAgentMembers.agentPageId, w.alone));
    await move(w.alone);
    expect(await memberships(w.alone)).toEqual({ [w.to]: 'MEMBER' });
    expect(audit).not.toHaveBeenCalled();
  });

  it('should change nothing on a move within its drive', async () => {
    await connect({ driveId: w.from }, 'left', w.alone);
    expect((await move(w.alone, { targetDriveId: w.from, targetParentId: w.folder })).body.movedAgents).toEqual({ count: 0, canReturn: true, workflows: 0 });
    expect(await memberships(w.alone)).toEqual({ [w.from]: 'MEMBER' });
    expect(await granted(w.alone)).toEqual(['left']);
    expect(audit).not.toHaveBeenCalled();
  });

  it('should keep everything when the move fails', async () => {
    await connect({ driveId: w.from }, 'left', w.alone);
    scrub.fail = true;
    expect((await move(w.alone)).status).toBe(500);
    expect(await memberships(w.alone)).toEqual({ [w.from]: 'MEMBER' });
    expect(await granted(w.alone)).toEqual(['left']);
    expect(audit).not.toHaveBeenCalled();
  });

  it('should be recorded with what each agent had', async () => {
    const connectionId = await connect({ driveId: w.from }, 'left', w.below);
    await move(w.folder);

    const recorded = audit.mock.calls.map(([event]) => event).filter(({ details }) => details.reason === 'agent_moved');
    expect(recorded.map(({ resourceId }) => resourceId).sort()).toEqual([w.below, w.trashed].sort());
    expect(recorded.find(({ resourceId }) => resourceId === w.below)).toMatchObject({
      eventType: 'authz.permission.revoked', userId: w.owner, resourceType: 'agent',
      details: {
        previousDriveId: w.from, targetDriveId: w.to,
        membership: { driveId: w.from, role: 'MEMBER', customRoleId: null, includeContext: false, addedBy: w.owner, addedAt: expect.any(Date) },
        connectionGrants: [{ connectionId, allowedTools: ['read'], deniedTools: null, readOnly: true, rateLimitOverride: null }],
      },
    });
    expect(grantChanged.mock.calls).toEqual([[{ agentId: w.below, triggeredBy: { userId: w.owner } }]]);
  });
});

describe('what an agent has set up for later', () => {
  /** A timed wakeup, a watch on a page of `from` and a message on its way, set up by one person. */
  const setUp = async (agentPageId: string, userId: string) => {
    const conversationId = createId();
    await db.insert(conversations).values({ id: conversationId, userId, type: 'page', contextId: agentPageId, updatedAt: new Date() });
    const at = { userId, agentPageId, conversationId, driveId: w.from, prompt: 'look again' };
    const later = new Date(Date.now() + 86_400_000);
    await db.insert(agentWakeups).values([
      { ...at, kind: 'at', fireAt: later },
      { ...at, kind: 'watch', watch: { pageIds: [w.folder] }, expiresAt: later },
    ]);
    await db.insert(agentMessageDeliveries).values({
      userId, agentPageId, driveId: w.from, conversationId, messageId: createId(), agentName: 'Agent', title: 'Title', message: 'Message',
      outcome: 'held', reason: 'quiet_hours', localDate: '2026-12-25', releaseAt: later,
    });
  };
  const placed = async (agentPageId: string) => ({
    wakeups: (await db.select().from(agentWakeups).where(eq(agentWakeups.agentPageId, agentPageId))).map(({ kind, driveId }) => `${kind} ${driveId}`).sort(),
    messages: (await db.select().from(agentMessageDeliveries).where(eq(agentMessageDeliveries.agentPageId, agentPageId))).map(({ driveId }) => driveId),
  });

  it('should go with it for everyone who set one up, except a watch, which stays with the drive it watches', async () => {
    const other = (await factories.createUser()).id;
    created.userIds.push(other);
    await setUp(w.below, w.owner);
    await setUp(w.below, other);
    await setUp(w.alone, w.owner);

    await move(w.folder);

    expect(await placed(w.below)).toEqual({ wakeups: [`at ${w.to}`, `at ${w.to}`, `watch ${w.from}`, `watch ${w.from}`], messages: [w.to, w.to] });
    expect(await placed(w.alone)).toEqual({ wakeups: [`at ${w.from}`, `watch ${w.from}`], messages: [w.from] });
  });

  it('should still be there after the drive it left is deleted', async () => {
    await setUp(w.alone, w.owner);
    await move(w.alone);
    await db.delete(drives).where(eq(drives.id, w.from));
    expect(await placed(w.alone)).toEqual({ wakeups: [`at ${w.to}`], messages: [w.to] });
  });

  it('should stay where it is when the move fails', async () => {
    await setUp(w.alone, w.owner);
    scrub.fail = true;
    expect((await move(w.alone)).status).toBe(500);
    expect(await placed(w.alone)).toEqual({ wakeups: [`at ${w.from}`, `watch ${w.from}`], messages: [w.from] });
  });
});

describe('telling whoever moves it', () => {
  it('should say so in the tool answer', async () => {
    expect(await toolMove(w.alone)).toContain(
      'The agent works in the new drive from now on and loses the old one, with its role and connections there; it can be added there again.');
    expect(await toolMove(w.folder)).toContain('The 2 agents work in the new drive from now on and lose the old one');
  });

  it('should say nothing about agents when none moves', async () => {
    const plain = (await factories.createPage(w.from)).id;
    expect(await toolMove(plain)).not.toMatch(/agent/);
  });

  it('should not offer a way back to a Home drive', async () => {
    const home = await drive({ kind: 'HOME', name: 'Home', slug: 'home' });
    const agent = await agentIn(home);
    expect(await check(agent)).toEqual({ count: 1, canReturn: false, workflows: 0 });
    expect(await toolMove(agent)).toMatch(/loses the old one, with its role and connections there\.$/);
  });

  it('should answer the dialog before the move, trash included, and change nothing', async () => {
    expect(await check(w.folder)).toEqual({ count: 2, canReturn: true, workflows: 0 });
    expect(await check(w.folder, w.from)).toEqual({ count: 0, canReturn: true, workflows: 0 });
    expect(await memberships(w.below)).toEqual({ [w.from]: 'MEMBER' });
  });
});
