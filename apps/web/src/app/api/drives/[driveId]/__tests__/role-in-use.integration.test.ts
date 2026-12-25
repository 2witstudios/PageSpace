/**
 * Deleting a role that someone holds: through the route, the AI tool, and by undoing or redoing. Real Postgres,
 * sessions, routes and permission checks.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createId } from '@paralleldrive/cuid2';
import { db } from '@pagespace/db/db';
import { and, desc, eq, inArray } from '@pagespace/db/operators';
import { mcpTokens, users } from '@pagespace/db/schema/auth';
import { drives } from '@pagespace/db/schema/core';
import { driveAgentMembers, driveMembers, driveRoles, mcpTokenDrives } from '@pagespace/db/schema/members';
import { activityLogs } from '@pagespace/db/schema/monitoring';
import { organizations, orgMembers, orgSubscriptions } from '@pagespace/db/schema/organizations';
import { pendingInvites } from '@pagespace/db/schema/pending-invites';
import { driveShareLinks } from '@pagespace/db/schema/share-links';
import { factories } from '@pagespace/db/test/factories';
import { deleteDrives } from '@pagespace/db/test/cleanup';
import { generateCSRFToken } from '@pagespace/lib/auth/csrf-utils';
import { sessionService } from '@pagespace/lib/auth/session-service';
import { credentialActor } from '@pagespace/lib/permissions/access-actor';
import { getUserAccessLevel } from '@pagespace/lib/permissions/permissions';
import { COOKIE_CONFIG } from '@/lib/auth/cookie-config';
import { pageSpaceTools } from '@/lib/ai/core/ai-tools';
import type { ToolExecutionContext } from '@/lib/ai/core/types';
import { ensureTestDb } from '@/test/ensure-test-db';
import { POST as rollback } from '@/app/api/activities/[activityId]/rollback/route';
import { POST as rollbackToPoint } from '@/app/api/activities/[activityId]/rollback-to-point/route';
import { POST as createRole } from '../roles/route';
import { DELETE as deleteRole } from '../roles/[roleId]/route';

const recheckDriveRooms = vi.hoisted(() => vi.fn(async () => {}));
vi.mock('@pagespace/lib/realtime/recheck-client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@pagespace/lib/realtime/recheck-client')>()),
  recheckDriveRooms,
}));

const VIEW = { canView: true, canEdit: false, canShare: false };
const NONE = { canView: false, canEdit: false, canShare: false };
const NOBODY = { people: 0, agents: 0, apiKeys: 0, invites: 0, shareLinks: 0 };
const PAST = new Date(Date.now() - 60_000);
const seeded: string[] = [];
const orgIds: string[] = [];
let ownerId: string;
let driveId: string;
/** A page every member can open, which the roles below hide. */
let hidden: string;
let headers: Record<string, string>;

const newUser = async () => {
  const { id } = await factories.createUser();
  seeded.push(id);
  return id;
};

beforeAll(ensureTestDb);
beforeEach(async () => {
  ownerId = await newUser();
  driveId = (await factories.createDrive(ownerId)).id;
  hidden = (await factories.createPage(driveId)).id;
  const token = await sessionService.createSession({ userId: ownerId, type: 'user', scopes: ['*'], expiresInMs: 3_600_000, authentication: null });
  const claims = await sessionService.validateSession(token);
  headers = {
    cookie: `${COOKIE_CONFIG.session.name}=${token}`, 'content-type': 'application/json',
    'x-csrf-token': generateCSRFToken(claims!.sessionId), origin: process.env.WEB_APP_URL ?? 'http://localhost',
  };
});
afterAll(async () => {
  await db.delete(activityLogs).where(inArray(activityLogs.userId, seeded));
  await deleteDrives(inArray(drives.ownerId, seeded));
  if (orgIds.length > 0) await db.delete(orgSubscriptions).where(inArray(orgSubscriptions.orgId, orgIds));
  if (orgIds.length > 0) await db.delete(organizations).where(inArray(organizations.id, orgIds));
  await db.delete(users).where(inArray(users.id, seeded));
});

const request = (method: string, body?: object, query = '') => new Request(`http://localhost/api/x${query}`, { method, headers, body: body && JSON.stringify(body) });
const remove = async (roleId: string, query = '') => {
  const response = await deleteRole(request('DELETE', undefined, query), { params: Promise.resolve({ driveId, roleId }) });
  return { status: response.status, body: await response.json() };
};
async function role(values: Partial<typeof driveRoles.$inferInsert> = {}): Promise<string> {
  const id = createId();
  await db.insert(driveRoles).values({ id, driveId, name: id, permissions: { [hidden]: NONE }, ...values });
  return id;
}
const exists = async (roleId: string) => (await db.select({ id: driveRoles.id }).from(driveRoles).where(eq(driveRoles.id, roleId))).length === 1;
const canViewHidden = async (userId: string) => (await getUserAccessLevel(credentialActor(userId, null), hidden))?.canView ?? false;

type Held = { driveId: string; customRoleId: string; role: 'MEMBER' | 'ADMIN' };
const person = async (held: Held, acceptedAt: Date | null = new Date()) => {
  const userId = await newUser();
  await db.insert(driveMembers).values({ ...held, userId, acceptedAt });
  return userId;
};
const agent = async (held: Held) => {
  await db.insert(driveAgentMembers).values({ ...held, agentPageId: (await factories.createPage(driveId, { type: 'AI_CHAT' })).id, addedBy: ownerId });
};
const apiKey = async (held: Held, revokedAt: Date | null = null) => {
  const tokenId = createId();
  await db.insert(mcpTokens).values({ id: tokenId, userId: ownerId, tokenHash: tokenId, tokenPrefix: 'mcp', name: 'Key', isScoped: true, revokedAt });
  await db.insert(mcpTokenDrives).values({ ...held, tokenId });
};
const invite = async (held: Held, values: Partial<typeof pendingInvites.$inferInsert> = {}) => {
  const id = createId();
  await db.insert(pendingInvites).values({ ...held, id, tokenHash: id, email: `${id}@example.com`, invitedBy: ownerId, ...values });
};
const shareLink = async (held: Held, values: Partial<typeof driveShareLinks.$inferInsert> = {}) => {
  const id = createId();
  await db.insert(driveShareLinks).values({ ...held, id, token: id, createdBy: ownerId, ...values });
};
const member = (customRoleId: string): Held => ({ driveId, customRoleId, role: 'MEMBER' });
const admin = (customRoleId: string): Held => ({ driveId, customRoleId, role: 'ADMIN' });

describe('deleting a role in the drive settings', () => {
  it.each<[string, keyof typeof NOBODY, string, (held: Held) => Promise<unknown>]>([
    ['a person', 'people', '1 person', person],
    ['someone who has not accepted yet', 'people', '1 person', (held) => person(held, null)],
    ['an agent', 'agents', '1 agent', agent],
    ['an API key', 'apiKeys', '1 API key', apiKey],
    ['an open invite', 'invites', '1 open invite', invite],
    ['a share link', 'shareLinks', '1 share link', shareLink],
    ['a share link the organization has paused', 'shareLinks', '1 share link', (held) => shareLink(held, { suspendedByPolicy: 'publicShareLinks' })],
  ])('should ask first when %s holds it', async (_who, kind, named, hold) => {
    const roleId = await role();
    await hold(member(roleId));

    const { status, body } = await remove(roleId);

    expect({ status, body }).toEqual({ status: 409, body: { code: 'role_in_use', holders: { ...NOBODY, [kind]: 1 }, error: expect.stringContaining(`in use by ${named}.`) } });
    expect(await exists(roleId)).toBe(true);
  });

  it('should delete it once confirmed, and its holders are normal members then', async () => {
    const roleId = await role();
    const userId = await person(member(roleId));
    expect(await canViewHidden(userId)).toBe(false);

    expect((await remove(roleId, '?confirmed=true')).status).toBe(200);

    expect([await exists(roleId), await canViewHidden(userId)]).toEqual([false, true]);
  });

  it('should have open pages checked again only once it is deleted, not when it is refused', async () => {
    const roleId = await role();
    await person(member(roleId));
    recheckDriveRooms.mockClear();
    expect((await remove(roleId)).status).toBe(409);
    expect(recheckDriveRooms).not.toHaveBeenCalled();
    expect((await remove(roleId, '?confirmed=true')).status).toBe(200);
    expect(recheckDriveRooms).toHaveBeenCalledWith(driveId);
  });

  it('should delete it right away when nobody would be affected', async () => {
    const [roleId, another] = [await role(), await role()];
    for (const hold of [person, agent, apiKey, invite, shareLink]) await hold(admin(roleId));
    await person(member(another));
    await apiKey(member(roleId), PAST);
    await invite(member(roleId), { consumedAt: PAST });
    await invite(member(roleId), { expiresAt: PAST });
    await shareLink(member(roleId), { isActive: false });
    await shareLink(member(roleId), { expiresAt: PAST });

    expect((await remove(roleId)).status).toBe(200);
    expect([await exists(roleId), await exists(another)]).toEqual([false, true]);
  });

  it('should count everyone who has it as the default role of an open organization drive', async () => {
    const roleId = await role({ isDefault: true });
    const orgId = createId();
    orgIds.push(orgId);
    await db.insert(organizations).values({ id: orgId, name: 'Org', slug: orgId, ownerId });
    await factories.createOrgSubscription(orgId);
    const joined = [await newUser(), await newUser()];
    await db.insert(orgMembers).values([{ orgId, userId: ownerId, role: 'OWNER' as const }, ...joined.map((userId) => ({ orgId, userId, role: 'MEMBER' as const }))]);
    await db.update(drives).set({ orgId, orgVisibility: 'OPEN' }).where(eq(drives.id, driveId));
    // One of them also has a row of their own: still one person.
    await db.insert(driveMembers).values({ ...member(roleId), userId: joined[0], source: 'org', acceptedAt: new Date() });

    expect((await remove(roleId)).body.holders).toEqual({ ...NOBODY, people: 2 });
  });

  it('should wait for someone who is being given the role, and count them', async () => {
    const roleId = await role();
    const userId = await newUser();
    let removing: ReturnType<typeof remove> | undefined;
    await db.transaction(async (tx) => {
      await tx.insert(driveMembers).values({ ...member(roleId), userId, acceptedAt: new Date() });
      removing = remove(roleId);
      await new Promise((resolve) => setTimeout(resolve, 300));
    });
    expect((await removing!).body.holders).toEqual({ ...NOBODY, people: 1 });
  });
});

describe('the AI tool', () => {
  const run = (roleId: string) => pageSpaceTools.delete_drive_role.execute!({ driveId, roleId }, {
    toolCallId: '1', messages: [], experimental_context: { userId: ownerId, accessActor: credentialActor(ownerId, null) } as unknown as ToolExecutionContext,
  });
  it('should leave a role in use alone and point to the drive settings', async () => {
    const roleId = await role();
    await agent(member(roleId));
    expect(await run(roleId)).toEqual({ success: false, error: expect.stringMatching(/in use by 1 agent\..*drive settings/) });
    expect(await exists(roleId)).toBe(true);
  });
  it('should delete a role nobody holds', async () => {
    const roleId = await role();
    expect(await run(roleId)).toMatchObject({ success: true });
    expect(await exists(roleId)).toBe(false);
  });
});

describe('undoing', () => {
  const logged = (roleId: string, operation: typeof activityLogs.$inferSelect['operation']): Promise<string> => vi.waitFor(async () => {
    const [row] = await db.select({ id: activityLogs.id }).from(activityLogs)
      .where(and(eq(activityLogs.resourceId, roleId), eq(activityLogs.operation, operation))).orderBy(desc(activityLogs.timestamp)).limit(1);
    if (!row) throw new Error('Not logged yet');
    return row.id;
  }, { timeout: 5000 });
  const undo = async (activityId: string, options: object = {}) => {
    const response = await rollback(request('POST', { context: 'drive', ...options }), { params: Promise.resolve({ activityId }) });
    return { status: response.status, body: await response.json() };
  };
  const created = async () => {
    const response = await createRole(request('POST', { name: 'Readers', permissions: { [hidden]: VIEW } }), { params: Promise.resolve({ driveId }) });
    const roleId: string = (await response.json()).role.id;
    return { roleId, entry: await logged(roleId, 'create') };
  };
  const deletedAndBack = async () => {
    const roleId = await role();
    expect((await remove(roleId)).status).toBe(200);
    expect((await undo(await logged(roleId, 'delete'))).status).toBe(200);
    return { roleId, entry: await logged(roleId, 'rollback') };
  };

  it.each([['the creation of a role', created], ['the return of a deleted role', deletedAndBack]])('should not undo %s that is in use, also when forced', async (_what, setUp) => {
    const { roleId, entry } = await setUp();
    await shareLink(member(roleId));
    const refusal = expect.stringMatching(/in use by 1 share link\..*drive settings/);
    for (const force of [false, true]) {
      expect((await undo(entry, { force, dryRun: true })).body).toMatchObject({ preview: { canExecute: false, reason: refusal } });
      const { status, body } = await undo(entry, { force });
      expect([status, body.error]).toEqual([400, refusal]);
    }
    expect(await exists(roleId)).toBe(true);
  });

  it.each([['and nobody else holds it', false], ['but a share link holds it too', true]])('should undo the creation together with a member who was given the role since, %s', async (_when, linked) => {
    const { roleId, entry } = await created();
    const userId = await person(member(roleId));
    if (linked) await shareLink(member(roleId));
    await db.insert(activityLogs).values({
      userId: ownerId, actorEmail: 'owner@example.com', operation: 'member_add', resourceType: 'member', resourceId: userId, driveId,
      newValues: { role: 'MEMBER', customRoleId: roleId }, metadata: { targetUserId: userId }, timestamp: new Date(Date.now() + 1000),
    });
    const response = await rollbackToPoint(request('POST', { context: 'drive' }), { params: Promise.resolve({ activityId: entry }) });
    const body = await response.json();
    const members = await db.select({ held: driveMembers.customRoleId }).from(driveMembers).where(and(eq(driveMembers.driveId, driveId), eq(driveMembers.userId, userId)));
    expect({ status: response.status, body, role: await exists(roleId), members }).toEqual(linked
      ? { status: expect.any(Number), body: expect.anything(), role: true, members: [{ held: roleId }] }
      : { status: 200, body: expect.objectContaining({ success: true }), role: false, members: [] });
    if (linked) expect(JSON.stringify(body)).toMatch(/in use by 1 share link\./);
  });
});
