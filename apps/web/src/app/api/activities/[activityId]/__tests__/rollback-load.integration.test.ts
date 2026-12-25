/**
 * More rollbacks at once than the pool has connections, against a real Postgres and a pool of four: every one finishes
 * or is told to try again, and none hangs. Real sessions, routes and permission checks.
 */
import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest';

vi.hoisted(() => { process.env.DB_POOL_MAX = '4'; });

import { createId } from '@paralleldrive/cuid2';
import { db, pool } from '@pagespace/db/db';
import { eq, inArray } from '@pagespace/db/operators';
import { users } from '@pagespace/db/schema/auth';
import { conversations, messages } from '@pagespace/db/schema/conversations';
import { drives, pages } from '@pagespace/db/schema/core';
import { activityLogs } from '@pagespace/db/schema/monitoring';
import { factories } from '@pagespace/db/test/factories';
import { sessionService } from '@pagespace/lib/auth/session-service';
import { generateCSRFToken } from '@pagespace/lib/auth/csrf-utils';
import { COOKIE_CONFIG } from '@/lib/auth/cookie-config';
import { ensureTestDb } from '@/test/ensure-test-db';

// Page writes snapshot content to object storage (no credentials here): only the storage calls are stubbed.
vi.mock('@pagespace/lib/services/page-version-service', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@pagespace/lib/services/page-version-service')>()),
  createPageVersion: vi.fn(async () => ({ id: 'test-version', contentRef: 'test-ref', contentSize: 0, compressed: false, storedSize: 0, compressionRatio: 1 })),
}));
vi.mock('@pagespace/lib/services/page-content-store', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@pagespace/lib/services/page-content-store')>()),
  writePageContent: vi.fn(async (content: string, format: string) => ({ ref: `${format}:test-${content.length}`, size: content.length, compressed: false, storedSize: content.length, compressionRatio: 1 })),
}));

import { createPageVersion } from '@pagespace/lib/services/page-version-service';
import { withRollbackSlot } from '@/services/api/rollback-slots';
import { POST as aiUndo } from '@/app/api/ai/chat/messages/[messageId]/undo/route';
import { POST as rollback } from '../rollback/route';
import { POST as rollbackToPoint } from '../rollback-to-point/route';

let userId: string;
let driveId: string;
let headers: Record<string, string>;
const seeded: string[] = [];

beforeAll(ensureTestDb);
beforeEach(async () => {
  userId = (await factories.createUser()).id;
  seeded.push(userId);
  driveId = (await factories.createDrive(userId)).id;
  const token = await sessionService.createSession({ userId, type: 'user', scopes: ['*'], expiresInMs: 3_600_000, authentication: null });
  const claims = await sessionService.validateSession(token);
  headers = {
    cookie: `${COOKIE_CONFIG.session.name}=${token}`, 'content-type': 'application/json',
    'x-csrf-token': generateCSRFToken(claims!.sessionId), origin: process.env.WEB_APP_URL ?? 'http://localhost',
  };
});
afterAll(async () => {
  await db.delete(activityLogs).where(inArray(activityLogs.userId, seeded));
  await db.delete(drives).where(inArray(drives.ownerId, seeded));
  await db.delete(users).where(inArray(users.id, seeded));
});

const post = (body: object) => new Request('http://localhost/api/x', { method: 'POST', headers, body: JSON.stringify(body) });

/** A page renamed to `after`, and the activity that says so. */
async function rename() {
  const page = await factories.createPage(driveId, { title: 'after' });
  const activityId = createId();
  await db.insert(activityLogs).values({
    id: activityId, userId, actorEmail: 'actor@example.com', operation: 'update', resourceType: 'page', resourceId: page.id, resourceTitle: 'after',
    driveId, pageId: page.id, updatedFields: ['title'], previousValues: { title: 'before' }, newValues: { title: 'after' },
  });
  return { pageId: page.id, activityId };
}
const titlesNow = async () => (await db.select({ title: pages.title }).from(pages).where(eq(pages.driveId, driveId))).map(({ title }) => title);

it('should finish them all when there are more than connections', async () => {
  expect(pool.options.max).toBe(4);
  const changes = [];
  for (let n = 0; n < 16; n += 1) changes.push(await rename());
  const answers = await Promise.all(changes.map(({ activityId }) =>
    rollback(post({ context: 'page' }), { params: Promise.resolve({ activityId }) })));
  expect(answers.map(({ status }) => status)).toEqual(changes.map(() => 200));
  expect(await titlesNow()).toEqual(changes.map(() => 'before'));
}, 60_000);

it('should answer that it is busy when no turn comes, change nothing, and work again afterwards', async () => {
  const { activityId } = await rename();
  const conversationId = createId();
  const messageId = createId();
  await db.insert(conversations).values({ id: conversationId, userId, type: 'global' });
  await db.insert(messages).values({ id: messageId, conversationId, userId, role: 'user', content: 'Hello' });
  const params = { params: Promise.resolve({ activityId }) };

  let release = () => {};
  const holding = withRollbackSlot(() => new Promise<void>((resolve) => { release = resolve; }));
  const answers = await Promise.all([
    rollback(post({ context: 'page' }), params),
    rollbackToPoint(post({ context: 'user_dashboard' }), params),
    aiUndo(post({ mode: 'messages_and_changes' }), { params: Promise.resolve({ messageId }) }),
  ]);
  for (const answer of answers) {
    expect(answer.status).toBe(503);
    expect(answer.headers.get('Retry-After')).toBe('5');
    expect((await answer.json()).error).toBe('Too many changes are being undone right now. Try again in a moment.');
  }
  expect(await titlesNow()).toEqual(['after']);
  expect((await db.select({ isActive: messages.isActive }).from(messages).where(eq(messages.id, messageId)))[0].isActive).toBe(true);

  release();
  await holding;
  expect((await rollback(post({ context: 'page' }), params)).status).toBe(200);
  expect(await titlesNow()).toEqual(['before']);
}, 60_000);

it('should answer a database error in plain words, change nothing, and work again afterwards', async () => {
  const { activityId } = await rename();
  const conversationId = createId();
  const messageId = createId();
  await db.insert(conversations).values({ id: conversationId, userId, type: 'global' });
  // Sent before the rename, so undoing the message undoes the rename too
  await db.insert(messages).values({ id: messageId, conversationId, userId, role: 'user', content: 'Hello', createdAt: new Date(Date.now() - 60_000) });
  await db.update(activityLogs).set({ isAiGenerated: true, aiConversationId: conversationId }).where(eq(activityLogs.id, activityId));
  const params = { params: Promise.resolve({ activityId }) };
  const cause = Object.assign(new Error('deadlock detected'), { code: '40P01' });

  for (const undo of [
    () => rollback(post({ context: 'page' }), params),
    () => rollbackToPoint(post({ context: 'user_dashboard' }), params),
    () => aiUndo(post({ mode: 'messages_and_changes' }), { params: Promise.resolve({ messageId }) }),
  ]) {
    vi.mocked(createPageVersion).mockRejectedValueOnce(new Error('Failed query: update "pages" params: after', { cause }));
    const answer = await undo();
    expect(answer.ok).toBe(false);
    const body = JSON.stringify(await answer.json());
    expect(body).toContain('Something went wrong and nothing was changed. Try again in a moment.');
    expect(body).not.toMatch(/deadlock|Failed query|params:/);
    expect(await titlesNow()).toEqual(['after']);
  }
  expect((await rollback(post({ context: 'page' }), params)).status).toBe(200);
  expect(await titlesNow()).toEqual(['before']);
}, 60_000);
