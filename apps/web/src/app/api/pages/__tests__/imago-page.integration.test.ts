// @vitest-environment node
/**
 * Imago's page stays in its owner's Home on every way out — REAL Postgres, the real provisioner, permission code,
 * routes, services and tools. Only blob storage, broadcasts and audit writes are faked.
 *
 * Requires DATABASE_URL → a running Postgres with migrations applied. FAILS LOUDLY when no DB is reachable.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createId } from '@paralleldrive/cuid2';
import { db } from '@pagespace/db/db';
import { and, eq } from '@pagespace/db/operators';
import { users } from '@pagespace/db/schema/auth';
import { conversations } from '@pagespace/db/schema/conversations';
import { drives, pages } from '@pagespace/db/schema/core';
import { activityLogs } from '@pagespace/db/schema/monitoring';
import { factories } from '@pagespace/db/test/factories';
import { requireDb } from '@pagespace/db/test/require-db';
import { deleteDrives } from '@pagespace/db/test/cleanup';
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
}));
const blobs = vi.hoisted(() => new Map<string, string>());
// Page text is kept in object storage, which this test has none of. Lib writes it from inside `createPageVersion`.
vi.mock('@pagespace/lib/services/page-version-service', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@pagespace/lib/services/page-version-service')>()),
  createPageVersion: vi.fn(async (
    input: { pageId: string; driveId: string; content: string; pageRevision: number; source: 'system' | 'restore' },
    options?: { tx?: typeof db },
  ) => {
    const { pageVersions } = await import('@pagespace/db/schema/versioning');
    const { db: pool } = await import('@pagespace/db/db');
    const contentRef = `test:${input.pageId}:${blobs.size}`;
    blobs.set(contentRef, input.content);
    const [version] = await (options?.tx ?? pool).insert(pageVersions).values({
      pageId: input.pageId, driveId: input.driveId, contentRef, contentSize: input.content.length, pageRevision: input.pageRevision, source: input.source,
    }).returning();
    return { id: version.id, contentRef, contentSize: input.content.length };
  }),
}));
vi.mock('@pagespace/lib/services/page-content-store', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@pagespace/lib/services/page-content-store')>()),
  writePageContent: vi.fn(async () => ({ ref: 'test', size: 0 })),
  readPageContent: vi.fn(async (ref: string) => blobs.get(ref) ?? ''),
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

// First, so the partly mocked module is whole before the routes load it.
import '@/lib/auth';
import { IMAGO_CHATS_DELETE_ERROR, IMAGO_PAGE_DELETE_ERROR, IMAGO_PAGE_MOVE_ERROR } from '@pagespace/lib/agents/imago-page-care';
import { provisionImagoAgents } from '@pagespace/lib/agents/provision-imago-agents';
import { credentialActor } from '@pagespace/lib/permissions/access-actor';
import { DELETE as deleteForever } from '@/app/api/trash/[pageId]/route';
import { POST as restore } from '@/app/api/drives/[driveId]/backups/[backupId]/restore/route';
import { pageWriteTools } from '@/lib/ai/tools/page-write-tools';
import { createDriveBackup } from '@/services/api/drive-backup-service';
import { listExpiredTrashedPageIds, purgeExpiredTrashedPages } from '@/services/api/page-permanent-delete';
import { pageReorderService } from '@/services/api/page-reorder-service';
import { pageService } from '@/services/api/page-service';
import { executeRollback, previewRollback } from '@/services/api/rollback-service';
import { DELETE as bulkDelete } from '../bulk-delete/route';
import { POST as bulkMove } from '../bulk-move/route';

const session = (userId: string): AuthResult =>
  ({ tokenType: 'session', userId, sessionId: createId(), role: 'user', tokenVersion: 0, adminRoleVersion: 0 });
const OLD = new Date('2020-01-01T00:00:00Z');
const CUTOFF = new Date('2021-01-01T00:00:00Z');

let dbAvailable = false;
let w: { owner: string; home: string; team: string; imago: string };

const folder = async (title = 'Folder', parentId: string | null = null) =>
  (await factories.createPage(w.home, { title, type: 'FOLDER', parentId })).id;
const stored = async (id: string) => (await db.select().from(pages).where(eq(pages.id, id)))[0];
const put = (id: string, values: Partial<typeof pages.$inferInsert>) => db.update(pages).set(values).where(eq(pages.id, id));
const chatOn = async (pageId: string) => {
  const id = createId();
  await db.insert(conversations).values({ id, userId: w.owner, type: 'page', contextId: pageId });
  return id;
};
const actor = () => credentialActor(w.owner, null);
const toolOptions = () => ({
  toolCallId: 't1', messages: [], experimental_context: { userId: w.owner, accessActor: actor() } as ToolExecutionContext,
});
const send = async (handler: (request: Request) => Promise<Response>, method: string, body: object) => {
  const response = await handler(new Request('http://localhost/api/pages', {
    method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  }));
  return { status: response.status, body: (await response.json()) as { error?: string } };
};
const move = (pageIds: string[], targetDriveId: string, targetParentId: string | null = null) =>
  send(bulkMove, 'POST', { pageIds, targetDriveId, targetParentId });
const eraseOne = async (pageId: string) => {
  const response = await deleteForever(new Request(`http://localhost/api/trash/${pageId}`, { method: 'DELETE' }), { params: Promise.resolve({ pageId }) });
  return { status: response.status, body: (await response.json()) as { error?: string } };
};
const purge = async () => {
  const mine = new Set((await db.select({ id: pages.id }).from(pages).where(eq(pages.driveId, w.home))).map((row) => row.id));
  const listed = (await listExpiredTrashedPageIds(CUTOFF)).filter((id) => mine.has(id));
  await purgeExpiredTrashedPages(CUTOFF, listed);
  return listed;
};

beforeAll(async () => {
  try {
    await db.select({ id: pages.id }).from(pages).limit(1);
    dbAvailable = true;
  } catch (error) {
    requireDb('imago-page.integration.test.ts', error);
  }
});
beforeEach(async () => {
  if (!dbAvailable) return;
  const owner = (await factories.createUser()).id;
  const home = (await factories.createDrive(owner, { kind: 'HOME', name: 'Home', slug: 'home' })).id;
  const team = (await factories.createDrive(owner)).id;
  w = { owner, home, team, imago: (await provisionImagoAgents(owner)).agents.imago };
  caller.auth = session(owner);
});
afterEach(async () => {
  if (!dbAvailable) return;
  await deleteDrives(eq(drives.ownerId, w.owner));
  await db.delete(users).where(eq(users.id, w.owner));
});

describe('the Imago page and the trash', () => {
  it('is not trashed by itself, in a batch or by the page tool', async () => {
    if (!dbAvailable) return;
    const other = await folder();
    for (const trashChildren of [true, false]) {
      expect(await pageService.trashPage(w.imago, actor(), { trashChildren })).toEqual({ success: false, error: IMAGO_PAGE_DELETE_ERROR, status: 403 });
      expect(await send(bulkDelete, 'DELETE', { pageIds: [other, w.imago], trashChildren })).toEqual({ status: 403, body: { error: IMAGO_PAGE_DELETE_ERROR } });
    }
    await expect(pageWriteTools.trash_page.execute!({ id: w.imago, withChildren: true }, toolOptions())).rejects.toThrow(IMAGO_PAGE_DELETE_ERROR);
    expect((await stored(w.imago)).isTrashed).toBe(false);
    expect((await stored(other)).isTrashed).toBe(false);
  });

  it('stays, with what is under it, when a folder above it is trashed', async () => {
    if (!dbAvailable) return;
    for (const trashFolder of [
      (id: string) => pageService.trashPage(id, actor(), { trashChildren: true }),
      (id: string) => send(bulkDelete, 'DELETE', { pageIds: [id], trashChildren: true }),
    ]) {
      const top = await folder('Top');
      const middle = await folder('Middle', top);
      await put(w.imago, { parentId: middle });
      const under = await folder('Under', w.imago);

      await trashFolder(top);

      expect([(await stored(top)).isTrashed, (await stored(middle)).isTrashed]).toEqual([true, true]);
      expect([(await stored(w.imago)).isTrashed, (await stored(under)).isTrashed]).toEqual([false, false]);
    }
  });

  it('is not trashed by undoing its creation', async () => {
    if (!dbAvailable) return;
    const [creation] = await db.select().from(activityLogs).where(and(eq(activityLogs.pageId, w.imago), eq(activityLogs.operation, 'create')));
    const preview = await previewRollback(creation.id, actor(), 'page');
    expect(preview).toMatchObject({ canExecute: false, reason: IMAGO_PAGE_DELETE_ERROR });
    expect((await executeRollback(creation.id, actor(), 'page')).success).toBe(false);
    expect((await stored(w.imago)).isTrashed).toBe(false);
  });

  it('is not deleted for good, by hand or by the purge, also below another page', async () => {
    if (!dbAvailable) return;
    const top = await folder('Top');
    await put(top, { isTrashed: true, trashedAt: OLD });
    await put(w.imago, { isTrashed: true, trashedAt: OLD, parentId: top });
    const chat = await chatOn(w.imago);

    expect(await eraseOne(w.imago)).toEqual({ status: 403, body: { error: IMAGO_PAGE_DELETE_ERROR } });
    expect((await eraseOne(top)).status).toBe(200);
    expect(await stored(w.imago)).toMatchObject({ parentId: null });
    expect(await purge()).toEqual([]);
    expect(await db.select().from(conversations).where(eq(conversations.id, chat))).toHaveLength(1);
  });

  it('is purged once replaced, but not while it still holds chats', async () => {
    if (!dbAvailable) return;
    const replaced = w.imago;
    await put(replaced, { isTrashed: true, trashedAt: OLD });
    await provisionImagoAgents(w.owner);
    const chat = await chatOn(replaced);

    expect(await purge()).toEqual([]);
    expect(await eraseOne(replaced)).toEqual({ status: 403, body: { error: IMAGO_CHATS_DELETE_ERROR } });
    // Listed before the chat was there: asked again before anything is erased.
    expect(await purgeExpiredTrashedPages(CUTOFF, [replaced])).toBe(0);
    expect(await stored(replaced)).toBeDefined();

    const { agents, carriedChats } = await provisionImagoAgents(w.owner);
    expect(carriedChats).toBe(1);
    expect((await eraseOne(replaced)).status).toBe(200);
    expect(await stored(replaced)).toBeUndefined();
    expect((await db.select().from(conversations).where(eq(conversations.id, chat)))[0].contextId).toBe(agents.imago);
  });
});

describe('the Imago page and moves', () => {
  it('moves within Home on every path', async () => {
    if (!dbAvailable) return;
    const [a, b, c] = [await folder('A'), await folder('B'), await folder('C')];

    expect(await pageService.updatePage(w.imago, actor(), { parentId: a })).toMatchObject({ success: true });
    expect((await stored(w.imago)).parentId).toBe(a);
    expect(await pageReorderService.reorderPage({ pageId: w.imago, newParentId: b, newPosition: 1, actor: actor() })).toMatchObject({ success: true });
    expect((await stored(w.imago)).parentId).toBe(b);
    expect((await move([w.imago], w.home, c)).status).toBe(200);
    expect(await stored(w.imago)).toMatchObject({ parentId: c, driveId: w.home });
  });

  it('does not leave Home, by itself or inside a folder, and may come back', async () => {
    if (!dbAvailable) return;
    const refused = { status: 403, body: { error: IMAGO_PAGE_MOVE_ERROR } };
    expect(await move([w.imago], w.team)).toEqual(refused);
    await expect(pageWriteTools.move_page.execute!({ title: 'Imago', pageId: w.imago, targetDriveId: w.team, position: 1 }, toolOptions())).rejects.toThrow(IMAGO_PAGE_MOVE_ERROR);

    const top = await folder('Top');
    await put(w.imago, { parentId: await folder('Middle', top) });
    expect(await move([top], w.team)).toEqual(refused);
    expect([(await stored(top)).driveId, (await stored(w.imago)).driveId]).toEqual([w.home, w.home]);

    await put(w.imago, { driveId: w.team, parentId: null });
    expect((await move([w.imago], w.home)).status).toBe(200);
    expect((await stored(w.imago)).driveId).toBe(w.home);
  });
});

describe('the Imago page and restoring a Home backup', () => {
  const backUp = async () => (await createDriveBackup(w.home, actor(), {})).backupId!;
  const restoreBackup = async (backupId: string) => {
    const response = await restore(
      new Request(`http://localhost/api/drives/${w.home}/backups/${backupId}/restore`, { method: 'POST' }),
      { params: Promise.resolve({ driveId: w.home, backupId }) },
    );
    expect(response.status).toBe(200);
  };

  it('stays when the backup is older than the page, while other new pages go to the trash', async () => {
    if (!dbAvailable) return;
    await put(w.imago, { isTrashed: true, trashedAt: OLD });
    const backupId = await backUp();
    const current = (await provisionImagoAgents(w.owner)).agents.imago;
    const chat = await chatOn(current);
    const newer = await folder('Newer');

    await restoreBackup(backupId);

    expect((await stored(current)).isTrashed).toBe(false);
    expect((await stored(newer)).isTrashed).toBe(true);
    expect((await db.select().from(conversations).where(eq(conversations.id, chat)))[0].contextId).toBe(current);
    expect((await provisionImagoAgents(w.owner)).created).toEqual([]);
  });

  it('stays when it was in the trash at the time of the backup', async () => {
    if (!dbAvailable) return;
    await put(w.imago, { isTrashed: true, trashedAt: OLD, stateHash: 'then' });
    const backupId = await backUp();
    await put(w.imago, { isTrashed: false, trashedAt: null, stateHash: 'now' });

    await restoreBackup(backupId);

    expect(await stored(w.imago)).toMatchObject({ isTrashed: false, trashedAt: null });
  });
});
