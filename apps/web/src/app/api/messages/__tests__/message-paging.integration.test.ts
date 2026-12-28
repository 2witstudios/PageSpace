/**
 * Paging through messages stored within one millisecond (#3547), over a real Postgres and the real routes.
 * Postgres keeps microseconds and a JavaScript Date does not, so only a real database can show a page
 * boundary that falls between two such messages. The four lists: a channel and a DM (newest page first,
 * then older), and the replies of a thread in each, both ways: oldest page first, as builds before #3555
 * ask, and newest page first, as a thread is read now.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { db } from '@pagespace/db/db';
import { inArray, sql } from '@pagespace/db/operators';
import { users } from '@pagespace/db/schema/auth';
import { channelMessages } from '@pagespace/db/schema/chat';
import { directMessages, dmConversations } from '@pagespace/db/schema/social';
import { factories } from '@pagespace/db/test/factories';
import { sessionService } from '@pagespace/lib/auth/session-service';
import { channelMessageRepository } from '@pagespace/lib/services/channel-message-repository';
import { COOKIE_CONFIG } from '@/lib/auth/cookie-config';
import { ensureTestDb } from '@/test/ensure-test-db';
import { GET as getChannel } from '../../channels/[pageId]/messages/route';
import { GET as getDm } from '../[conversationId]/route';

type Page = { messages: { id: string; createdAt: string }[]; nextCursor: string | null; hasMore: boolean };

const seeded: string[] = [];
let viewerId: string;
let cookie: string;
let channelId: string;
let conversationId: string;

/** `micros` past 09:00:00.123, so 0–999 share a millisecond. */
const storedAt = (micros: number) => sql`${`2026-01-05 09:00:00.${String(123_000 + micros).padStart(6, '0')}`}::timestamp`;

/** Ids in an order unrelated to the times, so that ordering by id alone would not pass. */
const ROWS = [
  { name: 'd', micros: -40_000 },
  { name: 'z', micros: 0 },
  { name: 'b', micros: 100 },
  // Two of the very same microsecond: the id decides.
  { name: 'k1', micros: 456 },
  { name: 'k2', micros: 456 },
  { name: 'a', micros: 457 },
  { name: 'y', micros: 999 },
  { name: 'c', micros: 1000 },
  { name: 'e', micros: 50_000 },
];
const NAMES = ROWS.map((row) => row.name);

const storeChannelThread = async (prefix: string) => {
  await db.insert(channelMessages).values({ id: `${prefix}-root`, pageId: channelId, userId: viewerId, content: 'root' });
  await db.insert(channelMessages).values(ROWS.map(({ name, micros }) => ({
    id: `${prefix}-${name}`, pageId: channelId, userId: viewerId, content: name, createdAt: storedAt(micros), parentId: `${prefix}-root`,
  })));
};
const storeDmThread = async (prefix: string) => {
  await db.insert(directMessages).values({ id: `${prefix}-root`, conversationId, senderId: viewerId, content: 'root' });
  await db.insert(directMessages).values(ROWS.map(({ name, micros }) => ({
    id: `${prefix}-${name}`, conversationId, senderId: viewerId, content: name, createdAt: storedAt(micros), parentId: `${prefix}-root`,
  })));
};

const lists = {
  channel: {
    oldestFirst: false,
    store: (prefix: string) => db.insert(channelMessages).values(ROWS.map(({ name, micros }) => ({
      id: `${prefix}-${name}`, pageId: channelId, userId: viewerId, content: name, createdAt: storedAt(micros),
    }))),
  },
  'channel thread': { oldestFirst: true, store: storeChannelThread },
  'channel thread, newest first': { oldestFirst: false, store: storeChannelThread },
  DM: {
    oldestFirst: false,
    store: (prefix: string) => db.insert(directMessages).values(ROWS.map(({ name, micros }) => ({
      id: `${prefix}-${name}`, conversationId, senderId: viewerId, content: name, createdAt: storedAt(micros),
    }))),
  },
  'DM thread': { oldestFirst: true, store: storeDmThread },
  'DM thread, newest first': { oldestFirst: false, store: storeDmThread },
} as const;
type List = keyof typeof lists;

const read = async (list: List, prefix: string, limit: number, cursor: string | null, query = ''): Promise<Page> => {
  const inDm = list.startsWith('DM');
  const path = inDm ? `/api/messages/${conversationId}` : `/api/channels/${channelId}/messages`;
  const parent = list.includes('thread') ? `&parentId=${prefix}-root${lists[list].oldestFirst ? '' : '&order=newest'}` : '';
  const after = cursor === null ? '' : `&cursor=${encodeURIComponent(cursor)}`;
  const request = new Request(`http://localhost:3000${path}?limit=${limit}${parent}${after}${query}`, { headers: { cookie } });
  const response = inDm
    ? await getDm(request, { params: Promise.resolve({ conversationId }) })
    : await getChannel(request, { params: Promise.resolve({ pageId: channelId }) });
  expect(response.status).toBe(200);
  return response.json();
};

/** Every page in the order asked for, each as its messages' names. */
const readAll = async (list: List, prefix: string, limit: number, rewrite: (cursor: string) => string = (cursor) => cursor) => {
  const pages: string[][] = [];
  for (let cursor: string | null = null; ;) {
    const page: Page = await read(list, prefix, limit, cursor);
    pages.push(page.messages.map((message) => message.id.slice(prefix.length + 1)));
    expect(page.hasMore).toBe(page.nextCursor !== null);
    if (page.nextCursor === null || pages.length > ROWS.length) return pages;
    cursor = rewrite(page.nextCursor);
  }
};
const inOrder = (list: List, pages: string[][]) => (lists[list].oldestFirst ? pages : [...pages].reverse()).flat();

/** The cursor as the build before this one writes it: cut to milliseconds. */
const oldFormat = (cursor: string) => {
  const [at, id] = cursor.split('|');
  return `${new Date(at).toISOString()}|${id}`;
};

beforeAll(ensureTestDb);

let count = 0;
let prefix = '';
beforeEach(async () => {
  const viewer = await factories.createUser();
  const other = await factories.createUser();
  seeded.push(viewer.id, other.id);
  viewerId = viewer.id;
  const token = await sessionService.createSession({ userId: viewer.id, type: 'user', scopes: ['*'], expiresInMs: 3_600_000, authentication: null });
  cookie = `${COOKIE_CONFIG.session.name}=${token}`;
  const drive = await factories.createDrive(viewer.id);
  channelId = (await factories.createPage(drive.id, { type: 'CHANNEL', title: 'launch' })).id;
  const [conversation] = await db.insert(dmConversations).values({ participant1Id: viewer.id, participant2Id: other.id }).returning();
  conversationId = conversation.id;
  prefix = `${viewer.id}-${count += 1}`;
});

afterAll(async () => {
  if (seeded.length > 0) await db.delete(users).where(inArray(users.id, seeded));
});

describe.each(Object.keys(lists) as List[])('paging through a %s', (list) => {
  // Every boundary there is: with one message a page, each falls between two neighbours.
  it.each([1, 2, 3, 4])('given pages of %i, should show each message once and in order', async (limit) => {
    await lists[list].store(prefix);
    expect(inOrder(list, await readAll(list, prefix, limit))).toEqual(NAMES);
  });

  it('given cursors in the old format, should still show each message once and in order', async () => {
    await lists[list].store(prefix);
    expect(inOrder(list, await readAll(list, prefix, 1, oldFormat))).toEqual(NAMES);
  });

  it('given an old cursor whose message is gone, should page from its time', async () => {
    await lists[list].store(prefix);
    const page = await read(list, prefix, 20, `2026-01-05T09:00:00.124Z|${prefix}-gone`);
    expect(page.messages.map((message) => message.id.slice(prefix.length + 1)))
      .toEqual(lists[list].oldestFirst ? ['e'] : NAMES.slice(0, 8));
  });

  it('should answer with a cursor an older server can read, and nothing else new in a message', async () => {
    await lists[list].store(prefix);
    const { nextCursor, messages } = await read(list, prefix, 5, null);
    const [at, id] = (nextCursor ?? '').split('|');
    const boundary = lists[list].oldestFirst ? messages[messages.length - 1] : messages[0];
    expect(new Date(at).toISOString()).toBe(boundary.createdAt);
    expect(id).toBe(boundary.id);
    expect(messages[0]).not.toHaveProperty('cursor');
  });
});

it('given the DM route’s `before`, should still page by time', async () => {
  await lists.DM.store(prefix);
  const page = await read('DM', prefix, 20, null, '&before=2026-01-05T09:00:00.123Z');
  expect(page.messages.map((message) => message.id.slice(prefix.length + 1))).toEqual(['d']);
});

it('given a channel message as it is broadcast, should name its channel, which clients check', async () => {
  await lists.channel.store(prefix);
  expect(await channelMessageRepository.loadChannelMessageWithRelations(`${prefix}-a`)).toMatchObject({ pageId: channelId });
});
