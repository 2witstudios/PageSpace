/**
 * Paging through the inbox (#3568), over a real Postgres and the real route: DMs and channels in one list and each on
 * their own, with rows of the same microsecond, of the same millisecond, and without any message.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { db } from '@pagespace/db/db';
import { inArray, sql } from '@pagespace/db/operators';
import { users } from '@pagespace/db/schema/auth';
import { channelMessages } from '@pagespace/db/schema/chat';
import { drives } from '@pagespace/db/schema/core';
import { dmConversations } from '@pagespace/db/schema/social';
import { deleteDrives } from '@pagespace/db/test/cleanup';
import { factories } from '@pagespace/db/test/factories';
import { sessionService } from '@pagespace/lib/auth/session-service';
import type { InboxResponse } from '@pagespace/lib/types';
import { COOKIE_CONFIG } from '@/lib/auth/cookie-config';
import { ensureTestDb } from '@/test/ensure-test-db';
import { GET } from '../route';

/** `micros` past 09:00:00.123, so 0–999 share a millisecond; null without messages. In the order of the list. */
const ROWS: readonly { name: string; type: 'dm' | 'channel'; micros: number | null }[] = [
  { name: 'e', type: 'dm', micros: 50_000 },
  { name: 'c', type: 'channel', micros: 1000 },
  { name: 'y', type: 'dm', micros: 999 },
  { name: 'b', type: 'channel', micros: 998 },
  // The very same microsecond, on both sides: the id decides, by its bytes and not by the database's language.
  { name: 'k4', type: 'channel', micros: 456 },
  { name: 'k3', type: 'dm', micros: 456 },
  { name: 'k2', type: 'channel', micros: 456 },
  { name: 'k1', type: 'dm', micros: 456 },
  { name: 'K6', type: 'channel', micros: 456 },
  { name: 'K5', type: 'dm', micros: 456 },
  { name: 'z', type: 'channel', micros: 0 },
  { name: 'x', type: 'dm', micros: 0 },
  { name: 'd2', type: 'channel', micros: -40_000 },
  { name: 'd1', type: 'dm', micros: -40_000 },
  { name: 'none4', type: 'channel', micros: null },
  { name: 'none3', type: 'dm', micros: null },
  { name: 'none2', type: 'channel', micros: null },
  { name: 'none1', type: 'dm', micros: null },
];

const seeded: string[] = [];
let cookie: string;
let prefix: string;
let driveId: string;

const get = (query: string) => GET(new Request(`http://localhost:3000/api/inbox?${query}`, { headers: { cookie } }));
const read = async (query: string): Promise<InboxResponse> => {
  const response = await get(query);
  expect(response.status).toBe(200);
  return response.json();
};
const namesOf = ({ items }: InboxResponse) => items.map(({ id }) => id.slice(prefix.length + 1));
const readAll = async (query: string) => {
  const names: string[] = [];
  for (let cursor: string | null = null, pages = 0; pages <= ROWS.length; pages += 1) {
    const page: InboxResponse = await read(`${query}${cursor === null ? '' : `&cursor=${encodeURIComponent(cursor)}`}`);
    names.push(...namesOf(page));
    if (!page.pagination.hasMore) break;
    cursor = page.pagination.nextCursor;
  }
  return names;
};

beforeAll(async () => {
  await ensureTestDb();
  const reader = await factories.createUser();
  seeded.push(reader.id);
  prefix = reader.id;
  driveId = (await factories.createDrive(reader.id)).id;
  const at = (micros: number) => sql`${`2026-01-05 09:00:00.${String(123_000 + micros).padStart(6, '0')}`}::timestamp`;
  for (const { name, type, micros } of ROWS) {
    const id = `${prefix}-${name}`;
    if (type === 'dm') {
      const other = await factories.createUser();
      seeded.push(other.id);
      await db.insert(dmConversations).values({ id, participant1Id: reader.id, participant2Id: other.id, lastMessageAt: micros === null ? null : at(micros) });
    } else {
      await factories.createPage(driveId, { id, type: 'CHANNEL', title: name });
      if (micros !== null) await db.insert(channelMessages).values({ pageId: id, userId: reader.id, content: name, createdAt: at(micros) });
    }
  }
  const token = await sessionService.createSession({ userId: reader.id, type: 'user', scopes: ['*'], expiresInMs: 3_600_000, authentication: null });
  cookie = `${COOKIE_CONFIG.session.name}=${token}`;
});
afterAll(async () => {
  if (seeded.length === 0) return;
  await deleteDrives(inArray(drives.ownerId, seeded));
  await db.delete(users).where(inArray(users.id, seeded));
});

const lists: [string, () => string, readonly ('dm' | 'channel')[]][] = [
  ['the whole inbox', () => 'type=all', ['dm', 'channel']],
  ['the DMs', () => 'type=dm', ['dm']],
  ['the channels', () => 'type=channel', ['channel']],
  ['the channels of one drive', () => `driveId=${driveId}`, ['channel']],
];

describe.each(lists)('%s', (_name, query, types) => {
  const names = ROWS.filter(({ type }) => types.includes(type)).map(({ name }) => name);
  const after = (name: string) => names.slice(names.indexOf(name) + 1);

  it.each([1, 2, 3, 5, 100])('in pages of %i, should show each row once and in order', async (limit) => {
    expect(await readAll(`${query()}&limit=${limit}`)).toEqual(names);
  });

  it('given a time as handed out before, should go on from that time', async () => {
    const last = types.includes('channel') ? 'z' : 'x';
    const expected = after(types.length === 2 ? 'x' : last);
    expect(namesOf(await read(`${query()}&limit=100&cursor=2026-01-05T09:00:00.123Z`))).toEqual(expected);
  });

  it('given a row without messages as handed out before, should go on from that row', async () => {
    const from = names.find((name) => name.startsWith('none'))!;
    expect(namesOf(await read(`${query()}&limit=100&cursor=${encodeURIComponent(`id:${prefix}-${from}`)}`))).toEqual(after(from));
  });

  it('given a cursor that is none, should refuse it', async () => {
    expect((await get(`${query()}&cursor=yesterday`)).status).toBe(400);
    expect((await get(`${query()}&cursor=id:`)).status).toBe(400);
  });
});
