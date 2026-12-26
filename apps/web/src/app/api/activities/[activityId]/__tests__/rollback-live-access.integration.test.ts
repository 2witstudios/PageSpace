/**
 * An undo that takes access away closes live access as the direct change does, on all three undo routes. Real Postgres,
 * sessions, routes and permission checks; the realtime server is a stand-in that runs the real check of open rooms.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createId } from '@paralleldrive/cuid2';
import { db } from '@pagespace/db/db';
import { and, eq, inArray } from '@pagespace/db/operators';
import { users } from '@pagespace/db/schema/auth';
import { conversations, messages } from '@pagespace/db/schema/conversations';
import { drives, pages } from '@pagespace/db/schema/core';
import { driveMembers, pagePermissions } from '@pagespace/db/schema/members';
import { activityLogs } from '@pagespace/db/schema/monitoring';
import { factories } from '@pagespace/db/test/factories';
import { deleteDrives } from '@pagespace/db/test/cleanup';
import { sessionService } from '@pagespace/lib/auth/session-service';
import { generateCSRFToken } from '@pagespace/lib/auth/csrf-utils';
import { COOKIE_CONFIG } from '@/lib/auth/cookie-config';
import { ensureTestDb } from '@/test/ensure-test-db';
import { createFakeRealtime } from '@/test/fake-realtime';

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
const REALTIME = 'http://realtime.test';
const seeded: string[] = [];
let realtime: ReturnType<typeof createFakeRealtime>;
let ownerId: string;
/** A drive member, and one who has a permission of their own on the page. */
let memberId: string;
let guestId: string;
let driveId: string;
let pageId: string;
let messageId: string;
let conversationId: string;
let headers: Record<string, string>;

async function user() {
  const { id } = await factories.createUser();
  seeded.push(id);
  return id;
}

beforeAll(ensureTestDb);
beforeEach(async () => {
  [ownerId, memberId, guestId] = [await user(), await user(), await user()];
  driveId = (await factories.createDrive(ownerId)).id;
  for (const id of [memberId, guestId]) await factories.createDriveMember(driveId, id, { role: 'MEMBER', acceptedAt: new Date() });
  pageId = (await factories.createPage(driveId, { isPrivate: true })).id;
  await factories.createPagePermission(pageId, guestId);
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
  realtime = createFakeRealtime();
  vi.stubEnv('INTERNAL_REALTIME_URL', REALTIME);
  vi.stubGlobal('fetch', vi.fn(async (input: string | URL, init?: RequestInit) => {
    const url = new URL(input);
    if (url.origin !== new URL(REALTIME).origin) throw new Error(`Unexpected request to ${url.href}`);
    await realtime.receive(url.pathname, JSON.parse(String(init?.body)));
    return Response.json({ success: true, kickedCount: 0, rooms: [] });
  }));
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});
afterAll(async () => {
  await db.delete(activityLogs).where(inArray(activityLogs.userId, seeded));
  await deleteDrives(inArray(drives.ownerId, seeded));
  await db.delete(users).where(inArray(users.id, seeded));
});

/** A change the owner had an AI make, so that every route can undo it. Everyone has open what they can view after it. */
async function change(row: Row): Promise<string> {
  const id = createId();
  await db.insert(activityLogs).values({
    id, userId: ownerId, actorEmail: 'actor@example.com', operation: 'update', resourceType: 'page', resourceId: pageId, resourceTitle: 'A page',
    driveId, pageId, isAiGenerated: true, aiConversationId: conversationId, ...row,
  });
  await realtime.openAll([driveId], seeded);
  return id;
}
const post = (body: object) => new Request('http://localhost/api/x', { method: 'POST', headers, body: JSON.stringify(body) });
const params = (activityId: string) => ({ params: Promise.resolve({ activityId }) });
const routes: [string, (activityId: string) => Promise<Response>][] = [
  ['one undo', (id) => rollback(post({ context: 'drive' }), params(id))],
  ['a rollback to a point', (id) => rollbackToPoint(post({ context: 'drive' }), params(id))],
  ['an AI undo', () => aiUndo(post({ mode: 'messages_and_changes' }), { params: Promise.resolve({ messageId }) })],
];

const kicks = () => realtime.kicks;
const kickedFrom = (room: string) => realtime.kickedFrom(room);

const isPrivate = (from: boolean, to: boolean, seconds = 2): Row => ({ updatedFields: ['isPrivate'], previousValues: { isPrivate: from }, newValues: { isPrivate: to }, timestamp: new Date(Date.now() - seconds * 1000) });
const grant = (userId: string): Row => ({ operation: 'permission_grant', resourceType: 'permission', previousValues: null, newValues: { canView: true }, metadata: { targetUserId: userId } });
const joined = (userId: string): Row => ({ operation: 'member_add', resourceType: 'member', resourceId: userId, pageId: null, previousValues: null, newValues: { role: 'MEMBER' }, metadata: { targetUserId: userId } });

describe.each(routes)('%s that takes access away', (_name, undo) => {
  it('should close a page that becomes private again for those who can no longer view it', async () => {
    await db.update(pages).set({ isPrivate: false }).where(eq(pages.id, pageId));
    expect((await undo(await change(isPrivate(true, false)))).status).toBe(200);
    expect(kickedFrom(pageId)).toEqual([memberId]);
    expect(realtime.rechecks).toEqual([driveId]);
  });

  it('should close a page for the person whose permission ends', async () => {
    expect((await undo(await change(grant(guestId)))).status).toBe(200);
    expect(await db.select().from(pagePermissions).where(eq(pagePermissions.pageId, pageId))).toEqual([]);
    expect(kickedFrom(pageId)).toEqual([guestId]);
    expect(realtime.rechecks).toEqual([driveId]);
  });

  it("should close the drive for a member who is removed", async () => {
    expect((await undo(await change(joined(memberId)))).status).toBe(200);
    expect(kickedFrom(`drive:${driveId}`)).toEqual([memberId]);
    expect(kickedFrom(pageId)).toEqual([memberId]);
    expect(kicks().every(({ reason, userId }) => reason === 'member_removed' && userId === memberId)).toBe(true);
  });

  it('should leave people alone who keep their access another way', async () => {
    await db.update(pages).set({ isPrivate: false }).where(eq(pages.id, pageId));
    expect((await undo(await change(grant(guestId)))).status).toBe(200);
    expect(kicks()).toEqual([]);
  });

  it('should close nothing when it fails', async () => {
    await db.update(pages).set({ isPrivate: false }).where(eq(pages.id, pageId));
    const id = await change({ ...isPrivate(true, false), previousValues: { isPrivate: true, driveId: createId() }, updatedFields: ['isPrivate', 'driveId'] });
    expect((await undo(id)).ok).toBe(false);
    expect(kicks()).toEqual([]);
  });
});

it('should also close access that a redo takes away', async () => {
  // Taking the permission away was undone; undoing that takes it away again
  const id = await change({ operation: 'rollback', rollbackSourceOperation: 'permission_revoke', resourceType: 'permission', previousValues: null, newValues: { canView: true, userId: guestId }, metadata: { sourceMetadata: { targetUserId: guestId } } });
  expect((await rollback(post({ context: 'drive' }), params(id))).status).toBe(200);
  expect(kickedFrom(pageId)).toEqual([guestId]);
});

it('should judge a group by where it ends', async () => {
  // Public, then private: undoing both ends where it began, private
  const first = await change(isPrivate(true, false, 5));
  await change(isPrivate(false, true, 2));
  // Someone still has it open from when it was public
  await db.update(pages).set({ isPrivate: false }).where(eq(pages.id, pageId));
  await realtime.openAll([driveId], seeded);
  await db.update(pages).set({ isPrivate: true }).where(eq(pages.id, pageId));
  expect((await rollbackToPoint(post({ context: 'drive' }), params(first))).status).toBe(200);
  expect((await db.select({ isPrivate: pages.isPrivate }).from(pages).where(eq(pages.id, pageId)))[0].isPrivate).toBe(true);
  expect(kickedFrom(pageId)).toEqual([memberId]);
  expect(await db.select({ id: driveMembers.id }).from(driveMembers).where(and(eq(driveMembers.driveId, driveId), eq(driveMembers.userId, memberId)))).toHaveLength(1);
});
