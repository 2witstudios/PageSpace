/**
 * Undoing what the role routes did, through the log entries they write. Real Postgres, sessions, routes and permission
 * checks.
 */
// The tools' index first: a tool file on its own runs into a circle of imports
import '@/lib/ai/core/ai-tools';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createId } from '@paralleldrive/cuid2';
import { db } from '@pagespace/db/db';
import { and, desc, eq, inArray, sql } from '@pagespace/db/operators';
import { users } from '@pagespace/db/schema/auth';
import { drives } from '@pagespace/db/schema/core';
import { driveMembers, driveRoles } from '@pagespace/db/schema/members';
import { activityLogs } from '@pagespace/db/schema/monitoring';
import { organizations, orgMembers, orgSubscriptions } from '@pagespace/db/schema/organizations';
import { factories } from '@pagespace/db/test/factories';
import { deleteDrives } from '@pagespace/db/test/cleanup';
import { sessionService } from '@pagespace/lib/auth/session-service';
import { generateCSRFToken } from '@pagespace/lib/auth/csrf-utils';
import { ORG_LAPSED_CODE, ORG_LAPSED_MESSAGE } from '@pagespace/lib/organizations/status';
import { credentialActor } from '@pagespace/lib/permissions/access-actor';
import { getUserAccessLevel, getUsersWhoCanViewPage } from '@pagespace/lib/permissions/permissions';
import { createDriveRole, deleteDriveRole, updateDriveRole } from '@pagespace/lib/services/drive-role-service';
import { COOKIE_CONFIG } from '@/lib/auth/cookie-config';
import type { ToolExecutionContext } from '@/lib/ai/core/types';
import { roleManagementTools } from '@/lib/ai/tools/role-management-tools';
import { defaultRollbackDeps } from '@/services/api/rollback/deps';
import { redoRoleChange } from '@/services/api/rollback/redo-executors';
import { rollbackRoleChange } from '@/services/api/rollback/rollback-executors';
import type { ActivityLogForRollback } from '@/services/api/rollback/types';
import { ensureTestDb } from '@/test/ensure-test-db';
import { POST as rollback } from '@/app/api/activities/[activityId]/rollback/route';
import { ROLE_NAME_TAKEN_MESSAGE, ROLE_NOT_RECORDED_MESSAGE } from '@/services/api/rollback/direct-rules';
import { DELETE as clearRoleOnPage, PUT as setRoleOnPage } from '@/app/api/pages/[pageId]/role-permissions/route';
import { POST as createRole } from '../roles/route';
import { DELETE as deleteRole, PATCH as changeRole } from '../roles/[roleId]/route';

const VIEW = { canView: true, canEdit: false, canShare: false };
const EDIT = { canView: true, canEdit: true, canShare: false };
const HIDDEN = { canView: false, canEdit: false, canShare: false };
const seeded: string[] = [];
let ownerId: string;
let driveId: string;
let pageId: string;
let headers: Record<string, string>;

beforeAll(ensureTestDb);
beforeEach(async () => {
  ownerId = (await factories.createUser()).id;
  seeded.push(ownerId);
  driveId = (await factories.createDrive(ownerId)).id;
  pageId = (await factories.createPage(driveId)).id;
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
  const orgs = db.select({ id: organizations.id }).from(organizations).where(inArray(organizations.ownerId, seeded));
  await db.delete(orgSubscriptions).where(inArray(orgSubscriptions.orgId, orgs));
  await db.delete(organizations).where(inArray(organizations.ownerId, seeded));
  await db.delete(users).where(inArray(users.id, seeded));
});

const request = (method: string, body?: object) => new Request('http://localhost/api/x', { method, headers, body: body && JSON.stringify(body) });
const onRole = (roleId: string) => ({ params: Promise.resolve({ driveId, roleId }) });
async function role(values: Partial<typeof driveRoles.$inferInsert> = {}): Promise<string> {
  const id = createId();
  await db.insert(driveRoles).values({ id, driveId, name: id, permissions: { [pageId]: VIEW }, updatedAt: new Date(), ...values });
  return id;
}
async function create(more: object = {}): Promise<string> {
  const response = await createRole(request('POST', { ...more, name: 'Readers', permissions: { [pageId]: VIEW }, driveWidePermissions: EDIT }), { params: Promise.resolve({ driveId }) });
  return (await response.json()).role.id;
}
const roleNow = async (roleId: string) =>
  (await db.select({ permissions: driveRoles.permissions, driveWide: driveRoles.driveWidePermissions, name: driveRoles.name }).from(driveRoles).where(eq(driveRoles.id, roleId)))[0];
/** The entry the route logged for its change; it is written after the answer. */
const logged = (roleId: string, operation: typeof activityLogs.$inferSelect['operation']): Promise<string> => vi.waitFor(async () => {
  const [row] = await db.select({ id: activityLogs.id }).from(activityLogs)
    .where(and(eq(activityLogs.resourceId, roleId), eq(activityLogs.operation, operation))).orderBy(desc(activityLogs.timestamp)).limit(1);
  if (!row) throw new Error('Not logged yet');
  return row.id;
}, { timeout: 5000 });
/** The entry as the routes wrote it before they logged permissions in full: only whether the role had any access to a page. */
async function asBefore(entryId: string): Promise<string> {
  const [row] = await db.select({ previousValues: activityLogs.previousValues, newValues: activityLogs.newValues }).from(activityLogs).where(eq(activityLogs.id, entryId));
  const summarized = (values: Record<string, unknown> | null) => values && 'permissions' in values
    ? { permissions: Object.fromEntries(Object.entries(values.permissions as Record<string, typeof VIEW>).map(([id, { canView, canEdit, canShare }]) => [id, canView || canEdit || canShare])) }
    : null;
  await db.update(activityLogs).set({ previousValues: summarized(row.previousValues), newValues: summarized(row.newValues) }).where(eq(activityLogs.id, entryId));
  return entryId;
}
const undo = async (activityId: string, options: object = {}) => {
  const response = await rollback(request('POST', { context: 'drive', ...options }), { params: Promise.resolve({ activityId }) });
  return { status: response.status, body: await response.json() };
};

describe('undoing a change that the role route logged', () => {
  let waitingId: string;

  it('should restore the page permissions in full, and a redo should apply the change again', async () => {
    const roleId = await role();
    expect((await changeRole(request('PATCH', { permissionsPatch: { [pageId]: EDIT } }), onRole(roleId))).status).toBe(200);
    expect((await undo(await logged(roleId, 'update'))).status).toBe(200);
    expect((await roleNow(roleId)).permissions).toEqual({ [pageId]: VIEW });
    expect((await undo(await logged(roleId, 'rollback'))).status).toBe(200);
    expect((await roleNow(roleId)).permissions).toEqual({ [pageId]: EDIT });
  });

  it.each<[string, (roleId: string) => Promise<Response>]>([
    ['sets', (roleId) => setRoleOnPage(request('PUT', { roleId, ...EDIT }), { params: Promise.resolve({ pageId }) })],
    ['removes', (roleId) => clearRoleOnPage(request('DELETE', { roleId }), { params: Promise.resolve({ pageId }) })],
  ])('should do the same for what the share dialog %s', async (_does, share) => {
    const roleId = await role();
    expect((await share(roleId)).status).toBe(200);
    const changed = (await roleNow(roleId)).permissions;
    expect(changed).not.toEqual({ [pageId]: VIEW });
    expect((await undo(await logged(roleId, 'update'))).status).toBe(200);
    expect((await roleNow(roleId)).permissions).toEqual({ [pageId]: VIEW });
    expect((await undo(await logged(roleId, 'rollback'))).status).toBe(200);
    expect((await roleNow(roleId)).permissions).toEqual(changed);
  });

  it('should restore the permissions for the whole drive, and leave the pages alone', async () => {
    const roleId = await role({ driveWidePermissions: VIEW });
    expect((await changeRole(request('PATCH', { driveWidePermissions: null }), onRole(roleId))).status).toBe(200);
    await db.update(driveRoles).set({ permissions: { [pageId]: EDIT } }).where(eq(driveRoles.id, roleId));
    expect((await undo(await logged(roleId, 'update'))).status).toBe(200);
    expect(await roleNow(roleId)).toMatchObject({ driveWide: VIEW, permissions: { [pageId]: EDIT } });
  });

  it('should bring back a deleted role with its permissions', async () => {
    const roleId = await role({ driveWidePermissions: VIEW });
    expect((await deleteRole(request('DELETE'), onRole(roleId))).status).toBe(200);
    expect((await undo(await logged(roleId, 'delete'))).status).toBe(200);
    // Its own name too, which this test's roles take from their id
    expect(await roleNow(roleId)).toEqual({ name: roleId, driveWide: VIEW, permissions: { [pageId]: VIEW } });
  });

  it('should delete a created role, and a redo should bring it back with its permissions', async () => {
    const roleId = await create();
    expect((await undo(await logged(roleId, 'create'))).status).toBe(200);
    expect(await roleNow(roleId)).toBeUndefined();
    expect((await undo(await logged(roleId, 'rollback'))).status).toBe(200);
    expect(await roleNow(roleId)).toMatchObject({ name: 'Readers', driveWide: EDIT, permissions: { [pageId]: VIEW } });
  });

  it("should bring a role's name, description, colour, default and position back after its deletion, and after its creation is redone", async () => {
    await role({ position: 3 });
    const look = { description: 'Reads along', color: 'blue', isDefault: true };
    const roleId = await create(look);
    const row = async () => (await db
      .select({ name: driveRoles.name, description: driveRoles.description, color: driveRoles.color, isDefault: driveRoles.isDefault, position: driveRoles.position })
      .from(driveRoles).where(eq(driveRoles.id, roleId)))[0];
    const whole = { name: 'Readers', ...look, position: 4 };
    const creation = await logged(roleId, 'create');
    expect((await db.select({ values: activityLogs.newValues }).from(activityLogs).where(eq(activityLogs.id, creation)))[0].values).toMatchObject(whole);
    expect((await undo(creation)).status).toBe(200);
    expect(await row()).toBeUndefined();
    expect((await undo(await logged(roleId, 'rollback'))).status).toBe(200);
    expect(await row()).toEqual(whole);
    expect((await deleteRole(request('DELETE'), onRole(roleId))).status).toBe(200);
    expect((await undo(await logged(roleId, 'delete'))).status).toBe(200);
    expect(await row()).toEqual(whole);
  });

  it('should restore only the name when only that changed, and a redo should too', async () => {
    const roleId = await role({ name: 'Readers' });
    expect((await changeRole(request('PATCH', { name: 'Others' }), onRole(roleId))).status).toBe(200);
    await db.update(driveRoles).set({ permissions: { [pageId]: EDIT } }).where(eq(driveRoles.id, roleId));
    expect((await undo(await logged(roleId, 'update'))).status).toBe(200);
    expect(await roleNow(roleId)).toMatchObject({ name: 'Readers', permissions: { [pageId]: EDIT } });
    await db.update(driveRoles).set({ permissions: {} }).where(eq(driveRoles.id, roleId));
    expect((await undo(await logged(roleId, 'rollback'))).status).toBe(200);
    expect(await roleNow(roleId)).toMatchObject({ name: 'Others', permissions: {} });
  });

  it('should keep what was changed after an undo when that undo is undone', async () => {
    const roleId = await role({ driveWidePermissions: VIEW });
    expect((await changeRole(request('PATCH', { permissionsPatch: { [pageId]: EDIT } }), onRole(roleId))).status).toBe(200);
    expect((await undo(await logged(roleId, 'update'))).status).toBe(200);
    const undone = await logged(roleId, 'rollback');
    expect((await changeRole(request('PATCH', { driveWidePermissions: HIDDEN, name: 'Others', color: 'blue' }), onRole(roleId))).status).toBe(200);
    expect((await undo(undone)).status).toBe(200);
    expect(await roleNow(roleId)).toEqual({ name: 'Others', driveWide: HIDDEN, permissions: { [pageId]: EDIT } });
  });

  it.each<[string, () => Promise<Response>, 'update' | 'delete']>([
    ['an edit', () => changeRole(request('PATCH', { permissions: {} }), onRole(waitingId)), 'update'],
    ['a deletion', () => deleteRole(request('DELETE'), onRole(waitingId)), 'delete'],
  ])('should go back to what the role was when %s that had to wait for another edit was written', async (_what, change, operation) => {
    waitingId = await role();
    let waiting: Promise<Response> | undefined;
    await db.transaction(async (tx) => {
      await tx.update(driveRoles).set({ permissions: { [pageId]: EDIT } }).where(eq(driveRoles.id, waitingId));
      waiting = change();
      await vi.waitFor(async () => {
        const { rows } = await db.execute(sql`SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`);
        expect(rows.length).toBeGreaterThan(0);
      }, { timeout: 5000 });
    });
    expect((await waiting!).status).toBe(200);
    expect((await undo(await logged(waitingId, operation))).status).toBe(200);
    expect((await roleNow(waitingId)).permissions).toEqual({ [pageId]: EDIT });
  });

  it.each<[string, (roleId: string) => Promise<Response>, 'update' | 'delete']>([
    ['no longer the default', (roleId) => changeRole(request('PATCH', { isDefault: false }), onRole(roleId)), 'update'],
    ['deleted', (roleId) => deleteRole(request('DELETE'), onRole(roleId)), 'delete'],
  ])('should make a role that was %s the only default again', async (_what, change, operation) => {
    const roleId = await role({ isDefault: true });
    expect((await change(roleId)).status).toBe(200);
    await role({ isDefault: true });
    expect((await undo(await logged(roleId, operation))).status).toBe(200);
    const defaults = await db.select({ id: driveRoles.id }).from(driveRoles).where(and(eq(driveRoles.driveId, driveId), eq(driveRoles.isDefault, true)));
    expect(defaults).toEqual([{ id: roleId }]);
  });
});

describe('undoing that a role became the default', () => {
  const defaults = async () => (await db.select({ id: driveRoles.id }).from(driveRoles).where(and(eq(driveRoles.driveId, driveId), eq(driveRoles.isDefault, true)))).map(({ id }) => id);
  /** Undo the entry, and return the entry of that undo. */
  const undoOf = async (activityId: string) => {
    expect(await undo(activityId)).toMatchObject({ status: 200 });
    return vi.waitFor(async () => {
      const [row] = await db.select({ id: activityLogs.id }).from(activityLogs).where(eq(activityLogs.rollbackFromActivityId, activityId)).limit(1);
      if (!row) throw new Error('Not logged yet');
      return row.id;
    });
  };

  it.each<[string, () => Promise<{ roleId: string; entry: string }>]>([
    ['by an edit', async () => {
      const roleId = await role();
      expect((await changeRole(request('PATCH', { isDefault: true }), onRole(roleId))).status).toBe(200);
      return { roleId, entry: await logged(roleId, 'update') };
    }],
    ['when it was created', async () => {
      const roleId = await create({ isDefault: true });
      return { roleId, entry: await logged(roleId, 'create') };
    }],
  ])('should make the former one the default again when it happened %s, and a redo should take it back', async (_how, change) => {
    const former = await role({ isDefault: true });
    const { roleId, entry } = await change();
    expect(await defaults()).toEqual([roleId]);
    const undone = await undoOf(entry);
    expect(await defaults()).toEqual([former]);
    await undoOf(undone);
    expect(await defaults()).toEqual([roleId]);
  });

  it('should still know the former one when the redo is undone', async () => {
    const former = await role({ isDefault: true });
    const roleId = await role();
    expect((await changeRole(request('PATCH', { isDefault: true }), onRole(roleId))).status).toBe(200);
    await undoOf(await undoOf(await undoOf(await logged(roleId, 'update'))));
    expect(await defaults()).toEqual([former]);
  });

  it('should leave the default alone that was chosen since', async () => {
    await role({ isDefault: true });
    const [roleId, later] = [await role(), await role()];
    for (const id of [roleId, later]) expect((await changeRole(request('PATCH', { isDefault: true }), onRole(id))).status).toBe(200);
    expect((await undo(await logged(roleId, 'update'), { force: true })).status).toBe(200);
    expect(await defaults()).toEqual([later]);
  });

  it('should leave no default when the former one is gone', async () => {
    const former = await role({ isDefault: true });
    const roleId = await role();
    expect((await changeRole(request('PATCH', { isDefault: true }), onRole(roleId))).status).toBe(200);
    await db.delete(driveRoles).where(eq(driveRoles.id, former));
    expect((await undo(await logged(roleId, 'update'))).status).toBe(200);
    expect(await defaults()).toEqual([]);
  });
});

describe("the default role of an organization's open drive", () => {
  /** The drive's roles by id, and whether each is the default. */
  const roles = async () => Object.fromEntries((await db.select({ id: driveRoles.id, isDefault: driveRoles.isDefault }).from(driveRoles)
    .where(eq(driveRoles.driveId, driveId))).map(({ id, isDefault }) => [id, isDefault]));
  const undos = (entry: string) => db.select({ id: activityLogs.id }).from(activityLogs).where(eq(activityLogs.rollbackFromActivityId, entry));
  let orgId: string;

  beforeEach(async () => {
    vi.stubEnv('DEPLOYMENT_MODE', 'cloud');
    orgId = createId();
    await db.insert(organizations).values({ id: orgId, name: 'Northwind', slug: `nw-${orgId}`, ownerId });
    await factories.createOrgSubscription(orgId, { status: 'active' });
    await db.update(drives).set({ orgId, orgVisibility: 'OPEN' }).where(eq(drives.id, driveId));
  });
  afterEach(() => vi.unstubAllEnvs());

  const makeDefault = async (roleId: string) => {
    expect((await changeRole(request('PATCH', { isDefault: true }), onRole(roleId))).status).toBe(200);
    return logged(roleId, 'update');
  };
  const remove = async (roleId: string) => {
    expect((await deleteRole(new Request('http://localhost/api/x?confirmed=true', { method: 'DELETE', headers }), onRole(roleId))).status).toBe(200);
    return logged(roleId, 'delete');
  };
  const endSubscription = () => db.update(orgSubscriptions).set({ status: 'canceled' }).where(eq(orgSubscriptions.orgId, orgId));

  it('should give a member without a row of their own the same access again when its deletion is undone', async () => {
    const memberId = (await factories.createUser()).id;
    seeded.push(memberId);
    await db.insert(orgMembers).values({ orgId, userId: memberId, role: 'MEMBER' });
    const channelId = (await factories.createPage(driveId, { type: 'CHANNEL' })).id;
    const access = () => Promise.all([channelId, pageId].map((id) => getUserAccessLevel(credentialActor(memberId, null), id)));
    const roleId = await role({ isDefault: true, driveWidePermissions: VIEW });
    const before = await access();
    expect(before[0]).toMatchObject(VIEW);
    const entry = await remove(roleId);
    // A member without a custom role can write in a channel
    expect((await access())[0]).toMatchObject(EDIT);
    expect((await undo(entry)).status).toBe(200);
    expect(await access()).toEqual(before);
    expect(await db.select({ id: driveMembers.id }).from(driveMembers).where(eq(driveMembers.userId, memberId))).toEqual([]);
  });

  it.each<[string, (roleId: string) => Promise<string>]>([
    ['its creation', (roleId) => logged(roleId, 'create')],
    ['its return', async (roleId) => {
      expect((await undo(await remove(roleId))).status).toBe(200);
      return logged(roleId, 'rollback');
    }],
  ])('should be refused as in use, in the preview and in the run, when an undo of %s would delete it', async (_what, change) => {
    const former = await role({ isDefault: true });
    const roleId = await create({ isDefault: true });
    const entry = await change(roleId);
    await db.update(activityLogs).set({ metadata: sql`coalesce(${activityLogs.metadata}, '{}'::jsonb) || ${JSON.stringify({ replacedDefaultRoleId: former })}::jsonb` }).where(eq(activityLogs.id, entry));
    const memberId = (await factories.createUser()).id;
    seeded.push(memberId);
    await db.insert(orgMembers).values({ orgId, userId: memberId, role: 'MEMBER' });
    const refusal = expect.stringContaining('in use by 1 person.');
    for (const force of [false, true]) {
      expect((await undo(entry, { force, dryRun: true })).body).toMatchObject({ preview: { canExecute: false, reason: refusal } });
      const { status, body } = await undo(entry, { force });
      expect([status, body.error]).toEqual([400, refusal]);
    }
    // The last check, inside the write: for a moment there would be two defaults if the former one came first.
    const [row] = await db.select().from(activityLogs).where(eq(activityLogs.id, entry));
    const activity = row as unknown as ActivityLogForRollback;
    await expect(db.transaction((tx) => {
      const deps = { ...defaultRollbackDeps(), db: tx as unknown as typeof db };
      return activity.operation === 'create' ? rollbackRoleChange(deps, activity) : redoRoleChange(deps, activity, null, 'delete');
    })).rejects.toThrow('in use by 1 person.');
    expect(await roles()).toEqual({ [former]: false, [roleId]: true });
  });

  it.each<[string, () => Promise<string>]>([
    ['the former default', async () => {
      await role({ isDefault: true, driveWidePermissions: EDIT });
      return makeDefault(await role({ driveWidePermissions: VIEW }));
    }],
    ['a deleted default', async () => remove(await role({ isDefault: true, driveWidePermissions: EDIT }))],
  ])('should not change when the subscription has ended and an undo would bring back %s, which gives more', async (_which, change) => {
    const entry = await change();
    await endSubscription();
    const before = await roles();
    const { status, body } = await undo(entry);
    expect([status, body.code, body.error]).toEqual([402, ORG_LAPSED_CODE, ORG_LAPSED_MESSAGE]);
    expect(await roles()).toEqual(before);
    expect(await undos(entry)).toEqual([]);
  });

  const warnings = async (entry: string) => (await undo(entry, { dryRun: true })).body.preview.warnings;
  const NO_DEFAULT = 'The drive will have no default role. Everyone in the organization without a role here can then view every page that is not private.';

  it('should say before an undo that the drive will have none, when the former one is gone', async () => {
    const former = await role({ isDefault: true, driveWidePermissions: VIEW });
    const entry = await makeDefault(await role({ driveWidePermissions: VIEW }));
    expect(await warnings(entry)).toEqual([]);
    await db.delete(driveRoles).where(eq(driveRoles.id, former));
    expect(await warnings(entry)).toEqual([NO_DEFAULT]);
    await db.update(drives).set({ orgVisibility: 'RESTRICTED' }).where(eq(drives.id, driveId));
    expect(await warnings(entry)).toEqual([]);
  });

  it('should say before an undo which one it takes the place of', async () => {
    const entry = await remove(await role({ isDefault: true, driveWidePermissions: VIEW }));
    const holders = 'Whoever had this role when it was deleted does not get it back.';
    expect(await warnings(entry)).toEqual([holders]);
    await role({ name: 'Readers', isDefault: true, driveWidePermissions: VIEW });
    expect(await warnings(entry)).toEqual([holders, 'The default role is now “Readers”. It will no longer be the default.']);
  });

  it.each<[string, (roleId: string) => Promise<Response>]>([
    ["is below the organization's minimum", async (roleId) => {
      await db.update(organizations).set({ policies: { openDriveRoleFloor: 'edit' } }).where(eq(organizations.id, orgId));
      return changeRole(request('PATCH', { driveWidePermissions: VIEW }), onRole(roleId));
    }],
    ['gives more after the subscription has ended', async (roleId) => {
      await endSubscription();
      return changeRole(request('PATCH', { permissionsPatch: { [pageId]: { ...EDIT, canShare: true } } }), onRole(roleId));
    }],
  ])('should log nothing for a change that is refused because it %s', async (_why, change) => {
    const roleId = await role({ isDefault: true, driveWidePermissions: EDIT });
    const before = await roleNow(roleId);
    expect((await change(roleId)).ok).toBe(false);
    expect(await roleNow(roleId)).toEqual(before);
    expect(await db.select({ id: activityLogs.id }).from(activityLogs).where(eq(activityLogs.resourceId, roleId))).toEqual([]);
  });

  it.each<[string, (roleId: string, id: string) => Promise<boolean>]>([
    ['the role editor', async (roleId, id) => {
      const response = await changeRole(request('PATCH', { permissionsPatch: { [id]: null } }), onRole(roleId));
      if (!response.ok) expect([response.status, await response.json()]).toEqual([402, { error: ORG_LAPSED_MESSAGE, code: ORG_LAPSED_CODE }]);
      return response.ok;
    }],
    ['the share dialog', async (roleId, id) => {
      const response = await clearRoleOnPage(request('DELETE', { roleId }), { params: Promise.resolve({ pageId: id }) });
      if (!response.ok) expect([response.status, await response.json()]).toEqual([402, { error: ORG_LAPSED_MESSAGE, code: ORG_LAPSED_CODE }]);
      return response.ok;
    }],
    ['the AI tool', async (roleId, id) => {
      const result = await roleManagementTools.remove_role_page_permissions.execute!(
        { driveId, roleId, pageId: id },
        { toolCallId: 'call', messages: [], experimental_context: { userId: ownerId, accessActor: credentialActor(ownerId, null) } as ToolExecutionContext },
      ) as { success: boolean; error?: string };
      if (!result.success) expect(result.error).toBe(ORG_LAPSED_MESSAGE);
      return result.success;
    }],
  ])('should keep a closed page listed through %s once the subscription has ended, unless the page is private', async (_through, unlist) => {
    const memberId = (await factories.createUser()).id;
    seeded.push(memberId);
    const secludedId = (await factories.createPage(driveId, { isPrivate: true })).id;
    const roleId = await role({ permissions: { [pageId]: HIDDEN, [secludedId]: HIDDEN } });
    await factories.createDriveMember(driveId, memberId, { role: 'MEMBER', customRoleId: roleId, acceptedAt: new Date() });
    await endSubscription();
    expect(await unlist(roleId, pageId)).toBe(false);
    expect((await roleNow(roleId)).permissions).toEqual({ [pageId]: HIDDEN, [secludedId]: HIDDEN });
    expect(await unlist(roleId, secludedId)).toBe(true);
    expect((await roleNow(roleId)).permissions).toEqual({ [pageId]: HIDDEN });
    await db.update(orgSubscriptions).set({ status: 'active' }).where(eq(orgSubscriptions.orgId, orgId));
    expect(await unlist(roleId, pageId)).toBe(true);
    expect((await roleNow(roleId)).permissions).toEqual({});
  });

  it('should be the former one again after an undo when the subscription has ended and that one gives less', async () => {
    const narrow = await role({ isDefault: true, driveWidePermissions: VIEW });
    const wide = await role({ driveWidePermissions: EDIT });
    const entry = await makeDefault(wide);
    await endSubscription();
    expect((await undo(entry)).status).toBe(200);
    expect(await roles()).toEqual({ [narrow]: true, [wide]: false });
  });
});

describe('a name that another role has now', () => {
  it.each<[string, (roleId: string) => Promise<string>]>([
    ['a rename', async (roleId) => {
      expect((await changeRole(request('PATCH', { name: 'Others' }), onRole(roleId))).status).toBe(200);
      return logged(roleId, 'update');
    }],
    ['a deletion', async (roleId) => {
      expect((await deleteRole(request('DELETE'), onRole(roleId))).status).toBe(200);
      return logged(roleId, 'delete');
    }],
  ])('should refuse to undo %s, also when forced', async (_what, change) => {
    const roleId = await role({ name: 'Readers' });
    const entry = await change(roleId);
    const before = await roleNow(roleId);
    await role({ name: 'Readers' });
    for (const force of [false, true]) {
      expect((await undo(entry, { force, dryRun: true })).body).toMatchObject({ preview: { canExecute: false, reason: ROLE_NAME_TAKEN_MESSAGE } });
      const { status, body } = await undo(entry, { force });
      expect([status, body.error]).toEqual([400, ROLE_NAME_TAKEN_MESSAGE]);
    }
    expect(await roleNow(roleId)).toEqual(before);
  });

  it('should also refuse a second role without a recorded name', async () => {
    const roleId = await role();
    expect((await deleteRole(request('DELETE'), onRole(roleId))).status).toBe(200);
    const entry = await logged(roleId, 'delete');
    await db.update(activityLogs).set({ previousValues: { permissions: {}, driveWidePermissions: null } }).where(eq(activityLogs.id, entry));
    await role({ name: 'Restored Role' });
    expect((await undo(entry)).body.error).toBe(ROLE_NAME_TAKEN_MESSAGE);
  });
});

describe('an older entry that does not hold the permissions in full', () => {
  const edit = async (roleId: string) => {
    expect((await changeRole(request('PATCH', { permissionsPatch: { [pageId]: EDIT } }), onRole(roleId))).status).toBe(200);
    return logged(roleId, 'update');
  };
  it.each<[string, boolean, (roleId: string) => Promise<string>]>([
    ['an edit', true, edit],
    ['an edit of a role that named no page', false, edit],
    ['the undo of an edit', true, async (roleId) => {
      expect((await undo(await edit(roleId))).status).toBe(200);
      return logged(roleId, 'rollback');
    }],
  ])('should be refused for %s, also when forced', async (_what, namesPage, change) => {
    const roleId = await role({ permissions: namesPage ? { [pageId]: VIEW } : {} });
    const id = await asBefore(await change(roleId));
    const before = await roleNow(roleId);
    for (const force of [false, true]) {
      expect((await undo(id, { force, dryRun: true })).body).toMatchObject({ preview: { canExecute: false, reason: ROLE_NOT_RECORDED_MESSAGE } });
      const { status, body } = await undo(id, { force });
      expect([status, body.error]).toEqual([400, ROLE_NOT_RECORDED_MESSAGE]);
    }
    expect(await roleNow(roleId)).toEqual(before);
  });

  it('should be refused for a new name, which then carried only the permissions', async () => {
    const roleId = await role();
    expect((await changeRole(request('PATCH', { name: 'Others' }), onRole(roleId))).status).toBe(200);
    const id = await logged(roleId, 'update');
    await db.update(activityLogs).set({ previousValues: { permissions: { [pageId]: true } }, newValues: null }).where(eq(activityLogs.id, id));
    expect((await undo(id, { force: true })).body.error).toBe(ROLE_NOT_RECORDED_MESSAGE);
    expect(await roleNow(roleId)).toMatchObject({ name: 'Others', permissions: { [pageId]: VIEW } });
  });

  it.each([['that named a page', true], ['that named none', false]])('should be refused for a deleted role %s', async (_what, namesPage) => {
    const roleId = await role(namesPage ? {} : { permissions: {} });
    expect((await deleteRole(request('DELETE'), onRole(roleId))).status).toBe(200);
    expect((await undo(await asBefore(await logged(roleId, 'delete')))).body.error).toBe(ROLE_NOT_RECORDED_MESSAGE);
    expect(await roleNow(roleId)).toBeUndefined();
  });

  it('should still delete the role when its creation is undone', async () => {
    const roleId = await create();
    expect((await undo(await asBefore(await logged(roleId, 'create')))).status).toBe(200);
    expect(await roleNow(roleId)).toBeUndefined();
  });
});

it('should give no access to a page whose stored entry is only true or false, and full access again once it is set', async () => {
  const personId = (await factories.createUser()).id;
  seeded.push(personId);
  const hidden = (await factories.createPage(driveId)).id;
  const roleId = await role({ driveWidePermissions: VIEW });
  await db.execute(sql`UPDATE drive_roles SET permissions = ${JSON.stringify({ [pageId]: true, [hidden]: false })}::jsonb WHERE id = ${roleId}`);
  await factories.createDriveMember(driveId, personId, { role: 'MEMBER', customRoleId: roleId, acceptedAt: new Date() });
  const actor = credentialActor(personId, null);
  expect([await getUserAccessLevel(actor, pageId), await getUserAccessLevel(actor, hidden)]).toEqual([null, null]);
  expect((await getUsersWhoCanViewPage(pageId, [personId])).size).toBe(0);
  expect((await changeRole(request('PATCH', { permissionsPatch: { [pageId]: EDIT } }), onRole(roleId))).status).toBe(200);
  expect(await getUserAccessLevel(actor, pageId)).toMatchObject({ canView: true, canEdit: true });
});

it.each([['with', VIEW], ['without', null]])('should keep such a page closed when the whole role %s permissions for the drive is saved, until the page is set', async (_with, driveWidePermissions) => {
  const personId = (await factories.createUser()).id;
  seeded.push(personId);
  const [hidden, shown] = [(await factories.createPage(driveId)).id, (await factories.createPage(driveId)).id];
  const roleId = await role({ driveWidePermissions });
  await db.execute(sql`UPDATE drive_roles SET permissions = ${JSON.stringify({ [hidden]: false, [shown]: true, [pageId]: VIEW })}::jsonb WHERE id = ${roleId}`);
  await factories.createDriveMember(driveId, personId, { role: 'MEMBER', customRoleId: roleId, acceptedAt: new Date() });
  const save = async (permissions: object) =>
    expect((await changeRole(request('PATCH', { name: 'Saved', permissions, driveWidePermissions }), onRole(roleId))).status).toBe(200);
  const viewable = async () => {
    const pageIds = [hidden, shown];
    const levels = await Promise.all(pageIds.map((id) => getUserAccessLevel(credentialActor(personId, null), id)));
    return pageIds.filter((_id, i) => levels[i]?.canView);
  };

  await save({});
  // An ordinary entry that the save leaves out goes, as before
  expect((await roleNow(roleId)).permissions).toEqual({ [hidden]: false, [shown]: true });
  expect(await viewable()).toEqual([]);
  await save({ [shown]: VIEW });
  expect((await roleNow(roleId)).permissions).toEqual({ [hidden]: false, [shown]: VIEW });
  expect(await viewable()).toEqual([shown]);
});

describe('a change whose entry cannot be written', () => {
  const failing = async () => { throw new Error('The log is full'); };

  it('should not be made', async () => {
    const roleId = await role();
    const before = await roleNow(roleId);
    await expect(updateDriveRole(driveId, roleId, { name: 'Other' }, failing)).rejects.toThrow('The log is full');
    await expect(deleteDriveRole(driveId, roleId, { log: failing })).rejects.toThrow('The log is full');
    await expect(createDriveRole(driveId, { name: 'New', permissions: {} }, failing)).rejects.toThrow('The log is full');
    expect(await roleNow(roleId)).toEqual(before);
    expect(await db.select({ id: driveRoles.id }).from(driveRoles).where(eq(driveRoles.driveId, driveId))).toEqual([{ id: roleId }]);
  });
});
