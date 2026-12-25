// @vitest-environment node
/**
 * Where a page may be put, and what trashing or restoring one takes with it — REAL Postgres, the real permission code, the routes and
 * the trash_page and restore_page tools.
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
import { taskItems } from '@pagespace/db/schema/tasks';
import { userPersonalization } from '@pagespace/db/schema/personalization';
import type { AuthResult } from '@/lib/auth';

const caller = vi.hoisted(() => ({ auth: null as unknown }));
vi.mock('@/lib/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/auth')>()),
  authenticateRequestWithOptions: vi.fn(async () => caller.auth),
}));
vi.mock('@/lib/websocket', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/websocket')>()),
  broadcastPageEvent: vi.fn(async () => undefined),
}));
// Page writes snapshot content to object storage (no credentials here): only those two storage calls are stubbed.
vi.mock('@pagespace/lib/services/page-content-store', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@pagespace/lib/services/page-content-store')>()),
  writePageContent: vi.fn(async () => ({ ref: 'test', size: 0 })),
}));
vi.mock('@pagespace/lib/services/page-version-service', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@pagespace/lib/services/page-version-service')>()),
  createPageVersion: vi.fn(async () => undefined),
}));
// Written fire-and-forget after the response; they would race this file's cleanup.
vi.mock('@pagespace/lib/monitoring/activity-logger', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@pagespace/lib/monitoring/activity-logger')>()),
  logPageActivity: vi.fn(),
}));
vi.mock('@pagespace/lib/monitoring/activity-tracker', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@pagespace/lib/monitoring/activity-tracker')>()),
  trackPageOperation: vi.fn(),
}));
vi.mock('@pagespace/lib/audit/audit-log', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@pagespace/lib/audit/audit-log')>()),
  auditRequest: vi.fn(),
}));

import { pageWriteTools } from '@/lib/ai/tools/page-write-tools';
import { PATCH as patchPage, DELETE as deletePage } from '../[pageId]/route';
import { DELETE as bulkDelete } from '../bulk-delete/route';
import { POST as restorePage } from '../[pageId]/restore/route';
import { approveTrashTree, approvedTrashTree } from '@/services/api/page-trash-tree';
import { createPageVersion } from '@pagespace/lib/services/page-version-service';
import { credentialActor } from '@pagespace/lib/permissions/access-actor';
import type { ToolExecutionContext } from '@/lib/ai/core/types';

const session = (userId: string): AuthResult =>
  ({ tokenType: 'session', userId, sessionId: createId(), role: 'user', tokenVersion: 0, adminRoleVersion: 0 });

const created = { userIds: [] as string[], driveIds: [] as string[] };
let dbAvailable = false;

interface World { owner: string; member: string; team: string; own: string }
let w: World;

const page = async (title: string, parentId: string | null, over: Partial<typeof pages.$inferInsert> = {}, driveId = w.team) =>
  (await factories.createPage(driveId, { title, parentId, content: `<p>${title}</p>`, ...over })).id;
const stored = async (id: string) => (await db.select().from(pages).where(eq(pages.id, id)))[0];
const trashed = async (...ids: string[]) => Promise.all(ids.map(async (id) => (await stored(id)).isTrashed));
const grant = (pageId: string, over: { canEdit?: boolean; canDelete?: boolean } = {}) =>
  factories.createPagePermission(pageId, w.member, { canView: true, canEdit: true, ...over });

const request = (method: string, body: object) =>
  new Request('http://localhost/api/pages', { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
const params = (pageId: string) => ({ params: Promise.resolve({ pageId }) });
const answer = async (res: Response) => ({ status: res.status, error: res.ok ? null : ((await res.json()) as { error: string }).error });

const REFUSED = 'Some pages below this one can only be deleted by a drive admin';

beforeAll(async () => {
  try {
    await db.select({ id: pages.id }).from(pages).limit(1);
    dbAvailable = true;
  } catch (error) {
    requireDb('page-tree-access.integration.test.ts', error);
  }
});
beforeEach(async () => {
  if (!dbAvailable) return;
  const owner = (await factories.createUser()).id;
  const member = (await factories.createUser()).id;
  created.userIds.push(owner, member);
  const team = (await factories.createDrive(owner)).id;
  const own = (await factories.createDrive(member)).id;
  created.driveIds.push(team, own);
  await factories.createDriveMember(team, member, { role: 'MEMBER', acceptedAt: new Date() });
  w = { owner, member, team, own };
  caller.auth = session(member);
});
afterEach(async () => {
  if (created.driveIds.length) await deleteDrives(inArray(drives.id, created.driveIds.splice(0)));
  if (created.userIds.length) await db.delete(users).where(inArray(users.id, created.userIds.splice(0)));
});
afterAll(async () => {
  if (!dbAvailable) return;
  const { pool } = await import('@pagespace/db/db');
  await pool.end();
});

describe('changing the folder a page is in', () => {
  const put = async (pageId: string, parentId: string | null, over: object = {}) => answer(await patchPage(request('PATCH', { parentId, ...over }), params(pageId)));

  it('accepts a live folder of the same drive the caller can add pages to, and answers every other one alike', async () => {
    if (!dbAvailable) return;
    const mine = await page('Mine', null);
    await grant(mine);
    const folder = await page('Folder', null, { type: 'FOLDER' });
    await grant(folder);
    const inTrash = await page('Old folder', null, { type: 'FOLDER', isTrashed: true });
    await grant(inTrash);
    const viewOnly = await page('Read only', null, { type: 'FOLDER' });
    const hidden = await page('Private', null, { type: 'FOLDER', isPrivate: true });
    const elsewhere = await page('Elsewhere', null, { type: 'FOLDER' }, w.own);

    const unknown = await put(mine, createId());
    expect(unknown).toMatchObject({ status: 400, error: expect.stringContaining("wasn't found") });
    for (const parentId of [inTrash, viewOnly, hidden, elsewhere]) expect(await put(mine, parentId, { title: 'Renamed' })).toEqual(unknown);
    expect(await stored(mine)).toMatchObject({ parentId: null, driveId: w.team, title: 'Mine' });

    expect(await put(mine, folder)).toMatchObject({ status: 200 });
    expect((await stored(mine)).parentId).toBe(folder);
  });

  it('asks for create access on the drive to move a page to its root', async () => {
    if (!dbAvailable) return;
    const folder = await page('Folder', null, { type: 'FOLDER' });
    const mine = await page('Mine', folder);
    await grant(mine);
    caller.auth = session(w.owner);
    expect(await put(mine, null)).toMatchObject({ status: 200 });

    // Someone with a share on the page alone can't add pages to the drive.
    const guest = (await factories.createUser()).id;
    created.userIds.push(guest);
    const nested = await page('Nested', folder);
    await factories.createPagePermission(nested, guest, { canView: true, canEdit: true });
    caller.auth = session(guest);
    expect((await put(nested, null)).status).toBe(400);
    expect((await stored(nested)).parentId).toBe(folder);
  });

  it('lets an edit send back the folder the page is already in', async () => {
    if (!dbAvailable) return;
    const folder = await page('Folder', null, { type: 'FOLDER', isPrivate: true });
    const mine = await page('Mine', folder);
    await grant(mine);
    expect(await put(mine, folder, { title: 'Renamed' })).toMatchObject({ status: 200 });
    expect(await stored(mine)).toMatchObject({ parentId: folder, title: 'Renamed' });
  });

  it('gives a task list its task row in the list it enters, and takes it away when it leaves', async () => {
    if (!dbAvailable) return;
    const list = await page('Tasks', null, { type: 'TASK_LIST' });
    const folder = await page('Folder', null, { type: 'FOLDER' });
    const sub = await page('Subtasks', folder, { type: 'TASK_LIST' });
    const note = await page('Note', folder);
    for (const id of [list, folder, sub, note]) await grant(id);
    const rows = async (pageId: string) => (await db.select({ id: taskItems.id }).from(taskItems).where(eq(taskItems.pageId, pageId))).map((row) => row.id);

    expect(await put(sub, list)).toMatchObject({ status: 200 });
    const row = await rows(sub);
    expect(row).toHaveLength(1);
    expect(await put(sub, list, { title: 'Renamed' })).toMatchObject({ status: 200 });
    expect(await rows(sub)).toEqual(row);
    expect(await put(sub, folder)).toMatchObject({ status: 200 });
    expect(await rows(sub)).toEqual([]);

    // Only a task list inside a task list has a row, as with reorder.
    expect(await put(note, list)).toMatchObject({ status: 200 });
    expect(await rows(note)).toEqual([]);
  });
});

describe('trashing a page with the pages below it', () => {
  const trashWithTool = async (id: string, withChildren = true) => {
    const { userId } = caller.auth as { userId: string };
    const context = { userId, accessActor: credentialActor(userId, null), timezone: 'UTC' } as ToolExecutionContext;
    try {
      await pageWriteTools.trash_page.execute!({ id, withChildren }, { toolCallId: 'call', messages: [], experimental_context: context });
      return { ok: true, error: null };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
  };
  const viaRoute = async (res: Response) => { const { status, error } = await answer(res); return { ok: status === 200, error }; };
  type Trash = (id: string) => Promise<{ ok: boolean; error: string | null }>;
  const surfaces: [string, Trash][] = [
    ['DELETE a page', async (id) => viaRoute(await deletePage(request('DELETE', { trash_children: true }), params(id)))],
    ['bulk delete', async (id) => viaRoute(await bulkDelete(request('DELETE', { pageIds: [id], trashChildren: true })))],
    ['trash_page', (id) => trashWithTool(id)],
  ];

  it.each(surfaces)('%s needs delete on every live page below', async (_name, trash) => {
    if (!dbAvailable) return;
    const root = await page('Root', null, { type: 'FOLDER' });
    await grant(root, { canDelete: true });
    const middle = await page('Middle', root, { type: 'FOLDER' });
    await grant(middle, { canDelete: true });
    const leaf = await page('Leaf', middle, { isPrivate: true });

    expect(await trash(root)).toEqual({ ok: false, error: expect.stringContaining(REFUSED) });
    expect(await trashed(root, middle, leaf)).toEqual([false, false, false]);

    await grant(leaf, { canDelete: true });
    expect(await trash(root)).toEqual({ ok: true, error: null });
    expect(await trashed(root, middle, leaf)).toEqual([true, true, true]);
  });

  it.each(surfaces)('%s by the drive owner takes the whole tree, and leaves a page already in the trash as it was', async (_name, trash) => {
    if (!dbAvailable) return;
    caller.auth = session(w.owner);
    const root = await page('Root', null, { type: 'FOLDER' });
    const leaf = await page('Leaf', root, { isPrivate: true });
    const trashedAt = new Date('2026-01-01T00:00:00Z');
    const old = await page('Old', root, { isTrashed: true, trashedAt });

    expect(await trash(root)).toEqual({ ok: true, error: null });
    expect(await trashed(root, leaf)).toEqual([true, true]);
    expect((await stored(old)).trashedAt).toEqual(trashedAt);
  });

  it.each(surfaces)('%s is not held up by a page below that is already in the trash', async (_name, trash) => {
    if (!dbAvailable) return;
    const root = await page('Root', null, { type: 'FOLDER' });
    await grant(root, { canDelete: true });
    await page('Old', root, { isTrashed: true, trashedAt: new Date(), isPrivate: true });
    expect(await trash(root)).toEqual({ ok: true, error: null });
  });

  it.each(surfaces)('%s leaves a memory page below where it is', async (_name, trash) => {
    if (!dbAvailable) return;
    caller.auth = session(w.owner);
    const root = await page('Root', null, { type: 'FOLDER' });
    const memory = await page('About You', root);
    await db.insert(userPersonalization).values({ userId: w.owner, bioPageId: memory });
    expect(await trash(root)).toEqual({ ok: true, error: null });
    expect(await trashed(root, memory)).toEqual([true, false]);
  });

  it.each(surfaces)('%s leaves what is inside a kept memory folder', async (_name, trash) => {
    if (!dbAvailable) return;
    caller.auth = session(w.owner);
    const root = await page('Root', null, { type: 'FOLDER' });
    const folder = await page('Memory', root, { type: 'FOLDER' });
    const inside = await page('Notes', folder);
    await db.insert(userPersonalization).values({ userId: w.owner, memoryFolderId: folder });
    expect(await trash(root)).toEqual({ ok: true, error: null });
    expect(await trashed(root, folder, inside)).toEqual([true, false, false]);
  });

  it.each(surfaces)('%s also counts a live page below one that is already in the trash', async (_name, trash) => {
    if (!dbAvailable) return;
    const root = await page('Root', null, { type: 'FOLDER' });
    await grant(root, { canDelete: true });
    const old = await page('Old', root, { isTrashed: true, trashedAt: new Date() });
    const live = await page('Live', old);
    expect(await trash(root)).toEqual({ ok: false, error: expect.stringContaining(REFUSED) });
    expect(await trashed(root, live)).toEqual([false, false]);
    await grant(live, { canDelete: true });
    expect(await trash(root)).toEqual({ ok: true, error: null });
    expect(await trashed(root, live)).toEqual([true, true]);
  });

  it.each([['the parent first', false], ['the child first', true]])('bulk delete without children, %s, moves them above both picked pages', async (_name, childFirst) => {
    if (!dbAvailable) return;
    caller.auth = session(w.owner);
    const top = await page('Top', null, { type: 'FOLDER' });
    const ids = childFirst ? { child: 'a', parent: 'b' } : { child: 'b', parent: 'a' };
    const parent = await page('Parent', top, { id: `${ids.parent}${createId()}`, type: 'FOLDER' });
    const child = await page('Child', parent, { id: `${ids.child}${createId()}`, type: 'FOLDER' });
    const leaf = await page('Leaf', child);
    const pageIds = childFirst ? [child, parent] : [parent, child];
    expect(await viaRoute(await bulkDelete(request('DELETE', { pageIds, trashChildren: false })))).toEqual({ ok: true, error: null });
    expect(await trashed(parent, child, leaf)).toEqual([true, true, false]);
    expect((await stored(leaf)).parentId).toBe(top);
  });

  it('bulk delete refuses the whole batch when one page has a page below the caller may not delete', async () => {
    if (!dbAvailable) return;
    const alone = await page('Alone', null);
    const root = await page('Root', null, { type: 'FOLDER' });
    await grant(alone, { canDelete: true });
    await grant(root, { canDelete: true });
    await page('Leaf', root);
    expect(await viaRoute(await bulkDelete(request('DELETE', { pageIds: [alone, root] })))).toEqual({ ok: false, error: REFUSED });
    expect(await trashed(alone, root)).toEqual([false, false]);
  });

  it('trash_page needs delete on the page also when its children stay', async () => {
    if (!dbAvailable) return;
    const root = await page('Root', null, { type: 'FOLDER' });
    await grant(root);
    expect(await trashWithTool(root, false)).toMatchObject({ ok: false, error: expect.stringContaining('Insufficient permissions') });
    expect(await trashed(root)).toEqual([false]);
  });

  it('trash_page moves the children up and trashes the page together, or does neither', async () => {
    if (!dbAvailable) return;
    const root = await page('Root', null, { type: 'FOLDER' });
    const leaf = await page('Leaf', root);
    await grant(root, { canDelete: true });
    vi.mocked(createPageVersion).mockResolvedValueOnce(undefined as never).mockRejectedValueOnce(new Error('storage down'));
    expect(await trashWithTool(root, false)).toEqual({ ok: false, error: expect.stringContaining('storage down') });
    expect(await trashed(root, leaf)).toEqual([false, false]);
    expect((await stored(leaf)).parentId).toBe(root);
    expect(await trashWithTool(root, false)).toEqual({ ok: true, error: null });
    expect(await trashed(root, leaf)).toEqual([true, false]);
    expect((await stored(leaf)).parentId).toBeNull();
  });

  it('a page that arrives below after the approval refuses the whole', async () => {
    if (!dbAvailable) return;
    const root = await page('Root', null, { type: 'FOLDER' });
    const approval = await approveTrashTree([root], async (ids) => new Set(ids));
    await page('Late', root);
    await expect(db.transaction((tx) => approvedTrashTree(tx, [root], approval))).rejects.toThrow(REFUSED);
  });
});

describe('restoring a page with the pages below it', () => {
  const trash = (title: string, parentId: string | null, over: Partial<typeof pages.$inferInsert> = {}) =>
    page(title, parentId, { isTrashed: true, trashedAt: new Date(), ...over });
  type Restored = { ok: boolean; message: string; leftInTrash?: number };
  const surfaces: [string, (id: string) => Promise<Restored>][] = [
    ['the route', async (id) => {
      const res = await restorePage(request('POST', {}), params(id));
      const body = (await res.json()) as { message?: string; error?: string; leftInTrash?: number };
      return { ok: res.ok, message: body.message ?? body.error ?? '', leftInTrash: body.leftInTrash };
    }],
    ['restore_page', async (id) => {
      const { userId } = caller.auth as { userId: string };
      const context = { userId, accessActor: credentialActor(userId, null), timezone: 'UTC' } as ToolExecutionContext;
      try {
        const result = (await pageWriteTools.restore_page.execute!({ id }, { toolCallId: 'call', messages: [], experimental_context: context })) as Omit<Restored, 'ok'>;
        return { ok: true, message: result.message, leftInTrash: result.leftInTrash };
      } catch (error) {
        return { ok: false, message: error instanceof Error ? error.message : String(error) };
      }
    }],
  ];

  describe.each(surfaces)('%s', (_name, restore) => {
    it.each(['DOCUMENT', 'FOLDER', 'CHANNEL'] as const)('needs delete on a %s', async (type) => {
      if (!dbAvailable) return;
      const root = await trash('Root', null, { type });
      await grant(root);
      expect(await restore(root)).toMatchObject({ ok: false });
      expect(await trashed(root)).toEqual([true]);
    });

    it('brings back the pages below the caller may delete, and says only how many stayed', async () => {
      if (!dbAvailable) return;
      const root = await trash('Root', null, { type: 'FOLDER' });
      const mine = await trash('Mine', root, { type: 'FOLDER' });
      const deep = await trash('Deep', mine);
      const kept = await trash('Hidden title', root, { type: 'FOLDER', isPrivate: true });
      const underKept = await trash('Under it', kept);
      for (const id of [root, mine, deep, underKept]) await grant(id, { canDelete: true });

      const result = await restore(root);
      expect(result).toMatchObject({ ok: true, leftInTrash: 2, message: expect.stringContaining('2 pages below it stayed in the trash') });
      expect(result.message).not.toMatch(/Hidden title|Under it/);
      // A page whose parent stays in the trash stays there too, also when the caller may delete it.
      expect(await trashed(root, mine, deep, kept, underKept)).toEqual([false, false, false, true, true]);
    });

    it('brings back the whole tree for the drive owner, and a page that had moved up', async () => {
      if (!dbAvailable) return;
      caller.auth = session(w.owner);
      const root = await trash('Root', null, { type: 'FOLDER' });
      const leaf = await trash('Leaf', root, { isPrivate: true });
      const movedUp = await page('Moved up', null, { originalParentId: root });

      const result = await restore(root);
      expect(result).toMatchObject({ ok: true, leftInTrash: 0 });
      expect(result.message).not.toContain('stayed');
      expect(await trashed(root, leaf)).toEqual([false, false]);
      expect(await stored(movedUp)).toMatchObject({ parentId: root, originalParentId: null });
    });

    it('leaves a page that had moved up where someone has put it since', async () => {
      if (!dbAvailable) return;
      caller.auth = session(w.owner);
      const home = await page('Home', null, { type: 'FOLDER' });
      const root = await trash('Root', home, { type: 'FOLDER' });
      const other = await page('Other', null, { type: 'FOLDER' });
      const stillThere = await page('Still there', home, { originalParentId: root });
      const elsewhere = await page('Elsewhere', other, { originalParentId: root });
      const top = await page('Top', null, { originalParentId: root });
      const otherDrive = await page('Other drive', null, { originalParentId: root }, w.own);

      expect(await restore(root)).toMatchObject({ ok: true });
      expect((await stored(stillThere)).parentId).toBe(root);
      expect((await stored(elsewhere)).parentId).toBe(other);
      expect((await stored(top)).parentId).toBeNull();
      expect(await stored(otherDrive)).toMatchObject({ parentId: null, driveId: w.own });
    });
  });
});
