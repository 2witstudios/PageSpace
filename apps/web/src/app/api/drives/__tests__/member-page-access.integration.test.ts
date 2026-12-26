// @vitest-environment node
/**
 * Saving a member's settings — REAL Postgres, through the routes the settings page uses. A page that stays ticked keeps
 * its grant, with only the flags the page shows changed; an unticked one loses it; a newly ticked one gets a fresh one. A
 * grant that has ended is not shown as ticked, so a save does not give it again.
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
import { users } from '@pagespace/db/schema/auth';
import { drives, pages } from '@pagespace/db/schema/core';
import { pagePermissions } from '@pagespace/db/schema/members';
import type { AuthResult } from '@/lib/auth';

const caller = vi.hoisted(() => ({ auth: null as unknown }));
vi.mock('@/lib/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/auth')>()),
  authenticateRequestWithOptions: vi.fn(async () => caller.auth),
  verifyAuth: vi.fn(async () => ({ id: (caller.auth as { userId: string }).userId, role: 'user', tokenVersion: 0, adminRoleVersion: 0, authTransport: 'cookie' })),
}));

import { GET as readMember, PATCH as saveMember } from '@/app/api/drives/[driveId]/members/[userId]/route';
import { GET as readTree } from '@/app/api/drives/[driveId]/permissions-tree/route';

const PAST = new Date('2020-01-02T03:04:05.000Z');
const FUTURE = new Date('2031-05-06T07:08:09.000Z');
type Flags = { canView: boolean; canEdit: boolean; canShare: boolean };
const VIEW: Flags = { canView: true, canEdit: false, canShare: false };
const EDIT: Flags = { canView: true, canEdit: true, canShare: false };
const NONE: Flags = { canView: false, canEdit: false, canShare: false };
const created = { userIds: [] as string[], driveIds: [] as string[] };
let dbAvailable = false;
let w: { owner: string; member: string; drive: string; page: string; page2: string };

const params = () => ({ params: Promise.resolve({ driveId: w.drive, userId: w.member }) });
const save = async (ticks: Array<{ pageId: string } & Flags>) => {
  const request = new Request('http://localhost/', { method: 'PATCH', body: JSON.stringify({ role: 'MEMBER', permissions: ticks }) });
  const response = await saveMember(request, params());
  expect(response.status).toBe(200);
  return response.json();
};
/** What the settings page has ticked after it has loaded: the member's permissions, then the page tree's over them. */
const shown = async (): Promise<Map<string, Flags>> => {
  const { permissions } = await (await readMember(new Request('http://localhost/'), params())).json();
  const { pages: tree } = await (await readTree(new Request(`http://localhost/?userId=${w.member}`), { params: Promise.resolve({ driveId: w.drive }) })).json();
  const ticks = new Map<string, Flags>();
  for (const { pageId, canView, canEdit, canShare } of permissions) ticks.set(pageId, { canView, canEdit, canShare });
  for (const node of tree) if (node.id !== w.drive) ticks.set(node.id, node.currentPermissions);
  return ticks;
};
const held = (pageId: string, over: object) => factories.createPagePermission(pageId, w.member, { canView: true, ...over });
const grants = async () => new Map((await db.select().from(pagePermissions).where(eq(pagePermissions.userId, w.member))).map((row) => [row.pageId, row]));

beforeAll(async () => {
  try {
    await db.select({ id: pages.id }).from(pages).limit(1);
    dbAvailable = true;
  } catch (error) {
    requireDb('member-page-access.integration.test.ts', error);
  }
});
beforeEach(async () => {
  if (!dbAvailable) return;
  const owner = (await factories.createUser()).id;
  const member = (await factories.createUser()).id;
  created.userIds.push(owner, member);
  const drive = (await factories.createDrive(owner)).id;
  created.driveIds.push(drive);
  await factories.createDriveMember(drive, member, { role: 'MEMBER', acceptedAt: new Date() });
  w = { owner, member, drive, page: (await factories.createPage(drive)).id, page2: (await factories.createPage(drive)).id };
  caller.auth = { tokenType: 'session', userId: owner, sessionId: createId(), role: 'user', tokenVersion: 0, adminRoleVersion: 0 } satisfies AuthResult;
});
afterEach(async () => {
  if (created.driveIds.length) await deleteDrives(inArray(drives.id, created.driveIds.splice(0)));
});
afterAll(async () => {
  if (created.userIds.length) await db.delete(users).where(inArray(users.id, created.userIds));
});

describe('saving a member\'s settings', () => {
  it('keeps the whole grant of a page that is saved as it was shown', async () => {
    if (!dbAvailable) return;
    await held(w.page, { canEdit: true, canDelete: true, note: 'until the launch', expiresAt: FUTURE, grantedBy: w.owner });
    const before = await grants();
    await save([...await shown()].map(([pageId, flags]) => ({ pageId, ...flags })));
    expect(await grants()).toEqual(before);
  });

  it('changes only the flags it shows: the end date, the note and the right to delete stay', async () => {
    if (!dbAvailable) return;
    await held(w.page, { canEdit: true, canDelete: true, note: 'until the launch', expiresAt: FUTURE });
    await held(w.page2, { expiresAt: null });
    await save([{ pageId: w.page, ...VIEW }, { pageId: w.page2, ...EDIT }]);
    const after = await grants();
    expect(after.get(w.page)).toMatchObject({ ...VIEW, canDelete: true, note: 'until the launch', expiresAt: FUTURE });
    expect(after.get(w.page2)).toMatchObject({ ...EDIT, canDelete: false, expiresAt: null });
  });

  it('removes the grant of an unticked page and gives a newly ticked one a fresh grant', async () => {
    if (!dbAvailable) return;
    await held(w.page, { canDelete: true, expiresAt: FUTURE });
    expect(await save([{ pageId: w.page, ...NONE }, { pageId: w.page2, ...EDIT }, { pageId: createId(), ...VIEW }])).toMatchObject({ permissionsUpdated: 1 });
    const after = await grants();
    expect([...after.keys()]).toEqual([w.page2]);
    expect(after.get(w.page2)).toMatchObject({ ...EDIT, canDelete: false, note: null, expiresAt: null, grantedBy: w.owner });
  });

  it('shows a grant that has ended as not ticked, so saving gives nothing', async () => {
    if (!dbAvailable) return;
    await held(w.page, { canEdit: true, expiresAt: PAST });
    const ticks = await shown();
    expect(ticks.get(w.page)).toEqual(NONE);
    await save([...ticks].map(([pageId, flags]) => ({ pageId, ...flags })));
    expect((await grants()).size).toBe(0);
  });

  it('gives a page whose grant has ended afresh when it is ticked', async () => {
    if (!dbAvailable) return;
    await held(w.page, { canEdit: true, canDelete: true, note: 'old', expiresAt: PAST });
    await save([{ pageId: w.page, ...VIEW }]);
    expect((await grants()).get(w.page)).toMatchObject({ ...VIEW, canDelete: false, note: null, expiresAt: null });
  });

  it('leaves a grant that allows nothing as it is while its page is not ticked', async () => {
    if (!dbAvailable) return;
    await held(w.page, { ...NONE, note: 'not this one', expiresAt: FUTURE });
    await held(w.page2, NONE);
    const before = await grants();
    const ticks = await shown();
    expect([ticks.get(w.page), ticks.get(w.page2)]).toEqual([NONE, NONE]);
    await save([...ticks].map(([pageId, flags]) => ({ pageId, ...flags })));
    expect(await grants()).toEqual(before);
    await save([]);
    expect(await grants()).toEqual(before);
  });

  it('replaces a grant that allows nothing when its page is ticked, with what is ticked and no more', async () => {
    if (!dbAvailable) return;
    await held(w.page, { ...NONE, note: 'not this one', expiresAt: FUTURE });
    await held(w.page2, NONE);
    await save([{ pageId: w.page, ...VIEW }]);
    const after = await grants();
    expect(after.get(w.page)).toMatchObject({ ...VIEW, canDelete: false, note: null, expiresAt: null, grantedBy: w.owner });
    expect(after.get(w.page2)).toMatchObject(NONE);
  });

  it('keeps the end date of every page when many change at once', async () => {
    if (!dbAvailable) return;
    const many = await Promise.all(Array.from({ length: 12 }, () => factories.createPage(w.drive)));
    for (const { id } of many) await held(id, { expiresAt: FUTURE });
    await save(many.map(({ id }) => ({ pageId: id, ...EDIT })));
    const after = [...(await grants()).values()];
    expect(after).toHaveLength(12);
    expect(after.every((row) => row.canEdit && row.expiresAt?.getTime() === FUTURE.getTime())).toBe(true);
  });
});
