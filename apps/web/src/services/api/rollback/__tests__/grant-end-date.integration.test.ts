// @vitest-environment node
/**
 * The day a page grant is to end survives undo and redo — REAL Postgres. Removing a grant records it, whether taken from
 * one page or with a removed member, and each way back writes it, from the JSON the log keeps.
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
import { drives, pages } from '@pagespace/db/schema/core';
import { pagePermissions } from '@pagespace/db/schema/members';
import { activityLogs } from '@pagespace/db/schema/monitoring';
import type { AuthResult } from '@/lib/auth';

const caller = vi.hoisted(() => ({ auth: null as unknown }));
vi.mock('@/lib/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/auth')>()),
  authenticateRequestWithOptions: vi.fn(async () => caller.auth),
}));
vi.mock('@pagespace/lib/audit/audit-log', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@pagespace/lib/audit/audit-log')>()),
  audit: vi.fn(),
  auditRequest: vi.fn(),
}));

import { DELETE as removeMember } from '@/app/api/drives/[driveId]/members/[userId]/route';
import { EnforcedAuthContext } from '@pagespace/lib/permissions/enforced-context';
import { revokePagePermission } from '@pagespace/lib/permissions/permission-mutations';
import type { ActivityLogForRollback } from '../../rollback-service';
import { defaultRollbackDeps } from '../deps';
import { redoPermissionChange } from '../redo-executors';
import { rollbackPermissionChange } from '../rollback-executors';

const END = new Date('2031-05-06T07:08:09.000Z');
const OTHER_DAY = new Date('2030-01-01T00:00:00.000Z');
const created = { userIds: [] as string[], driveIds: [] as string[] };
let dbAvailable = false;
let w: { owner: string; other: string; drive: string; page: string };

const revoke = async () => {
  const claims = {
    sessionId: createId(), userId: w.owner, userRole: 'user' as const, tokenVersion: 0, adminRoleVersion: 0,
    type: 'user' as const, scopes: ['*'], expiresAt: new Date(Date.now() + 60_000),
  };
  expect(await revokePagePermission(EnforcedAuthContext.fromSession(claims), { pageId: w.page, targetUserId: w.other })).toMatchObject({ ok: true, data: { revoked: true } });
};
const removeFromDrive = async () => {
  const request = new Request(`http://localhost/api/drives/${w.drive}/members/${w.other}`, { method: 'DELETE' });
  expect((await removeMember(request, { params: Promise.resolve({ driveId: w.drive, userId: w.other }) })).status).toBe(200);
};
const entry = (operation: string, previousValues: object | null) =>
  ({ operation, pageId: w.page, driveId: w.drive, metadata: { targetUserId: w.other }, previousValues, newValues: null }) as unknown as ActivityLogForRollback;
/** Values as the log keeps them. */
const asLogged = (values: object) => JSON.parse(JSON.stringify(values)) as Record<string, unknown>;
/** Undo the one removal, from the entry the log keeps of it. */
const undoRemoval = async () => {
  const removal = await vi.waitFor(async () => {
    const entries = await db.select().from(activityLogs).where(and(eq(activityLogs.pageId, w.page), eq(activityLogs.operation, 'permission_revoke')));
    expect(entries).toHaveLength(1);
    return entries[0];
  }, { timeout: 5_000 });
  await rollbackPermissionChange(defaultRollbackDeps(), removal as unknown as ActivityLogForRollback);
};
const grants = () => db.select().from(pagePermissions).where(eq(pagePermissions.pageId, w.page));

beforeAll(async () => {
  try {
    await db.select({ id: pages.id }).from(pages).limit(1);
    dbAvailable = true;
  } catch (error) {
    requireDb('grant-end-date.integration.test.ts', error);
  }
});

beforeEach(async () => {
  if (!dbAvailable) return;
  vi.clearAllMocks();
  const owner = (await factories.createUser()).id;
  const other = (await factories.createUser()).id;
  created.userIds.push(owner, other);
  const drive = (await factories.createDrive(owner)).id;
  created.driveIds.push(drive);
  await factories.createDriveMember(drive, other, { role: 'MEMBER', acceptedAt: new Date() });
  w = { owner, other, drive, page: (await factories.createPage(drive)).id };
  caller.auth = { tokenType: 'session', userId: owner, sessionId: createId(), role: 'user', tokenVersion: 0, adminRoleVersion: 0 } satisfies AuthResult;
});

afterEach(async () => {
  if (created.driveIds.length) await deleteDrives(inArray(drives.id, created.driveIds.splice(0)));
});
afterAll(async () => {
  if (created.userIds.length) await db.delete(activityLogs).where(inArray(activityLogs.userId, created.userIds));
  if (created.userIds.length) await db.delete(users).where(inArray(users.id, created.userIds));
});

const ENDS: Array<[string, Date | null]> = [['with an end date', END], ['without one', null]];

describe.each(ENDS)('a grant %s', (_name, expiresAt) => {
  const recorded = () => asLogged({ canView: true, canEdit: true, canShare: false, canDelete: false, note: null, grantedBy: w.owner, expiresAt });

  it.each([
    ['taken from a page', revoke],
    ['of a member who was removed', removeFromDrive],
  ])('is back as it was when its removal is undone: %s', async (_how, remove) => {
    if (!dbAvailable) return;
    await factories.createPagePermission(w.page, w.other, { canView: true, canEdit: true, expiresAt });
    await remove();
    expect(await grants()).toEqual([]);

    await undoRemoval();

    expect(await grants()).toMatchObject([{ userId: w.other, canView: true, canEdit: true, expiresAt }]);
  });

  it('is back as it was when giving it is redone', async () => {
    if (!dbAvailable) return;
    await redoPermissionChange(defaultRollbackDeps(), entry('rollback', null), recorded(), 'permission_grant');
    expect(await grants()).toMatchObject([{ userId: w.other, canView: true, canEdit: true, expiresAt }]);
  });

  it.each([
    ['undone', () => rollbackPermissionChange(defaultRollbackDeps(), entry('permission_update', recorded()))],
    ['redone', () => redoPermissionChange(defaultRollbackDeps(), entry('rollback', null), recorded(), 'permission_update')],
  ])('has its date again when a change to it is %s', async (_how, apply) => {
    if (!dbAvailable) return;
    await factories.createPagePermission(w.page, w.other, { canView: true, expiresAt: OTHER_DAY });
    await apply();
    expect(await grants()).toMatchObject([{ userId: w.other, canView: true, canEdit: true, expiresAt }]);
  });

  it('keeps the date it has when the change that is undone recorded none', async () => {
    if (!dbAvailable) return;
    await factories.createPagePermission(w.page, w.other, { canView: true, canEdit: false, expiresAt });
    await rollbackPermissionChange(defaultRollbackDeps(), entry('permission_update', { canEdit: true }));
    expect(await grants()).toMatchObject([{ canEdit: true, expiresAt }]);
  });
});
