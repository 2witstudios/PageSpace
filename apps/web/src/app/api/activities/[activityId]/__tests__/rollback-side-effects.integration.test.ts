/**
 * What an undo does beside the page itself: on the public site, and in the task lists. Same on all three undo routes.
 * Real Postgres, sessions, routes and permission checks; only the publish bucket is faked, as a set of keys.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createId } from '@paralleldrive/cuid2';
import { db } from '@pagespace/db/db';
import { eq, inArray } from '@pagespace/db/operators';
import { users } from '@pagespace/db/schema/auth';
import { contentSiteHolds } from '@pagespace/db/schema/content-safety';
import { conversations, messages } from '@pagespace/db/schema/conversations';
import { drives, pages } from '@pagespace/db/schema/core';
import { activityLogs } from '@pagespace/db/schema/monitoring';
import { publishedPages } from '@pagespace/db/schema/published-pages';
import { taskItems } from '@pagespace/db/schema/tasks';
import { factories } from '@pagespace/db/test/factories';
import { deleteDrives } from '@pagespace/db/test/cleanup';
import { sessionService } from '@pagespace/lib/auth/session-service';
import { generateCSRFToken } from '@pagespace/lib/auth/csrf-utils';
import { COOKIE_CONFIG } from '@/lib/auth/cookie-config';
import { takeTrashedDriveSitesOffline } from '@/lib/drives/drive-trash-sites';
import { ensureTestDb } from '@/test/ensure-test-db';

const bucket = vi.hoisted(() => ({ keys: new Set<string>(), down: false }));
vi.mock('@/lib/canvas/published-storage', () => ({
  isPublishConfigured: () => true,
  getPublishAssetBaseUrl: () => 'https://cdn.example.com',
  getPublicAssetHost: () => 'cdn.example.com',
  buildPublishedKey: (prefix: string, path: string) => `published/${prefix}/${path}/index.html`,
  buildSiteFileKey: (prefix: string, file: string) => `published/${prefix}/${file}`,
  putPublishedArtifact: async () => undefined,
  putPublishedSiteFile: async () => undefined,
  readPublishedArtifact: async () => null,
  publishedArtifactExists: async (key: string) => bucket.keys.has(key),
  deletePublishedArtifact: async (key: string) => {
    if (bucket.down) throw new Error('storage is down');
    bucket.keys.delete(key);
  },
  copyPublishedArtifact: async () => undefined,
  copyPublishedSiteFileArtifact: async () => undefined,
  createPublishedObjectStoreOrEmpty: () => ({
    listKeys: async (prefix: string) => [...bucket.keys].filter((key) => key.startsWith(prefix)),
    listPrefixes: async () => [],
    exists: async (key: string) => bucket.keys.has(key),
    copy: async (_from: string, to: string) => { bucket.keys.add(to); },
    remove: async (key: string) => { bucket.keys.delete(key); },
  }),
}));
// Page writes snapshot content to object storage (no credentials here): only the storage calls are stubbed.
vi.mock('@pagespace/lib/services/page-version-service', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@pagespace/lib/services/page-version-service')>()),
  createPageVersion: vi.fn(async () => ({ id: 'test-version', contentRef: 'test-ref', contentSize: 0, compressed: false, storedSize: 0, compressionRatio: 1 })),
}));
vi.mock('@pagespace/lib/services/page-content-store', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@pagespace/lib/services/page-content-store')>()),
  writePageContent: vi.fn(async (content: string, format: string) => ({ ref: `${format}:test-${content.length}`, size: content.length, compressed: false, storedSize: content.length, compressionRatio: 1 })),
}));

import { POST as aiUndo } from '@/app/api/ai/chat/messages/[messageId]/undo/route';
import { POST as rollback } from '../rollback/route';
import { POST as rollbackToPoint } from '../rollback-to-point/route';

type Row = Partial<typeof activityLogs.$inferInsert>;
const seeded: string[] = [];
let ownerId: string;
let driveId: string;
let subdomain: string;
let pageId: string;
let messageId: string;
let conversationId: string;
let headers: Record<string, string>;

beforeAll(ensureTestDb);
beforeEach(async () => {
  bucket.keys.clear();
  bucket.down = false;
  ownerId = (await factories.createUser()).id;
  seeded.push(ownerId);
  subdomain = createId();
  driveId = (await factories.createDrive(ownerId, { publishSubdomain: subdomain })).id;
  pageId = (await factories.createPage(driveId, { title: 'A page' })).id;
  conversationId = createId();
  messageId = createId();
  await db.insert(conversations).values({ id: conversationId, userId: ownerId, type: 'page', contextId: pageId });
  await db.insert(messages).values({ id: messageId, conversationId, userId: ownerId, role: 'user', content: 'Do it', createdAt: new Date(Date.now() - 60_000) });
  const token = await sessionService.createSession({ userId: ownerId, type: 'user', scopes: ['*'], expiresInMs: 3_600_000, authentication: null });
  const claims = await sessionService.validateSession(token);
  headers = {
    cookie: `${COOKIE_CONFIG.session.name}=${token}`, 'content-type': 'application/json',
    'x-csrf-token': generateCSRFToken(claims!.sessionId), origin: process.env.WEB_APP_URL ?? 'http://localhost',
  };
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({ success: true })));
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});
afterAll(async () => {
  const owned = (await db.select({ id: drives.id }).from(drives).where(inArray(drives.ownerId, seeded))).map(({ id }) => id);
  await db.delete(contentSiteHolds).where(inArray(contentSiteHolds.driveId, owned));
  await db.delete(activityLogs).where(inArray(activityLogs.userId, seeded));
  await deleteDrives(inArray(drives.id, owned));
  await db.delete(users).where(inArray(users.id, seeded));
});

/** A change the owner had an AI make, so that every route can undo it. */
async function change(row: Row): Promise<string> {
  const id = createId();
  await db.insert(activityLogs).values({
    id, userId: ownerId, actorEmail: 'actor@example.com', operation: 'update', resourceType: 'page', resourceId: pageId, resourceTitle: 'A page',
    driveId, pageId, isAiGenerated: true, aiConversationId: conversationId, timestamp: new Date(Date.now() - 2000), ...row,
  });
  return id;
}
const post = (body: object) => new Request('http://localhost/api/x', { method: 'POST', headers, body: JSON.stringify(body) });
const params = (activityId: string) => ({ params: Promise.resolve({ activityId }) });
const undoOne = (id: string, body: object = {}) => rollback(post({ context: 'drive', ...body }), params(id));
const routes: [string, (activityId: string) => Promise<Response>][] = [
  ['one undo', undoOne],
  ['a rollback to a point', (id) => rollbackToPoint(post({ context: 'drive' }), params(id))],
  ['an AI undo', () => aiUndo(post({ mode: 'messages_and_changes' }), { params: Promise.resolve({ messageId }) })],
];
async function answer(response: Response) {
  const body = await response.json();
  expect({ status: response.status, error: response.ok ? null : body }).toEqual({ status: 200, error: null });
  return body;
}

const keyOf = (id: string) => `published/${subdomain}/${id}/index.html`;
async function publish(id: string) {
  await db.insert(publishedPages).values({ driveId, pageId: id, path: id, artifactKey: keyOf(id) });
  bucket.keys.add(keyOf(id));
}
const published = async () => ({
  rows: (await db.select({ pageId: publishedPages.pageId }).from(publishedPages).where(eq(publishedPages.driveId, driveId))).map((row) => row.pageId),
  files: [...bucket.keys].filter((key) => key.endsWith('/index.html')),
});
const holds = () => db.select({ source: contentSiteHolds.source }).from(contentSiteHolds).where(eq(contentSiteHolds.driveId, driveId));
const trashed = async (id: string) => (await db.select({ isTrashed: pages.isTrashed }).from(pages).where(eq(pages.id, id)))[0].isTrashed;
/** The entry the undo itself left, which is what a redo undoes. */
const lastUndo = async () => {
  const rows = await db.select({ id: activityLogs.id, of: activityLogs.rollbackFromActivityId }).from(activityLogs).where(eq(activityLogs.userId, ownerId));
  return rows.find(({ of }) => of !== null)!.id;
};

const created: Row = { operation: 'create', previousValues: null, newValues: { title: 'A page' } };
const driveCreated = (): Row => ({ operation: 'create', resourceType: 'drive', resourceId: driveId, pageId: null, previousValues: null, newValues: {} });

describe.each(routes)('%s', (_name, undo) => {
  it('should take a page it moves to the trash off the public site, and a redo should not publish it again', async () => {
    await publish(pageId);
    expect((await answer(await undo(await change(created)))).publicSite).toEqual({ trashed: { unpublished: true }, madePrivate: {} });
    expect(await trashed(pageId)).toBe(true);
    expect(await published()).toEqual({ rows: [], files: [] });

    expect(await answer(await undoOne(await lastUndo()))).not.toHaveProperty('publicSite');
    expect(await trashed(pageId)).toBe(false);
    expect(await published()).toEqual({ rows: [], files: [] });
  });

  it('should say which page could not be taken off, and still stand', async () => {
    await publish(pageId);
    bucket.down = true;
    expect((await answer(await undo(await change(created)))).publicSite.trashed.stillPublished).toEqual([{ pageId, title: 'A page', canUnpublish: true }]);
    expect(await trashed(pageId)).toBe(true);
  });

  it('should say that a page it makes private is still published, and leave it so', async () => {
    await publish(pageId);
    const id = await change({ updatedFields: ['isPrivate'], previousValues: { isPrivate: true }, newValues: { isPrivate: false } });
    expect((await answer(await undo(id))).publicSite).toEqual({ trashed: {}, madePrivate: { stillPublished: [{ pageId, title: 'A page', canUnpublish: true }] } });
    expect(await published()).toEqual({ rows: [pageId], files: [keyOf(pageId)] });
  });

  it('should say nothing about the site when nothing was published', async () => {
    expect(await answer(await undo(await change(created)))).not.toHaveProperty('publicSite');
  });

  it('should take the site of a drive offline that it moves to the trash', async () => {
    await publish(pageId);
    expect((await answer(await undo(await change(driveCreated())))).publicSite).toEqual({ trashed: { unpublished: true }, madePrivate: {} });
    expect(await published()).toEqual({ rows: [], files: [] });
    expect(await holds()).toEqual([{ source: 'drive_trash' }]);

    await answer(await undoOne(await lastUndo()));
    expect(await holds()).toEqual([]);
  });

  it('should close a drive that it moves to the trash for everyone who had it open but its owner', async () => {
    vi.stubEnv('INTERNAL_REALTIME_URL', 'http://realtime.test');
    const memberId = (await factories.createUser()).id;
    seeded.push(memberId);
    await factories.createDriveMember(driveId, memberId, { role: 'MEMBER', acceptedAt: new Date() });
    const id = await change(driveCreated());
    await answer(await undo(id));
    const kicked = vi.mocked(fetch).mock.calls.filter(([url]) => String(url).endsWith('/api/kick')).map(([, init]) => JSON.parse(String(init?.body)));
    expect(kicked).toContainEqual(expect.objectContaining({ userId: memberId }));
    expect(kicked.map(({ userId }) => userId)).not.toContain(ownerId);
  });

  it('should leave the site of a drive alone when it undoes a new name', async () => {
    await publish(pageId);
    await takeTrashedDriveSitesOffline(driveId, ownerId);
    await db.update(drives).set({ name: 'After' }).where(eq(drives.id, driveId));
    await answer(await undo(await change({ resourceType: 'drive', resourceId: driveId, pageId: null, updatedFields: ['name'], previousValues: { name: 'Before' }, newValues: { name: 'After' } })));
    expect(await holds()).toEqual([{ source: 'drive_trash' }]);
  });

  it('should bring the site of a drive back that it takes out of the trash, and a redo should take it offline again', async () => {
    await publish(pageId);
    const before = await published();
    expect(await takeTrashedDriveSitesOffline(driveId, ownerId)).toEqual({ status: 'parked' });
    expect((await published()).files).not.toEqual(before.files);
    await db.update(drives).set({ isTrashed: true, trashedAt: new Date() }).where(eq(drives.id, driveId));
    // As the route that trashes a drive logs it
    await answer(await undo(await change({ operation: 'trash', resourceType: 'drive', resourceId: driveId, pageId: null, previousValues: { isTrashed: false }, newValues: { isTrashed: true, publishedSites: 'parked' } })));
    expect(await published()).toEqual(before);
    expect(await holds()).toEqual([]);

    await answer(await undoOne(await lastUndo()));
    expect((await published()).files).not.toEqual(before.files);
    expect(await holds()).toEqual([{ source: 'drive_trash' }]);
  });

  it('should make a task list a task again when it goes back into a list, and a redo should end that', async () => {
    const list = (await factories.createPage(driveId, { type: 'TASK_LIST', title: 'A list' })).id;
    const moved = (await factories.createPage(driveId, { type: 'TASK_LIST', title: 'A task', parentId: null })).id;
    const id = await change({ operation: 'move', resourceId: moved, pageId: moved, updatedFields: ['parentId'], previousValues: { parentId: list }, newValues: { parentId: null } });
    await answer(await undo(id));
    expect(await tasksOf(moved)).toHaveLength(1);

    await answer(await undoOne(await lastUndo()));
    expect(await tasksOf(moved)).toEqual([]);
  });
});

it('should still ask first when the drive was changed in another way since', async () => {
  const id = await change({ resourceType: 'drive', resourceId: driveId, pageId: null, updatedFields: ['name'], previousValues: { name: 'Before' }, newValues: { name: 'Since renamed' } });
  expect((await undoOne(id)).ok).toBe(false);
});

const tasksOf = (id: string) => db.select({ status: taskItems.status }).from(taskItems).where(eq(taskItems.pageId, id));
