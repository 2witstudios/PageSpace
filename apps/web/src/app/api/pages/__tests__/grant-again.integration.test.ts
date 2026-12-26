// @vitest-environment node
/**
 * Giving someone a page they held until a day — REAL Postgres, through every way a page is given. A grant whose day has
 * passed counts for nothing: a new one is exactly a first one, without a date and with only what it says. One that still
 * runs keeps its day.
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
import { pendingPageInvites } from '@pagespace/db/schema/pending-page-invites';

import { EnforcedAuthContext } from '@pagespace/lib/permissions/enforced-context';
import { grantPagePermission, revokePagePermission } from '@pagespace/lib/permissions/permission-mutations';
import { createPageShareLink, redeemPageShareLink } from '@pagespace/lib/permissions/share-link-service';
import { getMemberPermissions, updateMemberAccess } from '@pagespace/lib/services/drive-member-service';
import { driveInviteRepository } from '@/lib/repositories/drive-invite-repository';
import { pageInviteRepository } from '@/lib/repositories/page-invite-repository';
import { permissionManagementService } from '@/services/api/permission-management-service';
import type { ActivityLogForRollback } from '@/services/api/rollback-service';
import { defaultRollbackDeps } from '@/services/api/rollback/deps';
import { redoPermissionChange } from '@/services/api/rollback/redo-executors';
import { rollbackPermissionChange } from '@/services/api/rollback/rollback-executors';

const PAST = new Date('2020-01-02T03:04:05.000Z');
const FUTURE = new Date('2031-05-06T07:08:09.000Z');
const ALL = { canView: true, canEdit: true, canShare: true, canDelete: true };
const VIEW = { canView: true, canEdit: false, canShare: false, canDelete: false };
const created = { userIds: [] as string[], driveIds: [] as string[] };
let dbAvailable = false;
let w: { owner: string; other: string; drive: string; page: string };

const as = (userId: string) => EnforcedAuthContext.fromSession({
  sessionId: createId(), userId, userRole: 'user', tokenVersion: 0, adminRoleVersion: 0, type: 'user', scopes: ['*'],
  expiresAt: new Date(Date.now() + 60_000),
});
const joinDrive = () => factories.createDriveMember(w.drive, w.other, { role: 'MEMBER', acceptedAt: new Date() });
const held = (expiresAt: Date | null, flags = ALL) => factories.createPagePermission(w.page, w.other, { ...flags, expiresAt });
const grants = () => db.select().from(pagePermissions).where(eq(pagePermissions.pageId, w.page));
const viewOnly = () => [{ pageId: w.page, canView: true, canEdit: false, canShare: false }];

const share = () => grantPagePermission(as(w.owner), { pageId: w.page, targetUserId: w.other, permissions: VIEW });
const shareByEmail = () => pageInviteRepository.createDirectPagePermission({
  pageId: w.page, driveId: w.drive, userId: w.other, canView: true, canEdit: false, canShare: false, grantedBy: w.owner,
});
const acceptPageInvite = async () => {
  const [invite] = await db.insert(pendingPageInvites).values({
    tokenHash: createId(), email: `${createId()}@example.test`, pageId: w.page, permissions: ['VIEW'], invitedBy: w.owner,
    expiresAt: FUTURE,
  }).returning();
  return pageInviteRepository.consumeInviteAndGrantPage({
    inviteId: invite.id, pageId: w.page, driveId: w.drive, userId: w.other, permissions: ['VIEW'], invitedBy: w.owner, grantedAt: new Date(),
  });
};
const inviteToDrive = () => driveInviteRepository.createAcceptedMemberWithPermissions({
  driveId: w.drive, userId: w.other, role: 'MEMBER', customRoleId: null, invitedBy: w.owner, permissions: viewOnly(), grantedBy: w.owner,
  validPageIds: new Set([w.page]),
});
const inviteAgain = async () => driveInviteRepository.upgradeMemberWithPermissions({
  memberId: (await joinDrive()).id, driveId: w.drive, userId: w.other, role: 'MEMBER', customRoleId: null, permissions: viewOnly(),
  grantedBy: w.owner, validPageIds: new Set([w.page]),
});
const saveMember = async () => {
  await joinDrive();
  return updateMemberAccess(w.drive, w.other, w.owner, { role: 'MEMBER', permissions: viewOnly() });
};
const openShareLink = async () => {
  const link = await createPageShareLink(as(w.owner), w.page, { permissions: ['VIEW'] });
  if (!link.ok) throw new Error(link.error);
  expect(await redeemPageShareLink(as(w.other), link.data.rawToken)).toMatchObject({ ok: true });
};

beforeAll(async () => {
  try {
    await db.select({ id: pages.id }).from(pages).limit(1);
    dbAvailable = true;
  } catch (error) {
    requireDb('grant-again.integration.test.ts', error);
  }
});

beforeEach(async () => {
  if (!dbAvailable) return;
  const owner = (await factories.createUser()).id;
  const other = (await factories.createUser()).id;
  created.userIds.push(owner, other);
  const drive = (await factories.createDrive(owner)).id;
  created.driveIds.push(drive);
  w = { owner, other, drive, page: (await factories.createPage(drive)).id };
});
afterEach(async () => {
  if (created.driveIds.length) await deleteDrives(inArray(drives.id, created.driveIds.splice(0)));
});
afterAll(async () => {
  if (created.userIds.length) await db.delete(activityLogs).where(inArray(activityLogs.userId, created.userIds));
  if (created.userIds.length) await db.delete(users).where(inArray(users.id, created.userIds));
});

describe('a grant whose day has passed', () => {
  it.each<[string, () => Promise<unknown>]>([
    ['the share dialog', share],
    ['an invitation to someone with an account', shareByEmail],
    ['an accepted page invitation', acceptPageInvite],
    ['an invitation to the drive', inviteToDrive],
    ['another invitation to the drive', inviteAgain],
    ['the member settings', saveMember],
    ['a share link', openShareLink],
  ])('is replaced by a first grant: %s', async (_way, give) => {
    if (!dbAvailable) return;
    await held(PAST);
    await give();
    expect(await grants()).toMatchObject([{ userId: w.other, ...VIEW, expiresAt: null }]);
  });

  it('is not shown as access in the member settings, so saving them does not give it again', async () => {
    if (!dbAvailable) return;
    await held(PAST);
    expect(await getMemberPermissions(w.drive, w.other)).toEqual([]);
  });

  it('counts a share link that gives the page again as used', async () => {
    if (!dbAvailable) return;
    await held(PAST);
    await openShareLink();
    expect(await db.query.pageShareLinks.findFirst({ where: (t, { eq: is }) => is(t.pageId, w.page) })).toMatchObject({ useCount: 1 });
  });
});

describe('a grant that still runs', () => {
  it.each<[string, () => Promise<unknown>, object]>([
    ['the share dialog', share, VIEW],
    ['an invitation to someone with an account', shareByEmail, ALL],
    ['an accepted page invitation', acceptPageInvite, ALL],
    ['an invitation to the drive', inviteToDrive, { canView: true, canEdit: false, canShare: false }],
    ['another invitation to the drive', inviteAgain, { canView: true, canEdit: false, canShare: false }],
    ['the member settings', saveMember, { ...VIEW, canDelete: true }],
    ['a share link', openShareLink, ALL],
  ])('keeps its day: %s', async (_way, give, flags) => {
    if (!dbAvailable) return;
    await held(FUTURE);
    await give();
    expect(await grants()).toMatchObject([{ userId: w.other, ...flags, expiresAt: FUTURE }]);
  });

  it.each([[false], [true]])('may no longer delete the page once an invitation to the drive takes the view away (already a member: %s)', async (isMember) => {
    if (!dbAvailable) return;
    await held(FUTURE);
    const input = {
      driveId: w.drive, userId: w.other, role: 'MEMBER' as const, customRoleId: null, grantedBy: w.owner, validPageIds: new Set([w.page]),
      permissions: [{ pageId: w.page, canView: false, canEdit: false, canShare: false }],
    };
    if (isMember) await driveInviteRepository.upgradeMemberWithPermissions({ ...input, memberId: (await joinDrive()).id });
    else await driveInviteRepository.createAcceptedMemberWithPermissions({ ...input, invitedBy: w.owner });
    expect(await grants()).toMatchObject([{ canView: false, canEdit: false, canShare: false, canDelete: false, expiresAt: FUTURE }]);
  });

  it('stays without a day when it had none', async () => {
    if (!dbAvailable) return;
    await held(null);
    await share();
    expect(await grants()).toMatchObject([{ ...VIEW, expiresAt: null }]);
  });
});

describe('the right to share a page', () => {
  /** `other` gives the page to a third person, and takes it from them. */
  const passOn = async () => {
    const third = (await factories.createUser()).id;
    created.userIds.push(third);
    const target = { pageId: w.page, targetUserId: third };
    const given = await grantPagePermission(as(w.other), { ...target, permissions: VIEW });
    await db.insert(pagePermissions).values({ pageId: w.page, userId: third, ...VIEW }).onConflictDoNothing();
    return { given, taken: await revokePagePermission(as(w.other), target) };
  };
  const REFUSED = { ok: false, error: { code: 'PAGE_NOT_ACCESSIBLE' } };

  it.each([['of someone outside the drive', false], ['of a member of the drive', true]])('lasts until its end date: %s', async (_who, member) => {
    if (!dbAvailable) return;
    if (member) await joinDrive();
    await held(PAST);
    expect(await passOn()).toMatchObject({ given: REFUSED, taken: REFUSED });
  });

  it.each([['with an end date to come', FUTURE], ['without an end date', null]])('is there while the grant runs: %s', async (_when, expiresAt) => {
    if (!dbAvailable) return;
    await held(expiresAt);
    expect(await passOn()).toMatchObject({ given: { ok: true }, taken: { ok: true, data: { revoked: true } } });
  });
});

describe('the people a page is shared with', () => {
  it('are those whose grant runs, a denial among them', async () => {
    if (!dbAvailable) return;
    const [ended, denied] = [(await factories.createUser()).id, (await factories.createUser()).id];
    created.userIds.push(ended, denied);
    await factories.createPagePermission(w.page, ended, { ...ALL, expiresAt: PAST });
    await factories.createPagePermission(w.page, denied, { canView: false, canEdit: false, canShare: false, canDelete: false });
    await held(FUTURE);
    const listed = await permissionManagementService.getPagePermissions(w.page);
    if (!listed.success) throw new Error(listed.error);
    expect(listed.permissions.map(({ userId }) => userId).sort()).toEqual([w.other, denied].sort());
  });
});

describe('undo and redo of giving a page again', () => {
  /** The entry the log keeps for the one change that was made. */
  const change = () => vi.waitFor(async () => {
    const entries = await db.select().from(activityLogs).where(and(eq(activityLogs.pageId, w.page), eq(activityLogs.resourceType, 'permission')));
    expect(entries).toHaveLength(1);
    return entries[0];
  }, { timeout: 5_000 });

  it.each<[string, Date | null, Date | null]>([
    ['its day had passed', PAST, null],
    ['it still runs', FUTURE, FUTURE],
    ['it had no day', null, null],
  ])('puts the grant and its day back: %s', async (_name, before, after) => {
    if (!dbAvailable) return;
    await held(before);
    await share();
    const logged = await change();
    expect(logged).toMatchObject({
      operation: 'permission_update',
      previousValues: { ...ALL, expiresAt: before?.toISOString() ?? null },
      newValues: { ...VIEW, expiresAt: after?.toISOString() ?? null },
    });

    await rollbackPermissionChange(defaultRollbackDeps(), logged as unknown as ActivityLogForRollback);
    expect(await grants()).toMatchObject([{ ...ALL, expiresAt: before }]);

    await redoPermissionChange(defaultRollbackDeps(), logged as unknown as ActivityLogForRollback, logged.newValues, 'permission_update');
    expect(await grants()).toMatchObject([{ ...VIEW, expiresAt: after }]);
  });

  it('logs a first grant as one', async () => {
    if (!dbAvailable) return;
    expect(await share()).toMatchObject({ ok: true, data: { isUpdate: false } });
    expect(await change()).toMatchObject({ operation: 'permission_grant', newValues: VIEW });
  });
});
