// @vitest-environment node
/**
 * Removing a grant records the day it was to end, and undoing the removal puts that day back — REAL Postgres, for a
 * grant taken from one page and for those a removed member had.
 *
 * Requires DATABASE_URL → a running Postgres with migrations applied. FAILS LOUDLY when no DB is reachable.
 */
import { describe, it, expect, beforeAll, beforeEach, afterEach, afterAll, vi } from 'vitest';
import { createId } from '@paralleldrive/cuid2';
import { db } from '@pagespace/db/db';
import { eq, inArray } from '@pagespace/db/operators';
import { factories } from '@pagespace/db/test/factories';
import { requireDb } from '@pagespace/db/test/require-db';
import { users } from '@pagespace/db/schema/auth';
import { drives, pages } from '@pagespace/db/schema/core';
import { pagePermissions } from '@pagespace/db/schema/members';
import type { AuthResult } from '@/lib/auth';

const caller = vi.hoisted(() => ({ auth: null as unknown }));
const logged = vi.hoisted(() => vi.fn(async (..._args: unknown[]) => undefined));
vi.mock('@/lib/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/auth')>()),
  authenticateRequestWithOptions: vi.fn(async () => caller.auth),
}));
vi.mock('@pagespace/lib/monitoring/activity-logger', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@pagespace/lib/monitoring/activity-logger')>()),
  logPermissionActivity: logged,
  logMemberActivity: vi.fn(),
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
import { planPermissionRollback } from '../rollback-plans';

const END = new Date('2031-05-06T07:08:09.000Z');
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
/** What undoing the logged removal writes back, its values read from JSON as the log keeps them. */
const undone = async () => {
  await vi.waitFor(() => expect(logged).toHaveBeenCalledTimes(1));
  const [, operation, data, options] = logged.mock.calls[0] as [string, string, { pageId: string; targetUserId: string }, { previousValues: object }];
  return planPermissionRollback({
    operation, pageId: data.pageId, metadata: { targetUserId: data.targetUserId },
    previousValues: JSON.parse(JSON.stringify(options.previousValues)),
  } as unknown as ActivityLogForRollback);
};

beforeAll(async () => {
  try {
    await db.select({ id: pages.id }).from(pages).limit(1);
    dbAvailable = true;
  } catch (error) {
    requireDb('revoked-grant-end-date.integration.test.ts', error);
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
  if (created.driveIds.length) await db.delete(drives).where(inArray(drives.id, created.driveIds.splice(0)));
});
afterAll(async () => {
  if (created.userIds.length) await db.delete(users).where(inArray(users.id, created.userIds));
});

describe('undoing the removal of a grant', () => {
  it.each([
    ['taken from a page', revoke],
    ['of a member who was removed', removeFromDrive],
  ])('puts back its end date, or none if it had none: %s', async (_name, remove) => {
    if (!dbAvailable) return;
    for (const expiresAt of [END, null]) {
      logged.mockClear();
      await factories.createPagePermission(w.page, w.other, { canView: true, canEdit: true, expiresAt });
      await remove();
      expect(await db.$count(pagePermissions, eq(pagePermissions.pageId, w.page))).toBe(0);

      const plan = await undone();

      expect(plan).toMatchObject({ op: 'insert', values: { pageId: w.page, userId: w.other, canView: true, canEdit: true } });
      expect('values' in plan ? plan.values.expiresAt ?? null : 'no values').toEqual(expiresAt);
      if (remove === removeFromDrive) await factories.createDriveMember(w.drive, w.other, { role: 'MEMBER', acceptedAt: new Date() });
    }
  });
});
