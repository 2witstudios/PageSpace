/**
 * POST /api/channels/[pageId]/unread and POST /api/messages/[conversationId]/unread against a real
 * Postgres (IMX-6.15), with real sessions, CSRF tokens and permission rules. The counts are read back
 * through the routes the Messages lists and the nav badges use.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { db } from '@pagespace/db/db';
import { eq, inArray } from '@pagespace/db/operators';
import { users } from '@pagespace/db/schema/auth';
import { channelMessages, channelReadStatus } from '@pagespace/db/schema/chat';
import { directMessages, dmConversations } from '@pagespace/db/schema/social';
import { factories } from '@pagespace/db/test/factories';
import { generateCSRFToken } from '@pagespace/lib/auth/csrf-utils';
import { sessionService } from '@pagespace/lib/auth/session-service';
import { COOKIE_CONFIG } from '@/lib/auth/cookie-config';
import { ensureTestDb } from '@/test/ensure-test-db';
import { GET as getBadges } from '../../sidebar/badges/route';
import { GET as getInbox } from '../../inbox/route';
import { POST as readChannel } from '../../channels/[pageId]/read/route';
import { POST as unreadChannel } from '../../channels/[pageId]/unread/route';
import { GET as getMessages, PATCH as readDm } from '../[conversationId]/route';
import { POST as unreadDm } from '../[conversationId]/unread/route';

const APP_ORIGIN = 'http://localhost:3000';
type Person = { id: string; headers: Record<string, string> };

const seeded: string[] = [];
let viewer: Person;
let other: Person;
let outsider: Person;
let channelId: string;
let conversationId: string;

const person = async (): Promise<Person> => {
  const user = await factories.createUser();
  seeded.push(user.id);
  const token = await sessionService.createSession({ userId: user.id, type: 'user', scopes: ['*'], expiresInMs: 3_600_000, authentication: null });
  const claims = await sessionService.validateSession(token);
  if (!claims) throw new Error('no session');
  return {
    id: user.id,
    headers: {
      cookie: `${COOKIE_CONFIG.session.name}=${token}`,
      origin: APP_ORIGIN,
      'content-type': 'application/json',
      'x-csrf-token': generateCSRFToken(claims.sessionId),
    },
  };
};

const get = (who: Person, path: string) => new Request(`${APP_ORIGIN}${path}`, { headers: who.headers });
const write = (who: Person, method: 'POST' | 'PATCH') => new Request(APP_ORIGIN, { method, headers: who.headers, body: '{}' });
const inChannel = () => ({ params: Promise.resolve({ pageId: channelId }) });
const inDm = () => ({ params: Promise.resolve({ conversationId }) });

const unreadIn = async (who: Person) => {
  const inbox = (await (await getInbox(get(who, '/api/inbox'))).json()) as { items: { id: string; unreadCount: number }[] };
  const badges = (await (await getBadges(get(who, '/api/sidebar/badges'))).json()) as { dms: number; channels: number };
  const rowOf = (id: string) => inbox.items.find((item) => item.id === id)?.unreadCount;
  return { channel: rowOf(channelId), dm: rowOf(conversationId), badges: { channels: badges.channels, dms: badges.dms } };
};
const post = async (who: Person, content: string, createdAt: Date, parentId: string | null = null) => {
  const [row] = await db.insert(channelMessages).values({ pageId: channelId, userId: who.id, content, createdAt, parentId }).returning();
  return row;
};
const message = async (who: Person, content: string, createdAt: Date) => {
  const [row] = await db.insert(directMessages).values({ conversationId, senderId: who.id, content, createdAt }).returning();
  return row;
};
const at = (minute: number) => new Date(Date.UTC(2026, 0, 5, 9, minute));

beforeAll(async () => {
  process.env.WEB_APP_URL = APP_ORIGIN;
  await ensureTestDb();
});
afterAll(async () => {
  if (seeded.length > 0) await db.delete(users).where(inArray(users.id, seeded));
});
beforeEach(async () => {
  viewer = await person();
  other = await person();
  outsider = await person();
  const drive = await factories.createDrive(other.id);
  await factories.createDriveMember(drive.id, viewer.id, { role: 'MEMBER', acceptedAt: new Date() });
  channelId = (await factories.createPage(drive.id, { type: 'CHANNEL', title: 'launch' })).id;
  const [conversation] = await db.insert(dmConversations).values({ participant1Id: viewer.id, participant2Id: other.id }).returning();
  conversationId = conversation.id;
});

describe('POST /api/channels/[pageId]/unread', () => {
  it('given a read channel, should make the newest post by someone else unread, for the viewer only', async () => {
    await post(other, 'first', at(1));
    await post(other, 'second', at(2));
    await post(viewer, 'mine', at(3));
    await readChannel(write(viewer, 'POST'), inChannel());
    await db.insert(channelReadStatus).values({ userId: other.id, channelId, lastReadAt: at(30) });
    expect((await unreadIn(viewer)).channel).toBe(0);

    const response = await unreadChannel(write(viewer, 'POST'), inChannel());

    expect([response.status, await response.json()]).toEqual([200, { success: true, unreadCount: 1 }]);
    expect(await unreadIn(viewer)).toMatchObject({ channel: 1, badges: { channels: 1 } });
    expect((await unreadIn(other)).channel).toBe(0);

    await readChannel(write(viewer, 'POST'), inChannel());
    expect((await unreadIn(viewer)).channel).toBe(0);
  });

  it('given a channel that is already further behind, or was never opened, should leave it as unread as it was', async () => {
    await post(other, 'first', at(1));
    await post(other, 'second', at(2));
    expect(await (await unreadChannel(write(viewer, 'POST'), inChannel())).json()).toEqual({ success: true, unreadCount: 2 });

    await db.insert(channelReadStatus).values({ userId: viewer.id, channelId, lastReadAt: at(0) });
    expect(await (await unreadChannel(write(viewer, 'POST'), inChannel())).json()).toEqual({ success: true, unreadCount: 2 });
  });

  it('given a newer reply in a thread, should start from the newest post in the channel itself', async () => {
    const root = await post(other, 'root', at(1));
    await post(other, 'reply', at(2), root.id);
    await readChannel(write(viewer, 'POST'), inChannel());
    await unreadChannel(write(viewer, 'POST'), inChannel());

    const [status] = await db.select().from(channelReadStatus).where(eq(channelReadStatus.channelId, channelId));
    expect(status.lastReadAt.getTime()).toBe(at(1).getTime() - 1);
  });

  it('given a channel nobody else has posted in, should answer 409', async () => {
    await post(viewer, 'mine', at(1));
    await readChannel(write(viewer, 'POST'), inChannel());
    expect((await unreadChannel(write(viewer, 'POST'), inChannel())).status).toBe(409);
    expect((await unreadIn(viewer)).channel).toBe(0);
  });

  it('given someone who cannot view the channel, should refuse', async () => {
    await post(other, 'first', at(1));
    expect((await unreadChannel(write(outsider, 'POST'), inChannel())).status).toBe(403);
  });
});

describe('POST /api/messages/[conversationId]/unread', () => {
  const sentBy = async (who: Person) => {
    const body = (await (await getMessages(get(who, `/api/messages/${conversationId}`), inDm())).json()) as {
      messages: { senderId: string; isRead: boolean }[];
    };
    return body.messages.filter((row) => row.senderId === who.id).map((row) => row.isRead);
  };

  it('given a read DM, should make the other person’s newest message unread and keep it read for its sender', async () => {
    await message(other, 'first', at(1));
    await message(other, 'second', at(2));
    await message(viewer, 'mine', at(3));
    await readDm(write(viewer, 'PATCH'), inDm());
    expect((await unreadIn(viewer)).dm).toBe(0);

    const response = await unreadDm(write(viewer, 'POST'), inDm());

    expect([response.status, await response.json()]).toEqual([200, { success: true, unreadCount: 1 }]);
    expect(await unreadIn(viewer)).toMatchObject({ dm: 1, badges: { dms: 1 } });
    expect(await sentBy(other)).toEqual([true, true]);

    await readDm(write(viewer, 'PATCH'), inDm());
    expect((await unreadIn(viewer)).dm).toBe(0);
  });

  it('given a DM that was never read, should leave it unread and not show it read to its sender', async () => {
    await message(other, 'first', at(1));
    await message(other, 'second', at(2));
    expect(await (await unreadDm(write(viewer, 'POST'), inDm())).json()).toEqual({ success: true, unreadCount: 2 });
    expect(await sentBy(other)).toEqual([false, false]);
  });

  it('given a DM the other person never wrote in, should answer 409', async () => {
    await message(viewer, 'mine', at(1));
    expect((await unreadDm(write(viewer, 'POST'), inDm())).status).toBe(409);
  });

  it('given someone who is not in the conversation, should answer as for one that does not exist', async () => {
    await message(other, 'first', at(1));
    expect((await unreadDm(write(outsider, 'POST'), inDm())).status).toBe(404);
  });
});
