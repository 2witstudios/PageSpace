// @vitest-environment node
/**
 * Making a page private or moving it to the trash says which pages are still published, and
 * unpublishes none of them — REAL Postgres, the real permission code.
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
import { publishedPages } from '@pagespace/db/schema/published-pages';
import { taskItems, taskLists } from '@pagespace/db/schema/tasks';
import type { AuthResult } from '@/lib/auth';
import type { ToolExecutionContext } from '@/lib/ai/core/types';

const caller = vi.hoisted(() => ({ auth: null as unknown }));
vi.mock('@/lib/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/auth')>()),
  authenticateRequestWithOptions: vi.fn(async () => caller.auth),
}));
vi.mock('@/lib/websocket', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/websocket')>()),
  broadcastPageEvent: vi.fn(async () => undefined),
  broadcastTaskEvent: vi.fn(async () => undefined),
  kickForPagePermissionRevocation: vi.fn(async () => undefined),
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
// The page mutations store content and versions in the object store, which this file does not need.
vi.mock('@pagespace/lib/services/page-content-store', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@pagespace/lib/services/page-content-store')>()),
  writePageContent: vi.fn(async () => ({ ref: 'test', size: 0 })),
}));
vi.mock('@pagespace/lib/services/page-version-service', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@pagespace/lib/services/page-version-service')>()),
  createPageVersion: vi.fn(async () => ({ id: 'test-version', contentRef: 'test', contentSize: 0 })),
}));

import '@/lib/auth';
import { DELETE as trash, PATCH as update } from '../[pageId]/route';
import { DELETE as bulkTrash } from '../bulk-delete/route';
import { DELETE as deleteTask } from '../[pageId]/tasks/[taskId]/route';
import { actorFromAuth } from '@/lib/auth/request-actor';
import { pageWriteTools } from '@/lib/ai/tools/page-write-tools';

const session = (userId: string): AuthResult =>
  ({ tokenType: 'session', userId, sessionId: createId(), role: 'user', tokenVersion: 0, adminRoleVersion: 0 });

const created = { userIds: [] as string[], driveIds: [] as string[] };
let dbAvailable = false;
let w: { owner: string; member: string; drive: string; root: string };

const page = async (title: string, parentId: string | null, over: Partial<typeof pages.$inferInsert> = {}) =>
  (await factories.createPage(w.drive, { title, parentId, ...over })).id;
const publish = async (pageId: string) => {
  await db.insert(publishedPages).values({ driveId: w.drive, pageId, path: pageId, artifactKey: `published/t/${pageId}/index.html` });
  return pageId;
};
const publishedCount = async () =>
  (await db.select({ id: publishedPages.id }).from(publishedPages).where(eq(publishedPages.driveId, w.drive)).limit(50)).length;
const grant = (pageId: string, rights: Partial<typeof pagePermissions.$inferInsert>) =>
  db.insert(pagePermissions).values({ id: createId(), pageId, userId: w.member, canView: true, canEdit: false, canShare: false, canDelete: false, ...rights });

const request = (method: string, body: object) =>
  new Request('http://localhost/api/pages', { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
const params = <T extends object>(value: T) => ({ params: Promise.resolve(value) });
const read = async (response: Response) => {
  expect(response.status).toBe(200);
  return (await response.json()) as { message?: string; stillPublished?: Array<{ pageId: string; title: string; canUnpublish: boolean }> };
};
const setPrivate = async (pageId: string, isPrivate: boolean) => read(await update(request('PATCH', { isPrivate }), params({ pageId })));
const trashOne = async (pageId: string, trash_children: boolean) => read(await trash(request('DELETE', { trash_children }), params({ pageId })));

async function cleanup() {
  if (created.driveIds.length) await db.delete(drives).where(inArray(drives.id, created.driveIds.splice(0)));
  if (created.userIds.length) await db.delete(users).where(inArray(users.id, created.userIds.splice(0)));
}

beforeAll(async () => {
  try {
    await db.select({ id: pages.id }).from(pages).limit(1);
    dbAvailable = true;
  } catch (error) {
    requireDb('still-published.integration.test.ts', error);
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
  w = { owner, member, drive, root: '' };
  w.root = await page('Root', null);
  caller.auth = session(owner);
});

afterEach(async () => {
  if (dbAvailable) await cleanup();
});
afterAll(async () => {
  if (!dbAvailable) return;
  const { pool } = await import('@pagespace/db/db');
  await pool.end();
});

describe('making a page private', () => {
  it('says the page is still published, and leaves it published', async () => {
    if (!dbAvailable) return;
    await publish(w.root);
    expect((await setPrivate(w.root, true)).stillPublished).toEqual([{ pageId: w.root, title: 'Root', canUnpublish: true }]);
    expect(await publishedCount()).toBe(1);
  });

  it('says nothing for a page that is not published, or is made visible again', async () => {
    if (!dbAvailable) return;
    expect(await setPrivate(w.root, true)).not.toHaveProperty('stillPublished');
    await publish(w.root);
    expect(await setPrivate(w.root, false)).not.toHaveProperty('stillPublished');
  });
});

describe('moving a page to the trash', () => {
  it('names every published page that went to the trash, at any depth, and leaves them published', async () => {
    if (!dbAvailable) return;
    const child = await page('Child', w.root);
    const deep = await publish(await page('Deep', child));
    await publish(w.root);
    const answer = await trashOne(w.root, true);
    expect(answer.stillPublished?.map((p) => p.pageId)).toEqual([deep, w.root]);
    expect(answer.message).toContain('still published');
    expect(await publishedCount()).toBe(2);
  });

  it('leaves out children that stay when only the page itself is trashed', async () => {
    if (!dbAvailable) return;
    await publish(await page('Child', w.root));
    expect(await trashOne(w.root, false)).toEqual({ message: 'Page moved to trash successfully.' });
  });

  it('says nothing about a page the caller cannot open, and offers no unpublish without edit access', async () => {
    if (!dbAvailable) return;
    await publish(w.root);
    await publish(await page('Hidden', w.root, { isPrivate: true }));
    await db.update(pages).set({ isPrivate: true }).where(eq(pages.id, w.root));
    await grant(w.root, { canDelete: true });
    caller.auth = session(w.member);
    const answer = await trashOne(w.root, true);
    expect(answer.stillPublished).toEqual([{ pageId: w.root, title: 'Root', canUnpublish: false }]);
    expect(JSON.stringify(answer)).not.toContain('Hidden');
  });

  it('answers the same way for several pages at once', async () => {
    if (!dbAvailable) return;
    const other = await publish(await page('Other', null));
    const child = await publish(await page('Child', w.root));
    const answer = await read(await bulkTrash(request('DELETE', { pageIds: [w.root, other], trashChildren: true })));
    expect(answer).toEqual({
      success: true,
      trashedCount: 2,
      stillPublished: [
        { pageId: child, title: 'Child', canUnpublish: true },
        { pageId: other, title: 'Other', canUnpublish: true },
      ],
    });
  });

  it('answers the same way for a deleted task, whose page goes to the trash', async () => {
    if (!dbAvailable) return;
    const list = await page('List', null, { type: 'TASK_LIST' });
    const taskPage = await publish(await page('Task', list, { type: 'TASK_LIST' }));
    await db.insert(taskLists).values({ id: createId(), pageId: list, userId: w.owner, title: 'List' });
    const taskId = createId();
    await db.insert(taskItems).values({ id: taskId, pageId: taskPage, userId: w.owner });
    const answer = await read(await deleteTask(request('DELETE', {}), params({ pageId: list, taskId })));
    expect(answer.stillPublished).toEqual([{ pageId: taskPage, title: 'Task', canUnpublish: true }]);
  });

  it('tells the assistant, in words it can pass on', async () => {
    if (!dbAvailable) return;
    await publish(w.root);
    const context = { userId: w.owner, accessActor: actorFromAuth(caller.auth as AuthResult) } as ToolExecutionContext;
    const result = await pageWriteTools.trash_page.execute!(
      { id: w.root, withChildren: true },
      { toolCallId: 't', messages: [], experimental_context: context },
    );
    expect(result).toMatchObject({ success: true, stillPublished: expect.stringContaining('“Root” is still published') });
    expect(await publishedCount()).toBe(1);
  });
});
