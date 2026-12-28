/**
 * Paging through one's DM conversations (#3555), over a real Postgres and the real route: for the reader on either side
 * of a conversation, for conversations last written in within one millisecond, and for those nobody has written in.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { db } from '@pagespace/db/db';
import { inArray, sql } from '@pagespace/db/operators';
import { users } from '@pagespace/db/schema/auth';
import { dmConversations } from '@pagespace/db/schema/social';
import { factories } from '@pagespace/db/test/factories';
import { sessionService } from '@pagespace/lib/auth/session-service';
import { COOKIE_CONFIG } from '@/lib/auth/cookie-config';
import { ensureTestDb } from '@/test/ensure-test-db';
import { GET } from '../route';

/** `micros` past 09:00:00.123, so 0–999 share a millisecond; null for a conversation without messages. Newest first. */
const ROWS: readonly { name: string; micros: number | null }[] = [
  { name: 'e', micros: 50_000 },
  { name: 'c', micros: 1000 },
  { name: 'y', micros: 999 },
  // Two of the very same microsecond: the id decides.
  { name: 'k2', micros: 456 },
  { name: 'k1', micros: 456 },
  { name: 'z', micros: 0 },
  { name: 'd', micros: -40_000 },
  { name: 'none2', micros: null },
  { name: 'none1', micros: null },
];
const NAMES = ROWS.map((row) => row.name);

const seeded: string[] = [];
let cookie: string;
let prefix: string;

type Page = { conversations: { id: string; lastMessageAt: string | null }[]; pagination: { hasMore: boolean; nextCursor: string | null } };
const get = (query: string) => GET(new Request(`http://localhost:3000/api/messages/conversations?${query}`, { headers: { cookie } }));
const read = async (query: string): Promise<Page> => {
  const response = await get(query);
  expect(response.status).toBe(200);
  return response.json();
};
const namesOf = (page: Page) => page.conversations.map(({ id }) => id.slice(prefix.length + 1));
const readAll = async (limit: number) => {
  const pages: string[][] = [];
  for (let cursor: string | null = null; ;) {
    const page: Page = await read(`limit=${limit}${cursor === null ? '' : `&cursor=${encodeURIComponent(cursor)}`}`);
    pages.push(namesOf(page));
    expect(page.pagination.hasMore).toBe(page.pagination.nextCursor !== null);
    cursor = page.pagination.nextCursor;
    if (cursor === null || pages.length > ROWS.length) return pages;
  }
};

beforeAll(ensureTestDb);
afterAll(async () => {
  if (seeded.length > 0) await db.delete(users).where(inArray(users.id, seeded));
});

const seed = async (sideOf: (index: number) => 1 | 2) => {
  const reader = await factories.createUser();
  prefix = reader.id;
  const others = await Promise.all(ROWS.map(() => factories.createUser()));
  const [stranger, friend] = await Promise.all([factories.createUser(), factories.createUser()]);
  seeded.push(reader.id, stranger.id, friend.id, ...others.map(({ id }) => id));
  await db.insert(dmConversations).values(ROWS.map(({ name, micros }, index) => ({
    id: `${prefix}-${name}`,
    participant1Id: sideOf(index) === 1 ? reader.id : others[index].id,
    participant2Id: sideOf(index) === 1 ? others[index].id : reader.id,
    lastMessageAt: micros === null ? null : sql`${`2026-01-05 09:00:00.${String(123_000 + micros).padStart(6, '0')}`}::timestamp`,
  })));
  // Somebody else's conversation, in the middle of the reader's.
  await db.insert(dmConversations).values({ participant1Id: stranger.id, participant2Id: friend.id, lastMessageAt: new Date('2026-01-05T09:00:00.123Z') });
  const token = await sessionService.createSession({ userId: reader.id, type: 'user', scopes: ['*'], expiresInMs: 3_600_000, authentication: null });
  cookie = `${COOKIE_CONFIG.session.name}=${token}`;
};

describe.each([
  ['participant 1', () => 1],
  ['participant 2', () => 2],
  ['either, by turns', (index) => (index % 2 === 0 ? 1 : 2)],
] as [string, (index: number) => 1 | 2][])('given a reader who is %s', (_side, sideOf) => {
  beforeEach(() => seed(sideOf));

  it.each([1, 2, 4, 9, 20])('given pages of %i, should show each conversation once and in order', async (limit) => {
    expect((await readAll(limit)).flat()).toEqual(NAMES);
  });

  it('given a cursor of the old format, a time only, should go on from that time', async () => {
    expect(namesOf(await read('limit=20&cursor=2026-01-05T09:00:00.123Z'))).toEqual(['d', 'none2', 'none1']);
    expect(namesOf(await read('limit=20&direction=before&cursor=2026-01-05T09:00:00.124Z'))).toEqual(['e']);
  });

  it('given direction=before, should answer with the newer ones only', async () => {
    const { pagination } = await read('limit=4');
    expect(namesOf(await read(`limit=20&direction=before&cursor=${encodeURIComponent(pagination.nextCursor ?? '')}`))).toEqual(['e', 'c', 'y']);
  });
});

it('given a cursor that is none, should refuse it', async () => {
  await seed(() => 1);
  expect((await get('cursor=yesterday')).status).toBe(400);
});
