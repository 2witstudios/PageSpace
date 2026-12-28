/**
 * What an open channel is told after an undo or redo of a channel message's change (#3556), on all three undo routes,
 * and what it then reads. Real Postgres, sessions, routes and permission checks; only the call to realtime is caught.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createId } from '@paralleldrive/cuid2';
import { db } from '@pagespace/db/db';
import { desc, eq, inArray } from '@pagespace/db/operators';
import { users } from '@pagespace/db/schema/auth';
import { channelMessages } from '@pagespace/db/schema/chat';
import { conversations, messages } from '@pagespace/db/schema/conversations';
import { drives, pages } from '@pagespace/db/schema/core';
import { activityLogs } from '@pagespace/db/schema/monitoring';
import { factories } from '@pagespace/db/test/factories';
import { deleteDrives } from '@pagespace/db/test/cleanup';
import { sessionService } from '@pagespace/lib/auth/session-service';
import { generateCSRFToken } from '@pagespace/lib/auth/csrf-utils';
import { COOKIE_CONFIG } from '@/lib/auth/cookie-config';
import { ensureTestDb } from '@/test/ensure-test-db';
import { POST as aiUndo } from '@/app/api/ai/chat/messages/[messageId]/undo/route';
import { GET as readMessage } from '@/app/api/channels/[pageId]/messages/[messageId]/route';
import { POST as rollback } from '../rollback/route';
import { POST as rollbackToPoint } from '../rollback-to-point/route';

const EARLIER = new Date('2026-01-05T09:00:00.000Z');
const LATER = new Date('2026-01-05T10:00:00.000Z');

const seeded: string[] = [];
let ownerId: string;
let driveId: string;
let channelId: string;
let askedId: string;
let conversationId: string;
let headers: Record<string, string>;

const signIn = async (userId: string) => {
  const token = await sessionService.createSession({ userId, type: 'user', scopes: ['*'], expiresInMs: 3_600_000, authentication: null });
  const claims = await sessionService.validateSession(token);
  return {
    cookie: `${COOKIE_CONFIG.session.name}=${token}`, 'content-type': 'application/json',
    'x-csrf-token': generateCSRFToken(claims!.sessionId), origin: process.env.WEB_APP_URL ?? 'http://localhost',
  };
};

beforeAll(ensureTestDb);
beforeEach(async () => {
  ownerId = (await factories.createUser()).id;
  seeded.push(ownerId);
  driveId = (await factories.createDrive(ownerId)).id;
  channelId = (await factories.createPage(driveId, { type: 'CHANNEL', title: 'A channel' })).id;
  // The AI chat that made the changes
  conversationId = createId();
  askedId = createId();
  await db.insert(conversations).values({ id: conversationId, userId: ownerId, type: 'page', contextId: channelId });
  await db.insert(messages).values({ id: askedId, conversationId, userId: ownerId, role: 'user', content: 'Do it', createdAt: new Date(Date.now() - 60_000) });
  headers = await signIn(ownerId);
  vi.stubEnv('INTERNAL_REALTIME_URL', 'http://realtime.test');
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({ success: true })));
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

async function store(row: Partial<typeof channelMessages.$inferInsert> = {}): Promise<string> {
  const id = createId();
  await db.insert(channelMessages).values({ id, pageId: channelId, userId: ownerId, content: 'After', ...row });
  return id;
}
type Row = Partial<typeof activityLogs.$inferInsert>;
const stored = async (messageId: string) => (await db.select().from(channelMessages).where(eq(channelMessages.id, messageId)))[0];
/** A change the owner had an AI make to a channel message, so that every route can undo it. */
async function change(messageId: string, row: Row): Promise<string> {
  const id = createId();
  await db.insert(activityLogs).values({
    id, userId: ownerId, actorEmail: 'actor@example.com', operation: 'message_delete', resourceType: 'message', resourceId: messageId, driveId, pageId: channelId,
    isAiGenerated: true, aiConversationId: conversationId, metadata: { conversationType: 'channel' }, timestamp: new Date(Date.now() - 2000), ...row,
  });
  return id;
}
// A deletion is logged without the text (`channel-tools.ts`)
const deleted: Row = { operation: 'message_delete' };
const edited: Row = { operation: 'message_update', previousValues: { content: 'Before' }, newValues: { content: 'After' } };
const created: Row = { operation: 'create', previousValues: null, newValues: { content: 'After' } };

const post = (body: object) => new Request('http://localhost/api/x', { method: 'POST', headers, body: JSON.stringify(body) });
const params = (activityId: string) => ({ params: Promise.resolve({ activityId }) });
const undoOne = (id: string) => rollback(post({ context: 'drive' }), params(id));
const routes: [string, (activityId: string) => Promise<Response>][] = [
  ['one undo', undoOne],
  ['a rollback to a point', (id) => rollbackToPoint(post({ context: 'drive' }), params(id))],
  ['an AI undo', () => aiUndo(post({ mode: 'messages_and_changes' }), { params: Promise.resolve({ messageId: askedId }) })],
];
async function done(response: Response) {
  expect({ status: response.status, error: response.ok ? null : await response.json() }).toEqual({ status: 200, error: null });
}
const lastUndo = async () => {
  const rows = await db.select({ id: activityLogs.id, of: activityLogs.rollbackFromActivityId }).from(activityLogs).where(eq(activityLogs.userId, ownerId)).orderBy(desc(activityLogs.timestamp));
  return rows.find(({ of }) => of !== null)!.id;
};
/** What was broadcast about messages since the last time this was asked. */
const told = () => {
  const sent = vi.mocked(fetch).mock.calls.filter(([url]) => String(url).endsWith('/api/broadcast')).map(([, init]) => JSON.parse(String(init?.body)));
  vi.mocked(fetch).mockClear();
  return sent.filter(({ event }) => /^(message|channel|thread)_/.test(event));
};
const restored = (messageId: string, parentId: string | null = null) =>
  ({ channelId, event: 'message_restored', payload: { messageId, channelId, parentId } });
const replies = (rootId: string, replyCount: number, lastReplyAt: Date | null) =>
  ({ channelId, event: 'thread_reply_count_updated', payload: { rootId, replyCount, lastReplyAt: lastReplyAt?.toISOString() ?? null } });
const gone = (messageId: string) => ({ channelId, event: 'message_deleted', payload: { messageId } });

const read = (messageId: string, options: { page?: string; as?: Record<string, string> } = {}) => {
  const pageId = options.page ?? channelId;
  return readMessage(new Request(`http://localhost/api/channels/${pageId}/messages/${messageId}`, { headers: options.as ?? headers }), { params: Promise.resolve({ pageId, messageId }) });
};
const shown = async (messageId: string) => {
  const response = await read(messageId);
  return response.ok ? ((await response.json()) as { content: string }).content : response.status;
};

describe.each(routes)('%s', (_name, undo) => {
  it('of a deletion should say that the message is back, and a redo that it is gone again', async () => {
    const id = await store({ isActive: false });
    await done(await undo(await change(id, deleted)));
    expect(told()).toEqual([restored(id)]);
    expect(await shown(id)).toBe('After');

    await done(await undoOne(await lastUndo()));
    expect(told()).toEqual([gone(id)]);
    expect(await shown(id)).toBe(404);
  });

  it('of an edit should say that the message changed, and so should a redo', async () => {
    const id = await store();
    await done(await undo(await change(id, edited)));
    expect(told()).toEqual([restored(id)]);
    expect(await shown(id)).toBe('Before');

    await done(await undoOne(await lastUndo()));
    expect(told()).toEqual([restored(id)]);
    expect(await shown(id)).toBe('After');
  });

  it('of a new message should say that it is gone, and a redo that it is back', async () => {
    const id = await store();
    await done(await undo(await change(id, created)));
    expect(told()).toEqual([gone(id)]);

    await done(await undoOne(await lastUndo()));
    expect(told()).toEqual([restored(id)]);
  });

  it('of a thread reply should name its thread', async () => {
    const rootId = await store();
    const id = await store({ parentId: rootId, isActive: false, createdAt: LATER });
    await done(await undo(await change(id, deleted)));
    expect(told()).toEqual([restored(id, rootId), replies(rootId, 1, LATER)]);
    expect(await shown(id)).toBe('After');
  });

  it('of a deleted reply should count it again, and a redo should not', async () => {
    const rootId = await store({ replyCount: 1, lastReplyAt: EARLIER });
    await store({ parentId: rootId, createdAt: EARLIER });
    const id = await store({ parentId: rootId, isActive: false, createdAt: LATER });
    await done(await undo(await change(id, deleted)));
    expect(await stored(rootId)).toMatchObject({ replyCount: 2, lastReplyAt: LATER });
    expect(told()).toEqual([restored(id, rootId), replies(rootId, 2, LATER)]);

    await done(await undoOne(await lastUndo()));
    expect(await stored(rootId)).toMatchObject({ replyCount: 1, lastReplyAt: EARLIER });
    expect(told()).toEqual([gone(id), replies(rootId, 1, EARLIER)]);
  });

  it('of a new reply should no longer count it', async () => {
    const rootId = await store({ replyCount: 1, lastReplyAt: LATER });
    const id = await store({ parentId: rootId, createdAt: LATER });
    await done(await undo(await change(id, created)));
    expect(await stored(rootId)).toMatchObject({ replyCount: 0, lastReplyAt: null });
    expect(told()).toEqual([gone(id), replies(rootId, 0, null)]);
  });

  it('of an edit should take the edited mark away, and a redo should put it back as it was', async () => {
    const id = await store({ editedAt: LATER });
    const editedAt = async () => {
      const [row, message] = [await stored(id), await (await read(id)).json()];
      expect(message.editedAt).toBe(row.editedAt?.toISOString() ?? null);
      return row.editedAt;
    };
    await done(await undo(await change(id, edited)));
    expect(await editedAt()).toBeNull();
    await done(await undoOne(await lastUndo()));
    expect(await editedAt()).toEqual(LATER);
    // Undoing the redo is the original again, not one more edit.
    await done(await undoOne(await lastUndo()));
    expect(await stored(id)).toMatchObject({ content: 'Before', editedAt: null });
  });

  it.each(['the reply', 'its copy in the channel'])('of an edit of %s should change both, and so should a redo', async (which) => {
    const rootId = await store({ replyCount: 1, lastReplyAt: EARLIER });
    const replyId = await store({ parentId: rootId, createdAt: EARLIER, editedAt: LATER });
    const copyId = await store({ mirroredFromId: replyId, createdAt: EARLIER, editedAt: LATER });
    const both = async () => [await stored(replyId), await stored(copyId)].map(({ content, editedAt }) => ({ content, editedAt }));
    const toldOfBoth = () => {
      const sent = told();
      expect(sent).toHaveLength(which === 'the reply' ? 3 : 2);
      expect(sent).toEqual(expect.arrayContaining([restored(replyId, rootId), restored(copyId)]));
    };
    await done(await undo(await change(which === 'the reply' ? replyId : copyId, edited)));
    expect(await both()).toEqual([{ content: 'Before', editedAt: null }, { content: 'Before', editedAt: null }]);
    toldOfBoth();

    await done(await undoOne(await lastUndo()));
    expect(await both()).toEqual([{ content: 'After', editedAt: LATER }, { content: 'After', editedAt: LATER }]);
    toldOfBoth();
  });

  it('of a deleted reply should leave a deleted copy of it deleted', async () => {
    const rootId = await store();
    const id = await store({ parentId: rootId, isActive: false });
    const copyId = await store({ mirroredFromId: id, isActive: false });
    await done(await undo(await change(id, deleted)));
    expect((await stored(copyId)).isActive).toBe(false);
    expect(told().map(({ payload }) => payload.messageId)).not.toContain(copyId);
  });

  it('should still stand when realtime cannot be reached', async () => {
    const id = await store({ isActive: false });
    vi.mocked(fetch).mockRejectedValue(new Error('down'));
    await done(await undo(await change(id, deleted)));
    expect(await shown(id)).toBe('After');
  });
});

it.each(routes.slice(1))('%s should tell of each message once, whatever was done to it', async (_name, undo) => {
  const [both, other] = [await store({ isActive: false }), await store({ isActive: false })];
  const first = await change(both, { ...edited, timestamp: new Date(Date.now() - 4000) });
  await change(both, { ...deleted, timestamp: new Date(Date.now() - 3000) });
  await change(other, deleted);
  await done(await undo(first));
  const sent = told();
  expect(sent).toHaveLength(2);
  expect(sent).toEqual(expect.arrayContaining([restored(both), restored(other)]));
  expect(await shown(both)).toBe('Before');
});

it('undoing the deletion of a reply, then of the message it answers, should count the reply', async () => {
  const rootId = await store({ isActive: false });
  const id = await store({ parentId: rootId, isActive: false });
  await done(await undoOne(await change(id, deleted)));
  await done(await undoOne(await change(rootId, deleted)));
  expect(await stored(rootId)).toMatchObject({ isActive: true, replyCount: 1 });
});

describe('reading one message', () => {
  it('should answer in the shape of the list, with whom it quotes', async () => {
    const quotedMessageId = await store({ content: 'Quoted' });
    const id = await store({ quotedMessageId });
    const message = await (await read(id)).json();
    expect(message).toMatchObject({ id, content: 'After', userId: ownerId, user: { id: ownerId }, reactions: [], quotedMessage: { id: quotedMessageId } });
  });

  it('should not find a message that is deleted, in another channel, or in the thread of a deleted one', async () => {
    const elsewhere = (await factories.createPage(driveId, { type: 'CHANNEL', title: 'Another' })).id;
    const rootId = await store({ isActive: false });
    expect((await read(await store({ isActive: false }))).status).toBe(404);
    expect((await read(await store({ pageId: elsewhere }))).status).toBe(404);
    expect((await read(await store({ parentId: rootId }))).status).toBe(404);
  });

  it('should refuse someone who may not see the channel', async () => {
    const memberId = (await factories.createUser()).id;
    seeded.push(memberId);
    await factories.createDriveMember(driveId, memberId, { role: 'MEMBER', acceptedAt: new Date() });
    const id = await store();
    const as = await signIn(memberId);
    expect((await read(id, { as })).status).toBe(200);
    await db.update(pages).set({ isPrivate: true }).where(eq(pages.id, channelId));
    const refused = await read(id, { as });
    expect(refused.status).toBe(403);
    expect(await refused.text()).not.toContain('After');
  });
});
