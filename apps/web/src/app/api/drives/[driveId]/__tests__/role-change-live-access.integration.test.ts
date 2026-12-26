/**
 * After a role change, and after its undo, people who can no longer view a page leave its live rooms. Real Postgres,
 * sessions, routes and permission checks; the realtime server is a stand-in that runs the real check of open rooms.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createId } from '@paralleldrive/cuid2';
import { db } from '@pagespace/db/db';
import { and, eq, inArray } from '@pagespace/db/operators';
import { users } from '@pagespace/db/schema/auth';
import { conversations } from '@pagespace/db/schema/conversations';
import { drives } from '@pagespace/db/schema/core';
import { driveMembers, driveRoles } from '@pagespace/db/schema/members';
import { activityLogs } from '@pagespace/db/schema/monitoring';
import { organizations, orgMembers, orgSubscriptions } from '@pagespace/db/schema/organizations';
import { factories } from '@pagespace/db/test/factories';
import { deleteDrives } from '@pagespace/db/test/cleanup';
import { sessionService } from '@pagespace/lib/auth/session-service';
import { credentialActor } from '@pagespace/lib/permissions/access-actor';
import { generateCSRFToken } from '@pagespace/lib/auth/csrf-utils';
import { conversationRoom } from '@pagespace/lib/realtime/rooms';
import { COOKIE_CONFIG } from '@/lib/auth/cookie-config';
import { ensureTestDb } from '@/test/ensure-test-db';
import { createFakeRealtime } from '@/test/fake-realtime';
import { POST as rollback } from '@/app/api/activities/[activityId]/rollback/route';
import { DELETE as removePageRole, PUT as setPageRole } from '@/app/api/pages/[pageId]/role-permissions/route';
import { pageSpaceTools } from '@/lib/ai/core/ai-tools';
import { rolePermissionService } from '@/services/api';
import { PATCH as changeMember } from '../members/[userId]/route';
import { POST as createRole } from '../roles/route';
import { DELETE as deleteRole, PATCH as changeRole } from '../roles/[roleId]/route';

type Row = Partial<typeof activityLogs.$inferInsert>;
const REALTIME = 'http://realtime.test';
const VIEW = { canView: true, canEdit: false, canShare: false };
const HIDDEN = { canView: false, canEdit: false, canShare: false };
const seeded: string[] = [];
let realtime: ReturnType<typeof createFakeRealtime>;
let realtimeStatus: number;
let ownerId: string;
let personId: string;
let driveId: string;
let privatePageId: string;
let openPageId: string;
let conversationId: string;
let headers: Record<string, string>;

async function user() {
  const { id } = await factories.createUser();
  seeded.push(id);
  return id;
}

beforeAll(ensureTestDb);
beforeEach(async () => {
  [ownerId, personId] = [await user(), await user()];
  driveId = (await factories.createDrive(ownerId)).id;
  privatePageId = (await factories.createPage(driveId, { isPrivate: true })).id;
  openPageId = (await factories.createPage(driveId)).id;
  conversationId = createId();
  await db.insert(conversations).values({ id: conversationId, userId: ownerId, type: 'page', contextId: privatePageId });
  const token = await sessionService.createSession({ userId: ownerId, type: 'user', scopes: ['*'], expiresInMs: 3_600_000, authentication: null });
  const claims = await sessionService.validateSession(token);
  headers = {
    cookie: `${COOKIE_CONFIG.session.name}=${token}`, 'content-type': 'application/json',
    'x-csrf-token': generateCSRFToken(claims!.sessionId), origin: process.env.WEB_APP_URL ?? 'http://localhost',
  };
  realtime = createFakeRealtime();
  realtimeStatus = 200;
  vi.stubEnv('INTERNAL_REALTIME_URL', REALTIME);
  vi.stubGlobal('fetch', vi.fn(async (input: string | URL, init?: RequestInit) => {
    const url = String(input);
    if (new URL(url).origin !== REALTIME) throw new Error(`Unexpected request to ${url}`);
    if (realtimeStatus === 200) await realtime.receive(url.slice(REALTIME.length), JSON.parse(String(init?.body)));
    return Response.json({ success: true, kickedCount: 0, rooms: [] }, { status: realtimeStatus });
  }));
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});
afterAll(async () => {
  await db.delete(activityLogs).where(inArray(activityLogs.userId, seeded));
  await deleteDrives(inArray(drives.ownerId, seeded));
  await db.delete(orgSubscriptions).where(inArray(orgSubscriptions.orgId, db.select({ id: organizations.id }).from(organizations).where(inArray(organizations.ownerId, seeded))));
  await db.delete(organizations).where(inArray(organizations.ownerId, seeded));
  await db.delete(users).where(inArray(users.id, seeded));
});

const request = (method: string, body?: object) => new Request('http://localhost/api/x', { method, headers, body: body && JSON.stringify(body) });
const join = (role: 'ADMIN' | 'MEMBER', customRoleId: string | null = null, userId = personId) =>
  factories.createDriveMember(driveId, userId, { role, customRoleId, acceptedAt: new Date() });
async function role(permissions: Record<string, typeof VIEW>, driveWidePermissions: typeof VIEW | null = null): Promise<string> {
  const id = createId();
  await db.insert(driveRoles).values({ id, driveId, name: id, permissions, driveWidePermissions, updatedAt: new Date() });
  return id;
}
const openAll = () => realtime.openAll([driveId], seeded);
/** Everyone has open what they can view before the change. */
const withPagesOpen = <A extends unknown[]>(change: (...args: A) => Promise<Response>) => async (...args: A): Promise<Response> => {
  await openAll();
  return change(...args);
};
const patchMember = withPagesOpen((body: object) => changeMember(request('PATCH', { permissions: [], ...body }), { params: Promise.resolve({ driveId, userId: personId }) }));
const patchRole = withPagesOpen((roleId: string, body: object) => changeRole(request('PATCH', body), { params: Promise.resolve({ driveId, roleId }) }));
const removeRole = withPagesOpen((roleId: string) => deleteRole(new Request('http://localhost/api/x?confirmed=true', { method: 'DELETE', headers }), { params: Promise.resolve({ driveId, roleId }) }));
const onPage = () => ({ params: Promise.resolve({ pageId: privatePageId }) });
/** Run one of the AI role tools as the owner. */
const tool = async (name: 'set_role_page_permissions' | 'remove_role_page_permissions' | 'set_role_drive_wide_permissions' | 'update_drive_role' | 'delete_drive_role', input: object): Promise<Response> => {
  const execute = pageSpaceTools[name].execute as unknown as (input: object, options: object) => Promise<{ success: boolean }>;
  await openAll();
  const result = await execute({ driveId, ...input }, { toolCallId: 'call', messages: [], experimental_context: { userId: ownerId, accessActor: credentialActor(ownerId, null) } });
  return Response.json(result, { status: result.success ? 200 : 500 });
};
/** Undo a change that the log describes. */
async function undo(row: Row): Promise<Response> {
  const id = createId();
  await db.insert(activityLogs).values({ id, userId: ownerId, actorEmail: 'actor@example.com', operation: 'update', resourceType: 'role', resourceId: driveId, driveId, ...row });
  await openAll();
  return rollback(request('POST', { context: 'drive' }), { params: Promise.resolve({ activityId: id }) });
}
const promoted = (): Row => ({
  operation: 'member_role_change', resourceType: 'member', resourceId: personId,
  previousValues: { role: 'MEMBER' }, newValues: { role: 'ADMIN' }, metadata: { targetUserId: personId },
});

const kicks = () => realtime.kicks;
const kickedFrom = (room: string) => realtime.kickedFrom(room);

describe.each<[string, (permissions?: object[]) => Promise<Response>]>([
  ['making an admin a member', (permissions = []) => patchMember({ role: 'MEMBER', permissions })],
  ['undoing that a member became an admin', () => undo(promoted())],
])('%s', (_name, change) => {
  it('should close the private pages and their conversations, and nothing else', async () => {
    await join('ADMIN');
    const second = await factories.createPage(driveId, { isPrivate: true });
    expect((await change()).status).toBe(200);
    for (const room of [privatePageId, second.id, conversationRoom(conversationId)]) expect(kickedFrom(room)).toEqual([personId]);
    expect(kickedFrom(openPageId)).toEqual([]);
    expect(kickedFrom(`drive:${driveId}`)).toEqual([]);
    // One request, however many pages closed
    expect(realtime.rechecks).toEqual([driveId]);
  });

  it('should leave them on a page they have a permission of their own on', async () => {
    await join('ADMIN');
    await factories.createPagePermission(privatePageId, personId);
    expect((await change([{ pageId: privatePageId, ...VIEW }])).status).toBe(200);
    expect(kicks()).toEqual([]);
  });

  it('should succeed when the realtime server fails', async () => {
    await join('ADMIN');
    realtimeStatus = 500;
    expect((await change()).status).toBe(200);
    expect((await db.select({ role: driveMembers.role }).from(driveMembers).where(and(eq(driveMembers.driveId, driveId), eq(driveMembers.userId, personId))))[0].role).toBe('MEMBER');
  });
});

describe('a member who gets another custom role', () => {
  it('should leave a page that the new role hides and one that only the old role showed', async () => {
    const showing = await role({ [privatePageId]: VIEW });
    const hiding = await role({ [openPageId]: HIDDEN });
    await join('MEMBER', showing);
    expect((await patchMember({ role: 'MEMBER', customRoleId: hiding })).status).toBe(200);
    expect([kickedFrom(privatePageId), kickedFrom(openPageId)]).toEqual([[personId], [personId]]);
  });

  it('should leave a page when only their own permission on it ends', async () => {
    await join('MEMBER');
    await factories.createPagePermission(privatePageId, personId);
    expect((await patchMember({ role: 'MEMBER' })).status).toBe(200);
    expect(kickedFrom(privatePageId)).toEqual([personId]);
  });

  it('should leave nothing when they become an admin', async () => {
    await join('MEMBER');
    expect((await patchMember({ role: 'ADMIN' })).status).toBe(200);
    expect(kicks()).toEqual([]);
  });
});

describe('a custom role', () => {
  let roleId: string;
  let guestId: string;
  beforeEach(async () => {
    roleId = await role({ [privatePageId]: VIEW });
    await join('MEMBER', roleId);
    // Holds the role too, and has a permission of their own on the page; a member without the role never had the page
    guestId = await user();
    await join('MEMBER', roleId, guestId);
    await factories.createPagePermission(privatePageId, guestId);
    await join('MEMBER', null, await user());
  });

  it.each<[string, () => Promise<Response>]>([
    ['that no longer names a page', () => patchRole(roleId, { permissionsPatch: { [privatePageId]: null } })],
    ['that hides a page', () => patchRole(roleId, { permissions: { [privatePageId]: HIDDEN } })],
    ['that is deleted', () => removeRole(roleId)],
    ['that the share dialog hides a page from', withPagesOpen(() => setPageRole(request('PUT', { roleId, canView: false }), onPage()))],
    ['that the share dialog takes off a page', withPagesOpen(() => removePageRole(request('DELETE', { roleId }), onPage()))],
    ['that an AI tool hides a page from', () => tool('set_role_page_permissions', { roleId, pageId: privatePageId, ...HIDDEN })],
    ['that an AI tool takes off a page', () => tool('remove_role_page_permissions', { roleId, pageId: privatePageId })],
  ])('%s should close the page only for those who had it through the role', async (_name, change) => {
    expect((await change()).status).toBe(200);
    expect(kickedFrom(privatePageId)).toEqual([personId]);
    expect(kickedFrom(conversationRoom(conversationId))).toEqual([personId]);
    // One request, however many pages closed
    expect(realtime.rechecks).toEqual([driveId]);
  });

  it('should answer the share dialog to try again when Postgres ended the write to break a deadlock', async () => {
    const deadlock = Object.assign(new Error('deadlock detected'), { code: '40P01' });
    const failing = [
      vi.spyOn(rolePermissionService, 'setRolePagePermission').mockRejectedValueOnce(deadlock),
      vi.spyOn(rolePermissionService, 'removeRolePagePermission').mockRejectedValueOnce(deadlock),
    ];
    for (const answer of [await setPageRole(request('PUT', { roleId, canView: false }), onPage()), await removePageRole(request('DELETE', { roleId }), onPage())]) {
      expect(answer.status).toBe(503);
      expect((await answer.json()).error).toBe('Something else changed at the same time. Try again.');
    }
    for (const spy of failing) spy.mockRestore();
  });

  it('that is in use should close nothing when an AI tool or an undo would delete it', async () => {
    expect((await tool('delete_drive_role', { roleId })).status).toBe(500);
    expect((await undo({ resourceId: roleId, operation: 'create', previousValues: null, newValues: { permissions: { [privatePageId]: VIEW } } })).status).toBe(400);
    expect(kicks()).toEqual([]);
  });

  it('that gets another name should close nothing', async () => {
    expect((await patchRole(roleId, { name: 'Others' })).status).toBe(200);
    expect(realtime.rechecks).toEqual([]);
  });

  it.each<[string, () => Row]>([
    ['a change that named a page', () => ({ previousValues: { permissions: {} }, newValues: { permissions: { [privatePageId]: VIEW } } })],
  ])('should close the page when %s is undone', async (_name, row) => {
    expect((await undo({ resourceId: roleId, ...row() })).status).toBe(200);
    expect(kickedFrom(privatePageId)).toContain(personId);
    expect(kickedFrom(privatePageId)).not.toContain(guestId);
  });
});

describe('a custom role that hides the whole drive', () => {
  it.each<[string, (roleId: string) => Promise<Response>]>([
    ['the role route', (roleId) => patchRole(roleId, { driveWidePermissions: HIDDEN })],
    ['an AI tool for the drive', (roleId) => tool('set_role_drive_wide_permissions', { roleId, ...HIDDEN })],
    ['an AI tool for the role', (roleId) => tool('update_drive_role', { roleId, driveWidePermissions: HIDDEN })],
  ])('should close every page it does not name for its holders, through %s', async (_name, change) => {
    const named = (await factories.createPage(driveId)).id;
    const roleId = await role({ [named]: VIEW }, VIEW);
    await join('MEMBER', roleId);
    const plain = await user();
    await join('MEMBER', null, plain);
    expect((await change(roleId)).status).toBe(200);
    expect(kickedFrom(openPageId)).toEqual([personId]);
    expect(kickedFrom(named)).toEqual([]);
    expect(kicks().some(({ userId }) => userId === plain)).toBe(false);
    // One request, however many pages closed
    expect(realtime.rechecks).toEqual([driveId]);
  });

  it('should close every page for a member who gets it', async () => {
    const roleId = await role({}, HIDDEN);
    await join('MEMBER');
    expect((await patchMember({ role: 'MEMBER', customRoleId: roleId })).status).toBe(200);
    expect(kickedFrom(openPageId)).toEqual([personId]);
  });

  it('should close the page it showed after an undo that leaves it hiding the drive', async () => {
    const roleId = await role({ [privatePageId]: VIEW }, HIDDEN);
    await join('MEMBER', roleId);
    expect((await undo({ resourceId: roleId, previousValues: { permissions: {} }, newValues: { permissions: { [privatePageId]: VIEW } } })).status).toBe(200);
    expect([kickedFrom(openPageId), kickedFrom(privatePageId)]).toEqual([[], [personId]]);
  });

  it('should close the pages it no longer names when it hid the drive before', async () => {
    const roleId = await role({ [privatePageId]: VIEW }, HIDDEN);
    await join('MEMBER', roleId);
    expect((await patchRole(roleId, { permissions: {} })).status).toBe(200);
    expect([kickedFrom(openPageId), kickedFrom(privatePageId)]).toEqual([[], [personId]]);
  });
});

describe("another default role on an organization's open drive", () => {
  it.each<[string, (former: string) => Promise<Response>]>([
    ['is created', withPagesOpen(() => createRole(request('POST', { name: 'New default', isDefault: true, permissions: {} }), { params: Promise.resolve({ driveId }) }))],
    ['is chosen', async () => patchRole(await role({}), { isDefault: true })],
    ['comes back by an undo', async () => undo({ resourceId: await role({}), previousValues: { isDefault: true }, newValues: { isDefault: false } })],
    ['is the one from before, after an undo', async (former) => undo({ resourceId: former, previousValues: { isDefault: false }, newValues: { isDefault: true }, metadata: { replacedDefaultRoleId: await role({}) } })],
    ['is none at all, after an undo', (former) => undo({ resourceId: former, previousValues: { isDefault: false }, newValues: { isDefault: true } })],
  ])('should close what the former one named for people without a role of their own, when it %s', async (_name, change) => {
    const orgId = createId();
    await db.insert(organizations).values({ id: orgId, name: 'An org', slug: `o-${createId()}`, ownerId });
    await db.insert(orgMembers).values([{ orgId, userId: ownerId, role: 'OWNER' }, { orgId, userId: personId, role: 'MEMBER' }]);
    await factories.createOrgSubscription(orgId, { status: 'active' });
    await db.update(drives).set({ orgId, orgVisibility: 'OPEN' }).where(eq(drives.id, driveId));
    const former = await role({ [privatePageId]: VIEW });
    await db.update(driveRoles).set({ isDefault: true }).where(eq(driveRoles.id, former));
    expect((await change(former)).ok).toBe(true);
    expect(kickedFrom(privatePageId)).toEqual([personId]);
    expect(kickedFrom(openPageId)).toEqual([]);
  });
});
