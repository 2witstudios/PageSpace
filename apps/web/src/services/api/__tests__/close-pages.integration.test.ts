/** How many database queries closing pages runs at once. Real Postgres and permission checks; only realtime is caught. */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { db, pool } from '@pagespace/db/db';
import { inArray } from '@pagespace/db/operators';
import { users } from '@pagespace/db/schema/auth';
import { drives } from '@pagespace/db/schema/core';
import { factories } from '@pagespace/db/test/factories';
import { ensureTestDb } from '@/test/ensure-test-db';
import { closePages, PAGES_AT_ONCE } from '../rollback/close-pages';

const REALTIME = 'http://realtime.test';
const seeded: string[] = [];
let kicked: Set<string>;

async function user() {
  const { id } = await factories.createUser();
  seeded.push(id);
  return id;
}
/** A drive with private pages, and people who cannot view them. */
async function closing(pageCount: number, peopleCount: number) {
  const driveId = (await factories.createDrive(await user())).id;
  const pageIds: string[] = [];
  for (let i = 0; i < pageCount; i += 1) pageIds.push((await factories.createPage(driveId, { isPrivate: true })).id);
  const people: string[] = [];
  for (let i = 0; i < peopleCount; i += 1) people.push(await user());
  return { pageIds, people, run: () => closePages(pageIds, driveId, people, 'permission_revoked') };
}

/**
 * Count the queries that wait for a pool or run on it. The packages may have a pool of their own beside the one imported
 * here, so what the pools share is watched.
 */
function countQueries() {
  const count = { now: 0, most: 0, total: 0 };
  const shared = Object.getPrototypeOf(Object.getPrototypeOf(pool)) as { query: (...args: unknown[]) => Promise<unknown> };
  const query = shared.query;
  vi.spyOn(shared, 'query').mockImplementation(async function (this: unknown, ...args: unknown[]) {
    count.total += 1;
    count.most = Math.max(count.most, ++count.now);
    try {
      return await query.apply(this, args);
    } finally {
      count.now -= 1;
    }
  });
  return count;
}

beforeAll(ensureTestDb);
beforeEach(() => {
  kicked = new Set();
  vi.stubEnv('INTERNAL_REALTIME_URL', REALTIME);
  vi.stubGlobal('fetch', vi.fn(async (input: string | URL, init?: RequestInit) => {
    if (String(input) === `${REALTIME}/api/kick`) {
      const { userId, roomPattern } = JSON.parse(String(init?.body)) as { userId: string; roomPattern: string };
      kicked.add(`${userId} ${roomPattern}`);
    }
    return Response.json({ success: true, kickedCount: 0, rooms: [] });
  }));
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});
afterAll(async () => {
  await db.delete(drives).where(inArray(drives.ownerId, seeded));
  await db.delete(users).where(inArray(users.id, seeded));
});

describe('closePages', () => {
  it('given two calls at once, should close everything and share one limit of queries', async () => {
    const both = [await closing(12, 25), await closing(12, 25)];
    const queries = countQueries();
    await Promise.all(both.map(({ run }) => run()));
    expect(queries.most).toBe(PAGES_AT_ONCE);
    for (const { pageIds, people } of both) for (const pageId of pageIds) for (const person of people) expect(kicked).toContain(`${person} ${pageId}`);
  });

  it('should not run more queries for more people', async () => {
    const [few, many] = [await closing(1, 2), await closing(1, 45)];
    const queries = countQueries();
    await few.run();
    const forFew = queries.total;
    expect(forFew).toBeGreaterThan(0);
    await many.run();
    expect(queries.total - forFew).toBe(forFew);
  });
});
