/**
 * More rollbacks at once than the pool has connections, against a real Postgres and a pool of four: every one finishes
 * or is told to try again, and none hangs. Real sessions, routes and permission checks. One person has at most one
 * running and one waiting.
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
import { deleteDrives } from '@pagespace/db/test/cleanup';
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

/** Someone signed in, with a drive of their own. */
interface Person {
  userId: string;
  driveId: string;
  headers: Record<string, string>;
}
const seeded: string[] = [];

async function createPerson(): Promise<Person> {
  const userId = (await factories.createUser()).id;
  seeded.push(userId);
  const driveId = (await factories.createDrive(userId)).id;
  const token = await sessionService.createSession({ userId, type: 'user', scopes: ['*'], expiresInMs: 3_600_000, authentication: null });
  const claims = await sessionService.validateSession(token);
  const headers = {
    cookie: `${COOKIE_CONFIG.session.name}=${token}`, 'content-type': 'application/json',
    'x-csrf-token': generateCSRFToken(claims!.sessionId), origin: process.env.WEB_APP_URL ?? 'http://localhost',
  };
  return { userId, driveId, headers };
}

let person: Person;
beforeAll(ensureTestDb);
beforeEach(async () => { person = await createPerson(); });
afterAll(async () => {
  await db.delete(activityLogs).where(inArray(activityLogs.userId, seeded));
  await deleteDrives(inArray(drives.ownerId, seeded));
  await db.delete(users).where(inArray(users.id, seeded));
});

const post = ({ headers }: Person, body: object) => new Request('http://localhost/api/x', { method: 'POST', headers, body: JSON.stringify(body) });

/** A page of theirs renamed to `after`, and the activity that says so. */
async function rename({ userId, driveId }: Person) {
  const page = await factories.createPage(driveId, { title: 'after' });
  const activityId = createId();
  await db.insert(activityLogs).values({
    id: activityId, userId, actorEmail: 'actor@example.com', operation: 'update', resourceType: 'page', resourceId: page.id, resourceTitle: 'after',
    driveId, pageId: page.id, updatedFields: ['title'], previousValues: { title: 'before' }, newValues: { title: 'after' },
  });
  return { pageId: page.id, activityId };
}
const undoRename = (by: Person, activityId: string) =>
  rollback(post(by, { context: 'page' }), { params: Promise.resolve({ activityId }) });
const titlesNow = async ({ driveId }: Person) =>
  (await db.select({ title: pages.title }).from(pages).where(eq(pages.driveId, driveId))).map(({ title }) => title);

async function expectBusy(answer: Response, text = 'Too many changes are being undone right now. Try again in a moment.') {
  expect(answer.status).toBe(503);
  expect(answer.headers.get('Retry-After')).toBe('5');
  expect((await answer.json()).error).toBe(text);
}

it('should finish them all when there are more people than connections', async () => {
  expect(pool.options.max).toBe(4);
  const people: Person[] = [];
  const changes: string[] = [];
  for (let n = 0; n < 16; n += 1) {
    people.push(await createPerson());
    changes.push((await rename(people[n])).activityId);
  }
  const answers = await Promise.all(people.map((by, n) => undoRename(by, changes[n])));
  expect(answers.map(({ status }) => status)).toEqual(people.map(() => 200));
  for (const by of people) expect(await titlesNow(by)).toEqual(['before']);
}, 60_000);

it('should run two of one person after each other and answer the third that it is busy', async () => {
  const changes: string[] = [];
  for (let n = 0; n < 2; n += 1) changes.push((await rename(person)).activityId);
  let release = () => {};
  const holding = withRollbackSlot(person.userId, () => new Promise<void>((resolve) => { release = resolve; }));
  const answers = changes.map((activityId) => undoRename(person, activityId));
  await expectBusy(await Promise.race(answers));
  release();
  await holding;
  expect((await Promise.all(answers)).map(({ status }) => status).sort()).toEqual([200, 503]);
  expect((await titlesNow(person)).sort()).toEqual(['after', 'before']);
}, 60_000);

it('should say that something else changed after a deadlock, change nothing, and work again afterwards', async () => {
  const { userId } = person;
  const { activityId, pageId } = await rename(person);
  const conversationId = createId();
  const messageId = createId();
  await db.insert(conversations).values({ id: conversationId, userId, type: 'page', contextId: pageId });
  // Sent before the rename, so undoing the message undoes the rename too
  await db.insert(messages).values({ id: messageId, conversationId, userId, role: 'user', content: 'Hello', createdAt: new Date(Date.now() - 60_000) });
  await db.update(activityLogs).set({ isAiGenerated: true, aiConversationId: conversationId }).where(eq(activityLogs.id, activityId));
  const deadlock = Object.assign(new Error('deadlock detected'), { code: '40P01' });
  for (const undo of [
    () => undoRename(person, activityId),
    () => rollbackToPoint(post(person, { context: 'user_dashboard' }), { params: Promise.resolve({ activityId }) }),
    () => aiUndo(post(person, { mode: 'messages_and_changes' }), { params: Promise.resolve({ messageId }) }),
  ]) {
    vi.mocked(createPageVersion).mockRejectedValueOnce(deadlock);
    await expectBusy(await undo(), 'Something else changed at the same time. Try again.');
    expect(await titlesNow(person)).toEqual(['after']);
  }
  expect((await db.select({ isActive: messages.isActive }).from(messages).where(eq(messages.id, messageId)))[0].isActive).toBe(true);
  expect((await undoRename(person, activityId)).status).toBe(200);
  expect(await titlesNow(person)).toEqual(['before']);
}, 60_000);

it('should answer that it is busy when no turn comes, change nothing, and work again afterwards', async () => {
  const { userId } = person;
  const { activityId, pageId } = await rename(person);
  const conversationId = createId();
  const messageId = createId();
  await db.insert(conversations).values({ id: conversationId, userId, type: 'page', contextId: pageId });
  await db.insert(messages).values({ id: messageId, conversationId, userId, role: 'user', content: 'Hello' });
  const params = { params: Promise.resolve({ activityId }) };

  let release = () => {};
  const holding = withRollbackSlot('someone-else', () => new Promise<void>((resolve) => { release = resolve; }));
  const answers = await Promise.all([
    rollback(post(person, { context: 'page' }), params),
    rollbackToPoint(post(person, { context: 'user_dashboard' }), params),
    aiUndo(post(person, { mode: 'messages_and_changes' }), { params: Promise.resolve({ messageId }) }),
  ]);
  for (const answer of answers) await expectBusy(answer);
  expect(await titlesNow(person)).toEqual(['after']);
  expect((await db.select({ isActive: messages.isActive }).from(messages).where(eq(messages.id, messageId)))[0].isActive).toBe(true);

  release();
  await holding;
  expect((await rollback(post(person, { context: 'page' }), params)).status).toBe(200);
  expect(await titlesNow(person)).toEqual(['before']);
}, 60_000);

it('should answer a database error in plain words, change nothing, and work again afterwards', async () => {
  const { userId } = person;
  const { activityId, pageId } = await rename(person);
  const conversationId = createId();
  const messageId = createId();
  await db.insert(conversations).values({ id: conversationId, userId, type: 'page', contextId: pageId });
  // Sent before the rename, so undoing the message undoes the rename too
  await db.insert(messages).values({ id: messageId, conversationId, userId, role: 'user', content: 'Hello', createdAt: new Date(Date.now() - 60_000) });
  await db.update(activityLogs).set({ isAiGenerated: true, aiConversationId: conversationId }).where(eq(activityLogs.id, activityId));
  const params = { params: Promise.resolve({ activityId }) };
  const cause = Object.assign(new Error('null value in column'), { code: '23502' });

  for (const undo of [
    () => rollback(post(person, { context: 'page' }), params),
    () => rollbackToPoint(post(person, { context: 'user_dashboard' }), params),
    () => aiUndo(post(person, { mode: 'messages_and_changes' }), { params: Promise.resolve({ messageId }) }),
  ]) {
    vi.mocked(createPageVersion).mockRejectedValueOnce(new Error('Failed query: update "pages" params: after', { cause }));
    const answer = await undo();
    expect(answer.ok).toBe(false);
    const body = JSON.stringify(await answer.json());
    expect(body).toContain('Something went wrong and nothing was changed. Try again in a moment.');
    expect(body).not.toMatch(/null value|Failed query|params:/);
    expect(await titlesNow(person)).toEqual(['after']);
  }
  expect((await rollback(post(person, { context: 'page' }), params)).status).toBe(200);
  expect(await titlesNow(person)).toEqual(['before']);
}, 60_000);
