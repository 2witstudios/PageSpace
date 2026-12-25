// @vitest-environment node
/**
 * What deleting a page for good takes with it, and what stays — REAL Postgres, the real permission code, the route and the reorder service.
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
import { filePages, files } from '@pagespace/db/schema/storage';
import { conversations } from '@pagespace/db/schema/conversations';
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
vi.mock('@pagespace/lib/audit/audit-log', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@pagespace/lib/audit/audit-log')>()),
  auditRequest: vi.fn(),
}));

import { DELETE } from '../[pageId]/route';
import { pageReorderService } from '@/services/api/page-reorder-service';
import { MEMORY_PAGE_DELETE_ERROR } from '@pagespace/lib/memory/memory-pages';
import { credentialActor } from '@pagespace/lib/permissions/access-actor';
import { approvePermanentDelete, erasePageTree, listExpiredTrashedPageIds, purgeExpiredTrashedPages } from '@/services/api/page-permanent-delete';
import { ensureTaskItemForPage } from '@/services/api/task-sync-service';

const session = (userId: string): AuthResult =>
  ({ tokenType: 'session', userId, sessionId: createId(), role: 'user', tokenVersion: 0, adminRoleVersion: 0 });

const created = { userIds: [] as string[], driveIds: [] as string[] };
let dbAvailable = false;
let w: { owner: string; member: string; team: string };

const page = async (title: string, parentId: string | null, over: Partial<typeof pages.$inferInsert> = {}) =>
  (await factories.createPage(w.team, { title, parentId, content: `<p>${title}</p>`, ...over })).id;
const trash = (title: string, parentId: string | null, over: Partial<typeof pages.$inferInsert> = {}) =>
  page(title, parentId, { isTrashed: true, trashedAt: new Date(), ...over });
const stored = async (id: string) => (await db.select().from(pages).where(eq(pages.id, id)))[0];
const existing = async (...ids: string[]) => {
  const rows = new Set((await db.select({ id: pages.id }).from(pages).where(inArray(pages.id, ids))).map((row) => row.id));
  return ids.map((id) => rows.has(id));
};
const canDelete = (pageId: string) => factories.createPagePermission(pageId, w.member, { canView: true, canEdit: true, canDelete: true });
const chatWith = async (agentPageId: string) => {
  const id = createId();
  await db.insert(conversations).values({ id, userId: w.owner, type: 'page', contextId: agentPageId, agentPageId });
  return id;
};
const chatExists = async (id: string) => (await db.select({ id: conversations.id }).from(conversations).where(eq(conversations.id, id))).length === 1;
const deleteForever = async (pageId: string) => {
  const res = await DELETE(new Request(`http://localhost/api/trash/${pageId}`, { method: 'DELETE' }), { params: Promise.resolve({ pageId }) });
  return { status: res.status, body: (await res.json()) as { message?: string; error?: string; kept?: number } };
};

beforeAll(async () => {
  try {
    await db.select({ id: pages.id }).from(pages).limit(1);
    dbAvailable = true;
  } catch (error) {
    requireDb('permanent-delete.integration.test.ts', error);
  }
});
beforeEach(async () => {
  if (!dbAvailable) return;
  const owner = (await factories.createUser()).id;
  const member = (await factories.createUser()).id;
  created.userIds.push(owner, member);
  const team = (await factories.createDrive(owner)).id;
  created.driveIds.push(team);
  await factories.createDriveMember(team, member, { role: 'MEMBER', acceptedAt: new Date() });
  w = { owner, member, team };
  caller.auth = session(owner);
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

describe('deleting a page for good', () => {
  it('takes the trashed pages below with their chats, and keeps a live page with everything under it', async () => {
    if (!dbAvailable) return;
    const root = await trash('Root', null, { type: 'FOLDER' });
    const gone = await trash('Gone', root, { type: 'AI_CHAT' });
    const live = await page('Live', gone, { type: 'AI_CHAT', originalParentId: root });
    const underLive = await page('Under live', live);
    const oldUnderLive = await trash('Old under live', live);
    const goneChat = await chatWith(gone);
    const liveChat = await chatWith(live);

    const result = await deleteForever(root);
    expect(result).toMatchObject({ status: 200, body: { kept: 1, message: expect.stringContaining("1 page below it wasn't deleted") } });
    expect(result.body.message).not.toContain('Live');
    expect(await existing(root, gone, live, underLive, oldUnderLive)).toEqual([false, false, true, true, true]);
    expect(await stored(live)).toMatchObject({ parentId: null, originalParentId: null, isTrashed: false });
    expect((await stored(underLive)).parentId).toBe(live);
    expect([await chatExists(goneChat), await chatExists(liveChat)]).toEqual([false, true]);
  });

  it('needs delete on every trashed page below, or deletes nothing', async () => {
    if (!dbAvailable) return;
    caller.auth = session(w.member);
    const root = await trash('Root', null, { type: 'FOLDER' });
    const middle = await trash('Middle', root, { type: 'FOLDER' });
    const hidden = await trash('Hidden', middle, { isPrivate: true });
    await canDelete(root);
    await canDelete(middle);

    const refused = await deleteForever(root);
    expect(refused).toEqual({ status: 403, body: { error: 'Some pages below this one can only be deleted by a drive admin' } });
    expect(await existing(root, middle, hidden)).toEqual([true, true, true]);

    await canDelete(hidden);
    expect(await deleteForever(root)).toEqual({ status: 200, body: { message: 'Page permanently deleted.', kept: 0 } });
    expect(await existing(root, middle, hidden)).toEqual([false, false, false]);
  });

  it.each([['live', false], ['in the trash', true]])('keeps a memory page below that is %s', async (_name, isTrashed) => {
    if (!dbAvailable) return;
    const root = await trash('Root', null, { type: 'FOLDER' });
    const memory = await page('About You', root, { isTrashed });
    await db.insert(userPersonalization).values({ userId: w.owner, bioPageId: memory });
    expect(await deleteForever(root)).toMatchObject({ status: 200, body: { kept: 1 } });
    expect(await existing(root, memory)).toEqual([false, true]);
    expect((await stored(memory)).parentId).toBeNull();
  });

  it('moves a page that stays to the nearest live page above, or to the root', async () => {
    if (!dbAvailable) return;
    const top = await page('Top', null, { type: 'FOLDER' });
    const between = await trash('Between', top, { type: 'FOLDER' });
    const root = await trash('Root', between, { type: 'FOLDER' });
    const deeper = await trash('Deeper', root, { type: 'FOLDER' });
    const live = await page('Live', deeper);
    const other = await trash('Other', null, { type: 'FOLDER' });
    const underOther = await page('Under other', other);

    expect((await deleteForever(root)).body.kept).toBe(1);
    expect(await existing(top, between, root, deeper, live)).toEqual([true, true, false, false, true]);
    expect((await stored(live)).parentId).toBe(top);
    expect((await deleteForever(other)).body.kept).toBe(1);
    expect((await stored(underOther)).parentId).toBeNull();
  });

  it('cleans up the files of the erased pages only', async () => {
    if (!dbAvailable) return;
    const root = await trash('Root', null, { type: 'FOLDER' });
    const gone = await trash('Gone', root);
    const live = await page('Live', root);
    const withFile = async (pageId: string) => {
      const id = createId();
      await db.insert(files).values({ id, driveId: w.team, sizeBytes: 1, storagePath: `test/${id}` });
      await db.insert(filePages).values({ fileId: id, pageId });
      return id;
    };
    const goneFile = await withFile(gone);
    await withFile(live);
    const approval = await approvePermanentDelete(root, async (ids) => new Map(ids.map((id) => [id, { canDelete: true }])));
    const { fileIds } = await db.transaction((tx) => erasePageTree(tx, approval, { userId: w.owner, actorEmail: 'owner@example.com' }));
    expect(fileIds).toEqual([goneFile]);
  });

  it('a task list that stays leaves the list it was a task of', async () => {
    if (!dbAvailable) return;
    const list = await trash('List', null, { type: 'TASK_LIST' });
    const sub = await page('Sub', list, { type: 'TASK_LIST' });
    await db.transaction((tx) => ensureTaskItemForPage(tx, { pageId: sub, pageType: 'TASK_LIST', parentId: list, userId: w.owner }));
    const rows = () => db.select({ id: taskItems.id }).from(taskItems).where(eq(taskItems.pageId, sub));
    expect(await rows()).toHaveLength(1);
    expect((await deleteForever(list)).status).toBe(200);
    expect(await rows()).toHaveLength(0);
    expect(await existing(sub)).toEqual([true]);
  });

  it('follows changes made after the approval: a restored page stays, a page trashed since refuses the whole', async () => {
    if (!dbAvailable) return;
    const context = { userId: w.owner, actorEmail: 'owner@example.com' };
    const root = await trash('Root', null, { type: 'FOLDER' });
    const child = await trash('Child', root);
    const approval = await approvePermanentDelete(root, async (ids) => new Map(ids.map((id) => [id, { canDelete: true }])));

    const late = await trash('Late', root);
    await expect(db.transaction((tx) => erasePageTree(tx, approval, context))).rejects.toThrow('can only be deleted by a drive admin');
    expect(await existing(root, child, late)).toEqual([true, true, true]);

    await db.delete(pages).where(eq(pages.id, late));
    await db.update(pages).set({ isTrashed: false, trashedAt: null }).where(eq(pages.id, child));
    const { kept } = await db.transaction((tx) => erasePageTree(tx, approval, context));
    expect(kept.map((row) => row.id)).toEqual([child]);
    expect(await existing(root, child)).toEqual([false, true]);
  });
});

it('refuses to delete a memory page for good, and keeps it', async () => {
  if (!dbAvailable) return;
  const memory = await trash('About You', null);
  await db.insert(userPersonalization).values({ userId: w.owner, bioPageId: memory });
  expect(await deleteForever(memory)).toEqual({ status: 403, body: { error: MEMORY_PAGE_DELETE_ERROR } });
  expect(await existing(memory)).toEqual([true]);
});

describe('the scheduled purge', () => {
  const day = 24 * 60 * 60 * 1000;
  const cutoff = new Date(Date.now() - 30 * day);
  const expired = (title: string, parentId: string | null, over: Partial<typeof pages.$inferInsert> = {}) =>
    trash(title, parentId, { trashedAt: new Date(Date.now() - 31 * day), ...over });
  /** Only this test's drive: other test files keep old pages in the trash of the same database. */
  const purgeOwn = async () => {
    const own = new Set((await db.select({ id: pages.id }).from(pages).where(eq(pages.driveId, w.team))).map((row) => row.id));
    return purgeExpiredTrashedPages(cutoff, (await listExpiredTrashedPageIds(cutoff)).filter((id) => own.has(id)));
  };

  it('erases only expired pages; the ones below that stay move to the nearest live page above', async () => {
    if (!dbAvailable) return;
    const top = await page('Top', null, { type: 'FOLDER' });
    const old = await expired('Old', top, { type: 'FOLDER' });
    const deeper = await expired('Deeper', old, { type: 'FOLDER' });
    const live = await page('Live', deeper);
    const underLive = await page('Under live', live);
    const recent = await trash('Recent', old);
    const chat = await chatWith(live);

    await purgeOwn();
    expect(await existing(top, old, deeper, live, underLive, recent)).toEqual([true, false, false, true, true, true]);
    expect((await stored(live)).parentId).toBe(top);
    expect((await stored(underLive)).parentId).toBe(live);
    expect(await stored(recent)).toMatchObject({ parentId: top, isTrashed: true });
    expect(await chatExists(chat)).toBe(true);
  });

  it('keeps a memory page below a purged one, and a task list loses the task it had there', async () => {
    if (!dbAvailable) return;
    const old = await expired('Old', null, { type: 'TASK_LIST' });
    const memory = await expired('About You', old);
    await db.insert(userPersonalization).values({ userId: w.owner, bioPageId: memory });
    const sub = await page('Sub', old, { type: 'TASK_LIST' });
    await db.transaction((tx) => ensureTaskItemForPage(tx, { pageId: sub, pageType: 'TASK_LIST', parentId: old, userId: w.owner }));

    await purgeOwn();
    // The next day's run finds it without its old parent.
    await purgeOwn();
    expect(await existing(old, memory, sub)).toEqual([false, true, true]);
    expect((await stored(memory)).parentId).toBeNull();
    expect(await db.select({ id: taskItems.id }).from(taskItems).where(eq(taskItems.pageId, sub))).toHaveLength(0);
  });

  it('keeps an expired memory page and its folder wherever they are', async () => {
    if (!dbAvailable) return;
    const top = await page('Top', null, { type: 'FOLDER' });
    const folder = await expired('Memory', top, { type: 'FOLDER' });
    const memory = await expired('About You', folder);
    const old = await expired('Old', folder);
    await db.insert(userPersonalization).values({ userId: w.owner, memoryFolderId: folder, bioPageId: memory });

    await purgeOwn();
    expect(await existing(folder, memory, old)).toEqual([true, true, false]);
    expect((await stored(memory)).parentId).toBe(folder);
  });

  it('leaves a page restored while the purge waits for it', async () => {
    if (!dbAvailable) return;
    const old = await expired('Old', null);
    let purge: Promise<number> | undefined;
    await db.transaction(async (tx) => {
      await tx.update(pages).set({ isTrashed: false, trashedAt: null }).where(eq(pages.id, old));
      purge = purgeOwn();
      await new Promise((resolve) => setTimeout(resolve, 200));
    });
    await purge;
    expect(await existing(old)).toEqual([true]);
  });
});

it('reordering keeps a memory page in its folder, and may change its place there', async () => {
  if (!dbAvailable) return;
  const memoryFolder = await page('Memory', null, { type: 'FOLDER' });
  const memory = await page('About You', memoryFolder);
  const folder = await page('Folder', null, { type: 'FOLDER' });
  await db.insert(userPersonalization).values({ userId: w.owner, memoryFolderId: memoryFolder, bioPageId: memory });
  const put = async (pageId: string, newParentId: string | null) => {
    const result = await pageReorderService.reorderPage({ pageId, newParentId, newPosition: 5, actor: credentialActor(w.owner, null) });
    return result.success ? 200 : result.status;
  };

  expect(await put(memory, folder)).toBe(403);
  expect(await put(memoryFolder, folder)).toBe(403);
  expect((await stored(memory)).parentId).toBe(memoryFolder);
  expect(await put(memory, memoryFolder)).toBe(200);
  expect(await stored(memory)).toMatchObject({ parentId: memoryFolder, position: 5 });
});
