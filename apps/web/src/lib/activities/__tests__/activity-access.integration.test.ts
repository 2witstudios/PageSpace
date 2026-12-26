/**
 * Who reads which activity rows, against a real Postgres with real sessions and the real routes: the feed, its export
 * and actor list, page and drive history, and the single activity all apply the page and conversation rules, with
 * counts and paging that match the rows, and none of them returns a snapshot or a stored content reference.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createId } from '@paralleldrive/cuid2';
import { db } from '@pagespace/db/db';
import { eq, inArray } from '@pagespace/db/operators';
import { users } from '@pagespace/db/schema/auth';
import { channelMessages } from '@pagespace/db/schema/chat';
import { conversations, messages } from '@pagespace/db/schema/conversations';
import { drives, pages } from '@pagespace/db/schema/core';
import { activityLogs } from '@pagespace/db/schema/monitoring';
import { factories } from '@pagespace/db/test/factories';
import { deleteDrives } from '@pagespace/db/test/cleanup';
import { sessionService } from '@pagespace/lib/auth/session-service';
import { COOKIE_CONFIG } from '@/lib/auth/cookie-config';
import { credentialActor } from '@pagespace/lib/permissions/access-actor';
import { getActivity } from '@pagespace/sdk';
import { activityTools } from '@/lib/ai/tools/activity-tools';
import type { ToolExecutionContext } from '@/lib/ai/core/types';
import { ensureTestDb } from '@/test/ensure-test-db';
import { GET as feed } from '@/app/api/activities/route';
import { GET as actors } from '@/app/api/activities/actors/route';
import { GET as exportCsv } from '@/app/api/activities/export/route';
import { GET as single } from '@/app/api/activities/[activityId]/route';
import { GET as driveHistory } from '@/app/api/drives/[driveId]/history/route';
import { GET as pageHistory } from '@/app/api/pages/[pageId]/history/route';

interface Person { id: string; cookie: string }

const seeded: string[] = [];
let owner: Person;
let admin: Person;
/** Can edit the private page and the agent page. */
let editor: Person;
/** A drive member with no access to the private page. */
let member: Person;
let outsider: Person;
let driveId: string;
let openPage: string;
let privatePage: string;

async function person(name: string): Promise<Person> {
  const { id } = await factories.createUser({ name });
  seeded.push(id);
  const token = await sessionService.createSession({ userId: id, type: 'user', scopes: ['*'], expiresInMs: 3_600_000, authentication: null });
  return { id, cookie: `${COOKIE_CONFIG.session.name}=${token}` };
}

beforeAll(ensureTestDb);
afterAll(async () => {
  if (seeded.length === 0) return;
  // Log rows point at people, drives and pages at once, so they go first
  await db.delete(activityLogs).where(inArray(activityLogs.userId, seeded));
  await deleteDrives(inArray(drives.ownerId, seeded));
  await db.delete(users).where(inArray(users.id, seeded));
});
beforeEach(async () => {
  [owner, admin, editor, member, outsider] = [await person('Owner'), await person('Admin'), await person('Editor'), await person('Member'), await person('Outsider')];
  driveId = (await factories.createDrive(owner.id)).id;
  await factories.createDriveMember(driveId, admin.id, { role: 'ADMIN', acceptedAt: new Date() });
  for (const { id } of [editor, member]) await factories.createDriveMember(driveId, id, { role: 'MEMBER', acceptedAt: new Date() });
  openPage = (await factories.createPage(driveId, { title: 'Open' })).id;
  privatePage = (await factories.createPage(driveId, { title: 'Private', isPrivate: true })).id;
  await factories.createPagePermission(privatePage, editor.id, { canEdit: true });
});

let clock = 0;
async function log(overrides: Partial<typeof activityLogs.$inferInsert> = {}): Promise<string> {
  const id = createId();
  clock += 1;
  await db.insert(activityLogs).values({
    id, timestamp: new Date(Date.now() - 60_000 + clock), userId: owner.id, actorEmail: 'someone@example.com', operation: 'update',
    resourceType: 'page', resourceId: openPage, resourceTitle: 'Open', driveId, pageId: openPage,
    updatedFields: ['title'], previousValues: { title: 'Before' }, newValues: { title: 'After' },
    contentSnapshot: 'marker-snapshot', contentRef: 'marker-ref', stateHashBefore: 'marker-hash', metadata: { note: 'marker-note' },
    ...overrides,
  });
  return id;
}
const logPrivate = () => log({ resourceId: privatePage, pageId: privatePage, resourceTitle: 'Private' });

/** An edited AI chat message on `pageId` in a conversation of `userId`. Null: recorded while the chat was on no page; the chat itself has been moved since. */
async function logMessage(userId: string, options: { pageId?: string | null; isShared?: boolean } = {}) {
  const { pageId = openPage, isShared = false } = options;
  const conversationId = createId();
  const messageId = createId();
  await db.insert(conversations).values({ id: conversationId, userId, type: 'page', contextId: pageId ?? openPage, isShared });
  await db.insert(messages).values({ id: messageId, conversationId, userId, role: 'user', content: 'marker-now' });
  const activityId = await log({
    userId, operation: 'message_update', resourceType: 'message', resourceId: messageId, resourceTitle: null, pageId, driveId: pageId ? driveId : null,
    updatedFields: null, previousValues: { content: 'marker-before' }, newValues: { content: 'marker-now' }, contentSnapshot: null, contentRef: null,
    metadata: { conversationType: pageId ? 'ai_chat' : 'global' },
  });
  return { activityId, messageId, conversationId };
}

const get = (who: Person, path: string) => new Request(`http://localhost${path}`, { headers: { cookie: who.cookie } });
const json = async (response: Response) => ({ status: response.status, body: await response.json() });
const list = async (who: Person, query: string) => json(await feed(get(who, `/api/activities?${query}`)));
const idsOf = (rows: { id: string }[]) => rows.map(({ id }) => id);
const feedIds = async (who: Person, query: string) => {
  const { status, body } = await list(who, query);
  expect(status).toBe(200);
  expect(body.pagination.total).toBe(body.activities.length);
  return idsOf(body.activities);
};
const one = async (who: Person, id: string) =>
  json(await single(get(who, '/api/activities/x'), { params: Promise.resolve({ activityId: id }) }));
const history = async (who: Person, pageId: string) =>
  json(await pageHistory(get(who, '/api/pages/x/history'), { params: Promise.resolve({ pageId }) }));
const drive = () => `context=drive&driveId=${driveId}`;
/** What the AI activity tool answers this person, as text. */
const askTool = async (who: Person) => JSON.stringify(await activityTools.get_activity.execute!({
  since: '24h', excludeOwnActivity: false, includeAiChanges: true, limit: 50, maxOutputChars: 20000, includeDiffs: true, includeContentDiffs: false,
}, { toolCallId: '1', messages: [], experimental_context: { userId: who.id, accessActor: credentialActor(who.id, null) } as ToolExecutionContext }));
const NOT_FOUND = { status: 404, body: { error: 'Activity not found' } };

describe('the activity feed — pages', () => {
  it('should list the rows of pages each person can view, with counts and paging to match', async () => {
    const first = await log();
    const hidden = await logPrivate();
    const last = await log();
    for (const who of [owner, admin, editor]) expect(await feedIds(who, drive())).toEqual([last, hidden, first]);
    expect(await feedIds(member, drive())).toEqual([last, first]);

    const { body: page } = await list(member, `${drive()}&limit=1&offset=1`);
    expect(idsOf(page.activities)).toEqual([first]);
    expect(page.pagination).toEqual({ total: 2, limit: 1, offset: 1, hasMore: false });
    expect((await list(outsider, drive())).status).toBe(403);
  });

  it('should leave out own rows on a page the person can no longer view', async () => {
    const own = await log({ userId: member.id });
    await log({ userId: member.id, resourceId: privatePage, pageId: privatePage });
    expect(await feedIds(member, 'context=user')).toEqual([own]);
  });

  it('should keep a trashed page for the people who could view it', async () => {
    const open = await log({ operation: 'trash' });
    const hidden = await logPrivate();
    await db.update(pages).set({ isTrashed: true }).where(inArray(pages.id, [openPage, privatePage]));
    expect(await feedIds(admin, drive())).toEqual([hidden, open]);
    expect(await feedIds(editor, drive())).toEqual([hidden, open]);
    expect(await feedIds(member, drive())).toEqual([open]);
  });

  it('should keep a page deleted for good for drive admins and the person who made the change', async () => {
    const id = await log({ userId: editor.id, resourceId: privatePage, pageId: null, resourceTitle: 'Private' });
    expect(await feedIds(admin, drive())).toEqual([id]);
    expect(await feedIds(editor, drive())).toEqual([id]);
    expect(await feedIds(member, drive())).toEqual([]);
    for (const who of [admin, editor]) expect(await askTool(who)).toContain('Private');
    expect(await askTool(member)).not.toContain('Private');
  });

  it('should keep drive rows that have no page', async () => {
    const id = await log({ resourceType: 'drive', resourceId: driveId, pageId: null });
    expect(await feedIds(member, drive())).toEqual([id]);
  });

  it('should return no snapshot, content reference, hash or stored metadata', async () => {
    const id = await log();
    const { body } = await list(member, drive());
    expect(body.activities[0]).toMatchObject({ id, previousValues: { title: 'Before' }, contentSnapshot: null, contentRef: null, metadata: null });
    const history1 = (await history(member, openPage)).body;
    expect(history1.versions[0]).toMatchObject({ id, canRollback: true });
    const all = [body, history1, (await one(member, id)).body];
    expect(JSON.stringify(all)).not.toMatch(/marker-/);
  });
});

describe('the published SDK', () => {
  it('should accept the feed as it is returned', async () => {
    await log();
    await logMessage(member.id);
    const { body } = await list(member, drive());
    expect(body.activities).toHaveLength(2);
    expect(getActivity.outputSchema.safeParse(body).error).toBeUndefined();
  });
});

describe('page history — what can be undone', () => {
  it('should say so from the stored values or the presence of a snapshot', async () => {
    const neither = await log({ previousValues: null, contentSnapshot: null });
    const snapshot = await log({ previousValues: null });
    const values = await log({ contentSnapshot: null });
    const { versions } = (await history(member, openPage)).body;
    expect(versions.map((v: { id: string; canRollback: boolean }) => [v.id, v.canRollback])).toEqual([[values, true], [snapshot, true], [neither, false]]);
  });
});

describe('the activity feed — AI chats', () => {
  it('should list a private chat message for its owner only', async () => {
    const { activityId } = await logMessage(member.id);
    for (const query of [drive(), `context=page&pageId=${openPage}`]) {
      expect(await feedIds(member, query)).toEqual([activityId]);
      for (const who of [owner, admin, editor]) expect(await feedIds(who, query)).toEqual([]);
    }
    expect((await history(admin, openPage)).body).toMatchObject({ versions: [], pagination: { total: 0 } });
    expect((await history(member, openPage)).body.pagination.total).toBe(1);
  });

  it('should list a shared chat message for everyone who can view its page', async () => {
    const { activityId } = await logMessage(editor.id, { pageId: privatePage, isShared: true });
    for (const who of [owner, admin, editor]) expect(await feedIds(who, drive())).toEqual([activityId]);
    expect(await feedIds(member, drive())).toEqual([]);
  });

  it('should list a shared chat that was deleted for its owner only, with its messages', async () => {
    const { activityId, conversationId } = await logMessage(editor.id, { pageId: privatePage, isShared: true });
    const aboutChat = await log({ userId: editor.id, resourceType: 'conversation', resourceId: conversationId, pageId: privatePage, resourceTitle: null });
    for (const who of [owner, editor]) expect(await feedIds(who, drive())).toEqual([aboutChat, activityId]);

    await db.update(conversations).set({ isActive: false }).where(eq(conversations.id, conversationId));

    expect(await feedIds(editor, drive())).toEqual([aboutChat, activityId]);
    for (const who of [owner, admin]) {
      expect(await feedIds(who, drive())).toEqual([]);
      expect(await one(who, activityId)).toEqual(NOT_FOUND);
      expect((await history(who, privatePage)).body.pagination.total).toBe(0);
    }
  });

  it('should list a message recorded before its chat was moved to a page on its owner’s dashboard only', async () => {
    const { activityId } = await logMessage(member.id, { pageId: null });
    expect(await feedIds(member, 'context=user')).toEqual([activityId]);
    expect(await one(owner, activityId)).toEqual(NOT_FOUND);
  });

  it('should treat a conversation row like its messages', async () => {
    const { activityId, conversationId } = await logMessage(member.id);
    const undo = await log({ userId: member.id, resourceType: 'conversation', resourceId: conversationId, operation: 'conversation_undo' });
    expect(await feedIds(member, drive())).toEqual([undo, activityId]);
    expect(await feedIds(admin, drive())).toEqual([]);
  });

  it('should list channel messages by page access alone', async () => {
    const channel = await factories.createPage(driveId, { type: 'CHANNEL' });
    const messageId = createId();
    await db.insert(channelMessages).values({ id: messageId, content: 'hello', pageId: channel.id, userId: owner.id });
    const row = { resourceType: 'message' as const, resourceId: messageId, pageId: channel.id, operation: 'message_update' };
    const marked = await log({ ...row, metadata: { conversationType: 'channel' } });
    const unmarked = await log({ ...row, metadata: null });
    expect(await feedIds(member, drive())).toEqual([unmarked, marked]);
  });

  it('should list a deleted channel message without its text', async () => {
    const channel = await factories.createPage(driveId, { type: 'CHANNEL' });
    const post = async (isActive: boolean) => {
      const resourceId = createId();
      await db.insert(channelMessages).values({ id: resourceId, content: 'marker-text', pageId: channel.id, userId: owner.id, isActive });
      return log({
        resourceType: 'message', resourceId, pageId: channel.id, operation: 'create', isAiGenerated: true,
        previousValues: { content: 'marker-text' }, newValues: { content: 'marker-text' }, contentSnapshot: null, contentRef: null, metadata: { conversationType: 'channel' },
      });
    };
    const deleted = await post(false);
    const purged = await log({
      resourceType: 'message', resourceId: createId(), pageId: channel.id, operation: 'create',
      newValues: { content: 'marker-text' }, previousValues: null, contentSnapshot: null, contentRef: null, metadata: { conversationType: 'channel' },
    });
    const responses = [
      (await list(member, drive())).body.activities,
      (await history(member, channel.id)).body.versions,
      (await json(await driveHistory(get(admin, '/api/drives/x/history'), { params: Promise.resolve({ driveId }) }))).body.versions,
    ];
    for (const rows of responses) {
      expect(idsOf(rows)).toEqual([purged, deleted]);
      for (const row of rows) expect(row).toMatchObject({ previousValues: null, newValues: null });
    }
    const alone = await one(member, deleted);
    expect(alone.body.activity).toMatchObject({ id: deleted, previousValues: null, newValues: null });
    expect(JSON.stringify([responses, alone, await askTool(member)])).not.toContain('marker-text');

    const kept = await post(true);
    expect((await one(member, kept)).body.activity.newValues).toEqual({ content: 'marker-text' });
  });
});

describe('the other readers of the log', () => {
  it('should export and name actors from the same rows', async () => {
    await log({ userId: editor.id, actorDisplayName: 'Editor' });
    await log({ userId: admin.id, actorDisplayName: 'Admin', resourceId: privatePage, pageId: privatePage, resourceTitle: 'Private' });
    const csv = async (who: Person) => (await (await exportCsv(get(who, `/api/activities/export?${drive()}`))).text()).trim().split('\r\n').slice(1);
    expect(await csv(admin)).toHaveLength(2);
    expect(await csv(member)).toHaveLength(1);
    const names = async (who: Person) => ((await json(await actors(get(who, `/api/activities/actors?${drive()}`)))).body.actors as { name: string }[]).map(({ name }) => name);
    expect(await names(admin)).toEqual(['Admin', 'Editor']);
    expect(await names(member)).toEqual(['Editor']);
  });

  it('should list drive history for an admin without other people’s chats', async () => {
    const id = await logPrivate();
    await logMessage(member.id);
    const { body } = await json(await driveHistory(get(admin, '/api/drives/x/history'), { params: Promise.resolve({ driveId }) }));
    expect(idsOf(body.versions)).toEqual([id]);
    expect(body.pagination.total).toBe(1);
    expect(JSON.stringify(body)).not.toMatch(/marker-/);
  });

  it('should give the AI activity tool the chats its person may open', async () => {
    const { conversationId } = await logMessage(member.id);
    expect(await askTool(member)).toContain(openPage);
    expect(await askTool(admin)).not.toContain(openPage);
    await db.update(conversations).set({ isShared: true }).where(eq(conversations.id, conversationId));
    expect(await askTool(admin)).toContain(openPage);
  });

  it('should answer for one activity as for an unknown one unless the person may read it', async () => {
    const page = await logPrivate();
    const { activityId: chat } = await logMessage(editor.id, { pageId: privatePage });
    for (const who of [member, outsider]) {
      for (const id of [page, chat, createId()]) expect(await one(who, id)).toEqual(NOT_FOUND);
    }
    expect(await one(admin, chat)).toEqual(NOT_FOUND);
    expect((await one(admin, page)).status).toBe(200);
    expect((await one(editor, chat)).body.activity.id).toBe(chat);
  });
});
