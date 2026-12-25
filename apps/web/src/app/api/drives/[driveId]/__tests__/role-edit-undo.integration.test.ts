/**
 * Undoing what the role routes did, through the log entries they write. Real Postgres, sessions, routes and permission
 * checks.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createId } from '@paralleldrive/cuid2';
import { db } from '@pagespace/db/db';
import { and, desc, eq, inArray } from '@pagespace/db/operators';
import { users } from '@pagespace/db/schema/auth';
import { drives } from '@pagespace/db/schema/core';
import { driveRoles } from '@pagespace/db/schema/members';
import { activityLogs } from '@pagespace/db/schema/monitoring';
import { factories } from '@pagespace/db/test/factories';
import { sessionService } from '@pagespace/lib/auth/session-service';
import { generateCSRFToken } from '@pagespace/lib/auth/csrf-utils';
import { COOKIE_CONFIG } from '@/lib/auth/cookie-config';
import { ensureTestDb } from '@/test/ensure-test-db';
import { POST as rollback } from '@/app/api/activities/[activityId]/rollback/route';
import { ROLE_NOT_RECORDED_MESSAGE } from '@/services/api/rollback/direct-rules';
import { POST as createRole } from '../roles/route';
import { DELETE as deleteRole, PATCH as changeRole } from '../roles/[roleId]/route';

type Row = Partial<typeof activityLogs.$inferInsert>;
const VIEW = { canView: true, canEdit: false, canShare: false };
const EDIT = { canView: true, canEdit: true, canShare: false };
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
  await db.delete(drives).where(inArray(drives.ownerId, seeded));
  await db.delete(users).where(inArray(users.id, seeded));
});

const request = (method: string, body?: object) => new Request('http://localhost/api/x', { method, headers, body: body && JSON.stringify(body) });
const onRole = (roleId: string) => ({ params: Promise.resolve({ driveId, roleId }) });
async function role(values: Partial<typeof driveRoles.$inferInsert> = {}): Promise<string> {
  const id = createId();
  await db.insert(driveRoles).values({ id, driveId, name: id, permissions: { [pageId]: VIEW }, updatedAt: new Date(), ...values });
  return id;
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
async function entry(roleId: string, row: Row): Promise<string> {
  const id = createId();
  await db.insert(activityLogs).values({ id, userId: ownerId, actorEmail: 'actor@example.com', operation: 'update', resourceType: 'role', resourceId: roleId, driveId, ...row });
  return id;
}
const undo = async (activityId: string, options: object = {}) => {
  const response = await rollback(request('POST', { context: 'drive', ...options }), { params: Promise.resolve({ activityId }) });
  return { status: response.status, body: await response.json() };
};

describe('undoing a change that the role route logged', () => {
  it('should restore the page permissions in full, and a redo should apply the change again', async () => {
    const roleId = await role();
    expect((await changeRole(request('PATCH', { permissionsPatch: { [pageId]: EDIT } }), onRole(roleId))).status).toBe(200);
    expect((await undo(await logged(roleId, 'update'))).status).toBe(200);
    expect((await roleNow(roleId)).permissions).toEqual({ [pageId]: VIEW });
    expect((await undo(await logged(roleId, 'rollback'))).status).toBe(200);
    expect((await roleNow(roleId)).permissions).toEqual({ [pageId]: EDIT });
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
    const created = await createRole(request('POST', { name: 'Readers', permissions: { [pageId]: VIEW }, driveWidePermissions: EDIT }), { params: Promise.resolve({ driveId }) });
    const roleId = (await created.json()).role.id;
    expect((await undo(await logged(roleId, 'create'))).status).toBe(200);
    expect(await roleNow(roleId)).toBeUndefined();
    expect((await undo(await logged(roleId, 'rollback'))).status).toBe(200);
    expect(await roleNow(roleId)).toMatchObject({ name: 'Readers', driveWide: EDIT, permissions: { [pageId]: VIEW } });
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

describe('an older entry that does not hold the permissions in full', () => {
  it.each<[string, () => Row]>([
    ['an edit', () => ({ previousValues: { permissions: { [pageId]: true }, driveWidePermissions: null }, newValues: { permissions: { [pageId]: false } } })],
    ['an edit of a role without pages', () => ({ previousValues: { permissions: {}, driveWidePermissions: null }, newValues: { permissions: { [pageId]: true } } })],
    ['a new name', () => ({ previousValues: { permissions: { [pageId]: true }, driveWidePermissions: null }, newValues: null })],
    ['a redo', () => ({ operation: 'rollback', rollbackSourceOperation: 'update', previousValues: { permissions: { [pageId]: true } }, newValues: { permissions: {} } })],
  ])('should be refused for %s, also when forced', async (_what, row) => {
    const roleId = await role();
    const id = await entry(roleId, row());
    for (const options of [{ dryRun: true }, { force: true, dryRun: true }]) {
      expect((await undo(id, options)).body).toMatchObject({ preview: { canExecute: false, reason: ROLE_NOT_RECORDED_MESSAGE } });
    }
    for (const options of [{}, { force: true }]) {
      const { status, body } = await undo(id, options);
      expect([status, body.error]).toEqual([400, ROLE_NOT_RECORDED_MESSAGE]);
    }
    expect((await roleNow(roleId)).permissions).toEqual({ [pageId]: VIEW });
  });

  it('should be refused for a deleted role', async () => {
    const roleId = createId();
    const id = await entry(roleId, { operation: 'delete', previousValues: { permissions: { [pageId]: true } } });
    expect((await undo(id)).body.error).toBe(ROLE_NOT_RECORDED_MESSAGE);
    expect(await roleNow(roleId)).toBeUndefined();
  });

  it('should still delete the role when its creation is undone', async () => {
    const roleId = await role();
    expect((await undo(await entry(roleId, { operation: 'create', previousValues: null, newValues: { permissions: { [pageId]: true } } }))).status).toBe(200);
    expect(await roleNow(roleId)).toBeUndefined();
  });
});
