// @vitest-environment node
/**
 * Pages that move into a Home drive leave other people's access behind — REAL Postgres, the real permission code, the
 * bulk-move route (session and key), the move_page tool and the check the move dialog asks first.
 *
 * Requires DATABASE_URL → a running Postgres with migrations applied. FAILS LOUDLY when no DB is reachable.
 */
import { describe, it, expect, beforeAll, beforeEach, afterEach, afterAll, vi } from 'vitest';
import { createId } from '@paralleldrive/cuid2';
import { db } from '@pagespace/db/db';
import { eq, inArray } from '@pagespace/db/operators';
import { factories } from '@pagespace/db/test/factories';
import { requireDb } from '@pagespace/db/test/require-db';
import { deleteDrives } from '@pagespace/db/test/cleanup';
import { mcpTokens, users } from '@pagespace/db/schema/auth';
import { drives, pages } from '@pagespace/db/schema/core';
import { driveRoles, mcpTokenDrives, pagePermissions } from '@pagespace/db/schema/members';
import { organizations, orgMembers, orgSubscriptions } from '@pagespace/db/schema/organizations';
import { pendingPageInvites } from '@pagespace/db/schema/pending-page-invites';
import { pageShareLinks } from '@pagespace/db/schema/share-links';
import type { AuthResult } from '@/lib/auth';
import type { ToolExecutionContext } from '@/lib/ai/core/types';

const caller = vi.hoisted(() => ({ auth: null as unknown }));
const audit = vi.hoisted(() => vi.fn());
const logged = vi.hoisted(() => vi.fn(async (..._args: unknown[]) => undefined));
const recheck = vi.hoisted(() => vi.fn(async (_driveId: string) => undefined));
const scrub = vi.hoisted(() => ({ fail: false }));
vi.mock('@/lib/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/auth')>()),
  authenticateRequestWithOptions: vi.fn(async () => caller.auth),
}));
vi.mock('@/lib/websocket', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/websocket')>()),
  broadcastPageEvent: vi.fn(async () => undefined),
}));
vi.mock('@pagespace/lib/realtime/recheck-client', () => ({ recheckDriveRooms: recheck }));
// Runs after the access is removed, so failing here shows what a failed move leaves.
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
  logPermissionActivity: logged,
}));
vi.mock('@pagespace/lib/audit/audit-log', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@pagespace/lib/audit/audit-log')>()),
  audit,
  auditRequest: vi.fn(),
}));

import { POST as bulkMove } from '../bulk-move/route';
import { POST as moveCheck } from '../move-check/route';
import { pageWriteTools } from '@/lib/ai/tools/page-write-tools';
import { movePagesToDrive } from '@/services/api/page-cross-drive-move-service';
import { credentialActor } from '@pagespace/lib/permissions/access-actor';
import { canAnyoneViewAnyOf, getUsersWhoCanViewPage } from '@pagespace/lib/permissions/permissions';

const session = (userId: string): AuthResult =>
  ({ tokenType: 'session', userId, sessionId: createId(), role: 'user', tokenVersion: 0, adminRoleVersion: 0 });

const created = { userIds: [] as string[], driveIds: [] as string[], orgIds: [] as string[] };
let dbAvailable = false;

interface World { owner: string; other: string; home: string; studio: string; root: string; child: string; trashed: string }
let w: World;

const post = (path: string, body: object) =>
  new Request(`http://localhost/api/pages/${path}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
const move = (over: object = {}) => bulkMove(post('bulk-move', { pageIds: [w.root], targetDriveId: w.home, targetParentId: null, ...over }));
const check = async (over: object = {}) => {
  const response = await moveCheck(post('move-check', { pageIds: [w.root], targetDriveId: w.home, ...over }));
  return { status: response.status, body: await response.json() as unknown };
};
const toolMove = () => pageWriteTools.move_page.execute!(
  { title: 'Root', pageId: w.root, targetDriveId: w.home, position: 1 },
  { toolCallId: 'call', messages: [], experimental_context: { userId: w.owner, accessActor: credentialActor(w.owner, null) } as ToolExecutionContext },
) as unknown as Promise<{ message: string }>;

const invite = (pageId: string, over: Partial<typeof pendingPageInvites.$inferInsert> = {}) =>
  db.insert(pendingPageInvites).values({ tokenHash: createId(), email: `${createId()}@example.test`, invitedBy: w.owner, pageId, permissions: ['VIEW'], ...over });
const link = (pageId: string, over: Partial<typeof pageShareLinks.$inferInsert> = {}) =>
  db.insert(pageShareLinks).values({ pageId, token: createId(), permissions: ['VIEW'], createdBy: w.owner, ...over });
/** A grant for somebody else and one for the owner, an invite and a share link. */
const share = async (pageId: string) => {
  await factories.createPagePermission(pageId, w.other, { canView: true, canEdit: true });
  await factories.createPagePermission(pageId, w.owner, { canView: true, canEdit: true });
  await invite(pageId);
  await link(pageId);
};
const waysIn = async (pageId: string) => ({
  grants: (await db.select({ userId: pagePermissions.userId }).from(pagePermissions).where(eq(pagePermissions.pageId, pageId))).map(({ userId }) => userId).sort(),
  invites: await db.$count(pendingPageInvites, eq(pendingPageInvites.pageId, pageId)),
  links: await db.$count(pageShareLinks, eq(pageShareLinks.pageId, pageId)),
});
const driveOf = async (pageId: string) => (await db.select({ driveId: pages.driveId }).from(pages).where(eq(pages.id, pageId)))[0].driveId;
const shared = () => ({ grants: [w.owner, w.other].sort(), invites: 1, links: 1 });
const ownersAlone = () => ({ grants: [w.owner], invites: 0, links: 0 });
const tree = () => [w.root, w.child, w.trashed];

beforeAll(async () => {
  try {
    await db.select({ id: pages.id }).from(pages).limit(1);
    dbAvailable = true;
  } catch (error) {
    requireDb('move-into-home.integration.test.ts', error);
  }
});

beforeEach(async () => {
  if (!dbAvailable) return;
  vi.clearAllMocks();
  scrub.fail = false;
  const owner = (await factories.createUser()).id;
  const other = (await factories.createUser()).id;
  created.userIds.push(owner, other);
  const home = (await factories.createDrive(owner, { kind: 'HOME', name: 'Home', slug: 'home' })).id;
  const studio = (await factories.createDrive(owner)).id;
  created.driveIds.push(home, studio);
  const root = (await factories.createPage(studio, { title: 'Root', type: 'FOLDER' })).id;
  const child = (await factories.createPage(studio, { title: 'Child', parentId: root })).id;
  const trashed = (await factories.createPage(studio, { title: 'Trashed', parentId: child, isTrashed: true })).id;
  w = { owner, other, home, studio, root, child, trashed };
  caller.auth = session(owner);
});

afterEach(async () => {
  if (!dbAvailable) return;
  if (created.driveIds.length) await deleteDrives(inArray(drives.id, created.driveIds.splice(0)));
  if (created.orgIds.length) {
    const orgIds = created.orgIds.splice(0);
    await db.delete(orgSubscriptions).where(inArray(orgSubscriptions.orgId, orgIds));
    await db.delete(orgMembers).where(inArray(orgMembers.orgId, orgIds));
    await db.delete(organizations).where(inArray(organizations.id, orgIds));
  }
  if (created.userIds.length) await db.delete(users).where(inArray(users.id, created.userIds.splice(0)));
});
afterAll(async () => {
  if (!dbAvailable) return;
  const { pool } = await import('@pagespace/db/db');
  await pool.end();
});

const byKey = async () => {
  const [token] = await db.insert(mcpTokens).values({ userId: w.owner, tokenHash: createId(), tokenPrefix: 'mcp_test', name: 'Key', isScoped: true }).returning();
  await db.insert(mcpTokenDrives).values([w.studio, w.home].map((driveId) => ({ tokenId: token.id, driveId, role: 'ADMIN' as const })));
  caller.auth = {
    tokenType: 'mcp', tokenId: token.id, userId: w.owner, allowedDriveIds: [w.studio, w.home], role: 'user', tokenVersion: 0, adminRoleVersion: 0,
  } satisfies AuthResult;
  expect((await move()).status).toBe(200);
};

describe('moving pages into Home', () => {
  it.each([
    ['the route', async () => { expect((await move()).status).toBe(200); }],
    ['the route with a key', byKey],
    ['the move_page tool', async () => { expect((await toolMove()).message).toMatch(/ Nobody else has access to a page in Home\.$/); }],
  ])('%s leaves only the owner on the page and everything under it, trash included', async (_name, run) => {
    if (!dbAvailable) return;
    for (const id of tree()) await share(id);

    await run();

    for (const id of tree()) {
      expect(await driveOf(id)).toBe(w.home);
      expect(await waysIn(id)).toEqual(ownersAlone());
    }
    expect(recheck).toHaveBeenCalledWith(w.home);
    expect(audit).toHaveBeenCalledWith(expect.objectContaining({
      eventType: 'authz.permission.revoked',
      userId: w.owner,
      resourceId: w.home,
      details: { reason: 'moved_to_home', movedPageIds: [w.root], targetUserIds: [w.other], grants: 3, invites: 3, shareLinks: 3 },
    }));
  });

  it('logs what each page lost, without tokens or addresses', async () => {
    if (!dbAvailable) return;
    const expiresAt = new Date(Date.now() + 86_400_000);
    await factories.createPagePermission(w.child, w.other, { canView: true, canEdit: true, grantedBy: w.owner, expiresAt });
    await invite(w.child, { expiresAt });
    await link(w.child);

    const answer = await (await move()).json();

    expect(answer).toEqual({ success: true, movedCount: 1, othersLostAccess: true, movedAgents: { count: 0, canReturn: true, workflows: 0 } });
    expect(logged.mock.calls).toEqual([[
      w.owner, 'permission_revoke', { pageId: w.child, driveId: w.home, targetUserId: w.other },
      expect.objectContaining({
        reason: 'moved_to_home',
        previousValues: { canView: true, canEdit: true, canShare: false, canDelete: false, grantedBy: w.owner, expiresAt },
      }),
    ]]);
    expect(audit.mock.calls.map(([entry]) => entry).filter(({ resourceType }) => resourceType === 'page')).toEqual([{
      eventType: 'authz.permission.revoked', userId: w.owner, resourceType: 'page', resourceId: w.child,
      details: {
        reason: 'moved_to_home',
        invites: [{ permissions: ['VIEW'], invitedBy: w.owner, expiresAt }],
        shareLinks: [{ permissions: ['VIEW'], createdBy: w.owner, expiresAt: null, isActive: true, suspendedByPolicy: null }],
      },
    }]);
  });

  it('keeps a denial with its page, there and back', async () => {
    if (!dbAvailable) return;
    await factories.createDriveMember(w.studio, w.other, { role: 'MEMBER', acceptedAt: new Date() });
    await factories.createPagePermission(w.child, w.other, { canView: false });
    const views = async (pageId: string) => (await getUsersWhoCanViewPage(pageId, [w.other])).has(w.other);
    expect([await views(w.root), await views(w.child)]).toEqual([true, false]);

    expect(await (await move()).json()).toMatchObject({ othersLostAccess: false });
    expect((await waysIn(w.child)).grants).toEqual([w.other]);
    expect([await views(w.root), await views(w.child)]).toEqual([false, false]);
    expect((await move({ targetDriveId: w.studio })).status).toBe(200);

    expect([await views(w.root), await views(w.child)]).toEqual([true, false]);
    expect(audit).not.toHaveBeenCalled();
    expect(logged).not.toHaveBeenCalled();
  });

  it.each(['canEdit', 'canShare', 'canDelete'])('removes a grant without view that allows %s, and says so first', async (flag) => {
    if (!dbAvailable) return;
    await factories.createPagePermission(w.child, w.other, { canView: false, [flag]: true });
    expect((await check()).body).toEqual({ othersLoseAccess: true, movedAgents: { count: 0, canReturn: true, workflows: 0 } });

    expect(await (await move()).json()).toMatchObject({ othersLostAccess: true });

    expect((await waysIn(w.child)).grants).toEqual([]);
    expect(logged).toHaveBeenCalledWith(w.owner, 'permission_revoke', expect.objectContaining({ pageId: w.child, targetUserId: w.other }),
      expect.objectContaining({ previousValues: expect.objectContaining({ canView: false, [flag]: true }) }));
  });

  it('counts only access that was live, and removes the rest too', async () => {
    if (!dbAvailable) return;
    const past = new Date(Date.now() - 60_000);
    await factories.createPagePermission(w.root, w.other, { canView: true, expiresAt: past });
    await invite(w.root, { expiresAt: past });
    await link(w.root, { isActive: false });

    expect(await (await move()).json()).toMatchObject({ othersLostAccess: false });

    expect(await waysIn(w.root)).toEqual({ grants: [], invites: 0, links: 0 });
    expect(audit.mock.calls.map(([entry]) => entry.resourceType)).toEqual(['page']);
  });

  it('changes nothing when a page below is refused only the second time it is asked about', async () => {
    if (!dbAvailable) return;
    for (const id of tree()) await share(id);
    let asked = 0;
    const result = await movePagesToDrive({
      pageIds: [w.root], targetDriveId: w.home, targetParentId: null, userId: w.owner,
      authorize: {
        isDriveInScope: () => true,
        canAdministerDrive: async () => true,
        canEditPage: async () => true,
        canDeletePage: async () => true,
        treePermissions: async (ids) => {
          asked += 1;
          return new Map(ids.map((id) => [id, { canEdit: asked === 1, canDelete: true }]));
        },
      },
    });

    expect(asked).toBe(2);
    expect(result).toMatchObject({ success: false, code: 'DESCENDANT_FORBIDDEN' });
    for (const id of tree()) {
      expect(await driveOf(id)).toBe(w.studio);
      expect(await waysIn(id)).toEqual(shared());
    }
    expect(audit).not.toHaveBeenCalled();
    expect(logged).not.toHaveBeenCalled();
  });

  it('does so for every page of a bulk move, into a folder of Home too', async () => {
    if (!dbAvailable) return;
    const second = (await factories.createPage(w.studio, { title: 'Second' })).id;
    const folder = (await factories.createPage(w.home, { title: 'Folder', type: 'FOLDER' })).id;
    for (const id of [w.child, second]) await share(id);

    expect((await move({ pageIds: [w.root, second], targetParentId: folder })).status).toBe(200);

    expect(await waysIn(w.child)).toEqual(ownersAlone());
    expect(await waysIn(second)).toEqual(ownersAlone());
  });

  it('changes nothing when the move fails', async () => {
    if (!dbAvailable) return;
    for (const id of tree()) await share(id);
    scrub.fail = true;

    expect((await move()).status).toBe(500);

    for (const id of tree()) {
      expect(await driveOf(id)).toBe(w.studio);
      expect(await waysIn(id)).toEqual(shared());
    }
    expect(audit).not.toHaveBeenCalled();
    expect(recheck).not.toHaveBeenCalled();
  });

  it('leaves pages that are in Home already as they are', async () => {
    if (!dbAvailable) return;
    const inHome = (await factories.createPage(w.home, { title: 'Here already' })).id;
    await share(inHome);
    await share(w.root);

    expect((await move({ pageIds: [inHome, w.root] })).status).toBe(200);

    expect(await waysIn(inHome)).toEqual(shared());
    expect(await waysIn(w.root)).toEqual(ownersAlone());
  });

  it('a move into another drive keeps what was shared', async () => {
    if (!dbAvailable) return;
    const target = (await factories.createDrive(w.owner)).id;
    created.driveIds.push(target);
    for (const id of tree()) await share(id);

    expect((await move({ targetDriveId: target })).status).toBe(200);

    for (const id of tree()) expect(await waysIn(id)).toEqual(shared());
    expect(audit).not.toHaveBeenCalled();
  });

  it('records nothing when nobody else had access', async () => {
    if (!dbAvailable) return;
    expect((await toolMove()).message).toMatch(/ Nobody else has access to a page in Home\.$/);
    expect(audit).not.toHaveBeenCalled();
  });
});

describe('asking first who loses access', () => {
  const asks = async (expected: boolean, over: object = {}) =>
    expect(await check(over)).toEqual({ status: 200, body: { othersLoseAccess: expected, movedAgents: { count: 0, canReturn: true, workflows: 0 } } });
  const past = new Date(Date.now() - 60_000);

  it('nobody, for pages only the owner can open', async () => {
    if (!dbAvailable) return;
    await factories.createPagePermission(w.child, w.owner, { canView: true });
    await asks(false);
  });

  it.each([
    ['a grant', () => factories.createPagePermission(w.child, w.other, { canView: true })],
    ['an invite', () => invite(w.child)],
    ['a share link', () => link(w.child)],
    ['a grant on a page in the trash', () => factories.createPagePermission(w.trashed, w.other, { canView: true })],
    ['a member of the drive', () => factories.createDriveMember(w.studio, w.other, { role: 'MEMBER', acceptedAt: new Date() })],
  ])('someone, with %s below the page', async (_name, give) => {
    if (!dbAvailable) return;
    await give();
    await asks(true);
    expect(await driveOf(w.root)).toBe(w.studio);
  });

  it('nobody, for what has run out or was used', async () => {
    if (!dbAvailable) return;
    await factories.createPagePermission(w.child, w.other, { canView: true, expiresAt: past });
    await invite(w.child, { expiresAt: past });
    await invite(w.child, { consumedAt: past });
    await link(w.child, { expiresAt: past });
    await link(w.child, { isActive: false });
    await link(w.child, { suspendedByPolicy: 'publicShareLinks' });
    await asks(false);
  });

  it('nobody, for a denial', async () => {
    if (!dbAvailable) return;
    await factories.createPagePermission(w.child, w.other, { canView: false });
    await asks(false);
  });

  it('nobody, for a member who cannot open the pages', async () => {
    if (!dbAvailable) return;
    await factories.createDriveMember(w.studio, w.other, { role: 'MEMBER', acceptedAt: new Date() });
    await db.update(pages).set({ isPrivate: true }).where(inArray(pages.id, tree()));
    await asks(false);
  });

  it('a guest of the drive only when they hold a grant on one of the pages', async () => {
    if (!dbAvailable) return;
    const [role] = await db.insert(driveRoles).values({ driveId: w.studio, name: 'Wide', permissions: {}, driveWidePermissions: { canView: true, canEdit: true, canShare: false } }).returning();
    await factories.createDriveMember(w.studio, w.other, { role: 'GUEST', customRoleId: role.id, acceptedAt: new Date() });
    const elsewhere = (await factories.createPage(w.studio, { title: 'Stays' })).id;
    await factories.createPagePermission(elsewhere, w.other, { canView: true });
    await asks(false);
    await factories.createPagePermission(w.child, w.other, { canView: true });
    await asks(true);
  });

  it('answers for a guest what a page\'s viewers are, with a custom role and in an open drive of their organization', async () => {
    if (!dbAvailable) return;
    const [plain, named, inOrg, member] = await Promise.all([1, 2, 3, 4].map(async () => (await factories.createUser()).id));
    const people = [plain, named, inOrg, member];
    created.userIds.push(...people);
    const [role] = await db.insert(driveRoles).values({ driveId: w.studio, name: 'Wide', permissions: {}, driveWidePermissions: { canView: true, canEdit: true, canShare: false } }).returning();
    for (const [userId, over] of [
      [plain, { role: 'GUEST' }], [named, { role: 'GUEST', customRoleId: role.id }], [inOrg, { role: 'GUEST' }], [member, { role: 'MEMBER', customRoleId: role.id }],
    ] as const) await factories.createDriveMember(w.studio, userId, { acceptedAt: new Date(), ...over });
    for (const userId of [plain, named]) await factories.createPagePermission(w.child, userId, { canView: true });
    const orgId = createId();
    await db.insert(organizations).values({ id: orgId, name: 'Org', slug: orgId, ownerId: w.owner });
    created.orgIds.push(orgId);
    await factories.createOrgSubscription(orgId);
    await db.insert(orgMembers).values([{ orgId, userId: w.owner, role: 'OWNER' }, { orgId, userId: inOrg, role: 'MEMBER' }]);

    const viewers = async (pageId: string) => {
      const expected = await getUsersWhoCanViewPage(pageId, people);
      for (const person of people) {
        expect(await canAnyoneViewAnyOf([pageId], new Map([[w.studio, [person]]])), `${people.indexOf(person)} ${pageId}`).toBe(expected.has(person));
      }
      expect(await canAnyoneViewAnyOf([pageId], new Map([[w.studio, [plain, named]]]))).toBe(expected.has(plain) || expected.has(named));
      return people.map((person) => expected.has(person));
    };
    expect(await viewers(w.root)).toEqual([false, false, false, true]);
    expect(await viewers(w.child)).toEqual([true, true, false, true]);
    await db.update(drives).set({ orgId, orgVisibility: 'OPEN' }).where(eq(drives.id, w.studio));
    expect((await viewers(w.root)).slice(0, 2)).toEqual([false, false]);
    expect((await viewers(w.child)).slice(0, 2)).toEqual([true, true]);
  });

  it('nobody, for a move within Home or into another drive', async () => {
    if (!dbAvailable) return;
    const inHome = (await factories.createPage(w.home, { title: 'Here already' })).id;
    await share(inHome);
    await share(w.root);
    await asks(false, { pageIds: [inHome] });
    await asks(false, { targetDriveId: w.studio });
  });

  it('answers only somebody who may edit every page, about their own Home', async () => {
    if (!dbAvailable) return;
    await share(w.child);
    caller.auth = session(w.other);
    expect((await check()).status).toBe(403);
    const otherHome = (await factories.createDrive(w.other, { kind: 'HOME', name: 'Home', slug: 'home' })).id;
    created.driveIds.push(otherHome);
    expect((await check({ pageIds: [w.child, w.root], targetDriveId: otherHome })).status).toBe(403);
  });

  it('answers for a page below that the caller cannot open as for a page they cannot edit', async () => {
    if (!dbAvailable) return;
    const otherHome = (await factories.createDrive(w.other, { kind: 'HOME', name: 'Home', slug: 'home' })).id;
    created.driveIds.push(otherHome);
    await factories.createDriveMember(w.studio, w.other, { role: 'MEMBER', acceptedAt: new Date() });
    for (const id of [w.root, w.child]) await factories.createPagePermission(id, w.other, { canView: true, canEdit: true });
    await db.update(pages).set({ isPrivate: true }).where(eq(pages.id, w.trashed));
    caller.auth = session(w.other);

    const below = await check({ targetDriveId: otherHome });
    expect(below.status).toBe(403);
    await db.update(pagePermissions).set({ canEdit: false }).where(eq(pagePermissions.pageId, w.root));
    expect(await check({ targetDriveId: otherHome })).toEqual(below);

    await db.update(pagePermissions).set({ canEdit: true }).where(eq(pagePermissions.pageId, w.root));
    await factories.createPagePermission(w.trashed, w.other, { canView: true, canEdit: true });
    await asks(true, { targetDriveId: otherHome });
  });

  it('someone, for an open drive of an organization with another member, and nobody once it is private', async () => {
    if (!dbAvailable) return;
    const orgId = createId();
    await db.insert(organizations).values({ id: orgId, name: 'Org', slug: orgId, ownerId: w.owner });
    created.orgIds.push(orgId);
    await factories.createOrgSubscription(orgId);
    await db.insert(orgMembers).values([{ orgId, userId: w.owner, role: 'OWNER' }, { orgId, userId: w.other, role: 'MEMBER' }]);
    await db.update(drives).set({ orgId, orgVisibility: 'OPEN' }).where(eq(drives.id, w.studio));
    await asks(true);
    await db.update(drives).set({ orgVisibility: 'PRIVATE' }).where(eq(drives.id, w.studio));
    await asks(false);

    await share(w.child);
    expect((await move()).status).toBe(200);
    expect(await waysIn(w.child)).toEqual(ownersAlone());
  });

  it('answers for many pages what it answers for each', async () => {
    if (!dbAvailable) return;
    const people = await Promise.all(['admin', 'member', 'narrowed', 'guest', 'denied', 'outsider'].map(async () => (await factories.createUser()).id));
    created.userIds.push(...people);
    const [admin, member, narrowed, guest, denied] = people;
    const open = w.child;
    const [closed, named] = await Promise.all(['Closed', 'Named'].map(async (title) => (await factories.createPage(w.studio, { title, isPrivate: true })).id));
    const see = { canView: true, canEdit: false, canShare: false };
    const [role] = await db.insert(driveRoles).values({ driveId: w.studio, name: 'Narrow', permissions: { [open]: { ...see, canView: false }, [named]: see } }).returning();
    for (const [userId, over] of [
      [admin, { role: 'ADMIN' }], [member, { role: 'MEMBER' }], [narrowed, { role: 'MEMBER', customRoleId: role.id }], [guest, { role: 'GUEST' }], [denied, { role: 'MEMBER' }],
    ] as const) await factories.createDriveMember(w.studio, userId, { acceptedAt: new Date(), ...over });
    await factories.createPagePermission(open, denied, { canView: false });
    await factories.createPagePermission(closed, guest, { canView: true });

    for (const person of people) {
      for (const pageId of [w.root, open, closed, named, w.trashed]) {
        expect(await canAnyoneViewAnyOf([pageId], new Map([[w.studio, [person]]])), `${people.indexOf(person)} ${pageId}`)
          .toBe((await getUsersWhoCanViewPage(pageId, [person])).size > 0);
      }
    }
    expect(await canAnyoneViewAnyOf([open], new Map([[w.studio, [narrowed, denied, people[5]]]]))).toBe(false);
    expect(await canAnyoneViewAnyOf([open], new Map([[w.studio, [denied, member]]]))).toBe(true);
    expect(await canAnyoneViewAnyOf([w.trashed, closed], new Map([[w.studio, [member, guest]]]))).toBe(true);
  });

  it('asks a bounded number of questions for 3,000 pages', async () => {
    if (!dbAvailable) return;
    await factories.createDriveMember(w.studio, w.other, { role: 'MEMBER', acceptedAt: new Date() });
    await db.update(pages).set({ isPrivate: true }).where(inArray(pages.id, tree()));
    const { pool } = await import('@pagespace/db/db');
    const query = vi.spyOn(pool, 'query');
    const queries = async () => {
      query.mockClear();
      await asks(false);
      return query.mock.calls.length;
    };
    const few = await queries();
    const many = Array.from({ length: 3000 }, (_, i) => ({ driveId: w.studio, title: `P${i}`, type: 'DOCUMENT' as const, content: '', position: i, parentId: w.root, isPrivate: true, updatedAt: new Date() }));
    for (let i = 0; i < many.length; i += 500) await db.insert(pages).values(many.slice(i, i + 500));
    const lots = await queries();
    query.mockRestore();
    expect(few).toBeGreaterThan(0);
    // Six more chunks of 500 pages, eight questions each: three about the caller, five about everybody else.
    expect(lots - few).toBeLessThanOrEqual(48);
  });

  it('refuses a request without pages', async () => {
    if (!dbAvailable) return;
    expect((await check({ pageIds: [] })).status).toBe(400);
  });
});
