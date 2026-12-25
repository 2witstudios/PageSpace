/**
 * A search pattern runs on the pages it is given and their sheet rows only, whatever plan Postgres picks, and for a
 * bounded time. REAL Postgres: a long text makes one pattern slow, so running it where it must not run hits a low
 * statement_timeout.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { factories } from '@pagespace/db/test/factories';
import { db } from '@pagespace/db/db';
import { eq, inArray, sql } from '@pagespace/db/operators';
import { users } from '@pagespace/db/schema/auth';
import { pages } from '@pagespace/db/schema/core';
import { sheetRows, sheetTabs } from '@pagespace/db/schema/sheets';
import { credentialActor } from '../../permissions/access-actor';
import { sheetMatchingRowsByPage } from '../../sheets/store';
import { regexSearchPages } from '../drive-search-service';
import { pageLinesMatchingPattern, pagesMatchPattern, PatternTimeoutError, withPatternTimeout } from '../page-pattern-search';

/** Seconds of work on the long text below, which starts with "zebra"; none at all without that word. */
const SLOW = 'zebra .*(a.{100}b.{100}|b.{90}a.{120})cc|walrus';
const LONG_AB = sql<string>`(SELECT 'zebra ' || translate(string_agg(md5(i::text), ''), '0123456789cdef', 'abababababbaab') || 'c' FROM generate_series(1, 200000) i)`;

let owner = '';
let member = '';
let drive = '';
/** The pages that match, and the open pages with nothing in them. */
const open: string[] = [];
const blank: string[] = [];

async function sheet(id: string, cells: unknown) {
  const [tab] = await db.insert(sheetTabs).values({ pageId: id, name: 'Sheet1', tabIndex: 0, rowCount: 1, columnCount: 1 }).returning();
  await db.insert(sheetRows).values({ tabId: tab.id, pageId: id, rowIndex: 0, cells: cells as typeof sheetRows.$inferInsert.cells });
}

beforeAll(async () => {
  owner = (await factories.createUser()).id;
  member = (await factories.createUser()).id;
  drive = (await factories.createDrive(owner)).id;
  await factories.createDriveMember(drive, member);
  await factories.createPage(drive, { isPrivate: true, content: LONG_AB as unknown as string });
  await factories.createPage(drive, { isPrivate: true, title: LONG_AB as unknown as string, content: '' });
  const closedSheet = await factories.createPage(drive, { isPrivate: true, type: 'SHEET', content: '' });
  await sheet(closedSheet.id, sql`jsonb_build_object('A', jsonb_build_object('raw', ${LONG_AB}))`);
  const document = await factories.createPage(drive, { content: 'the walrus plan' });
  const openSheet = await factories.createPage(drive, { type: 'SHEET', content: '' });
  await sheet(openSheet.id, { A: { raw: 'walrus' } });
  open.push(document.id, openSheet.id);
  const rest = await db.insert(pages).values(Array.from({ length: 300 }, (_, position) => (
    { title: 'Blank', type: 'DOCUMENT' as const, driveId: drive, position, content: '', updatedAt: new Date() }
  ))).returning({ id: pages.id });
  blank.push(...rest.map(({ id }) => id));
  // Postgres chooses its plan from these numbers.
  await db.execute(sql`ANALYZE ${pages}, ${sheetRows}`);
}, 30_000);

afterAll(async () => {
  await db.delete(users).where(inArray(users.id, [owner, member]));
});

type Plan = 'index' | 'table';

/** Runs a query under a low limit; `plan` steers how Postgres reads the sheets. */
const underLimit = <T>(plan: Plan, run: (tx: typeof db) => Promise<T>) => db.transaction(async (tx) => {
  await tx.execute(sql`SELECT set_config('statement_timeout', '1500', true)`);
  if (plan === 'table') {
    for (const setting of ['enable_indexscan', 'enable_bitmapscan', 'enable_indexonlyscan']) {
      await tx.execute(sql`SELECT set_config(${setting}, 'off', true)`);
    }
  }
  return run(tx as unknown as typeof db);
});

/** The drive's matches. */
const read = (condition: ReturnType<typeof pagesMatchPattern>, plan: Plan) => underLimit(plan, async (tx) => {
  const rows = await tx.select({ id: pages.id }).from(pages).where(sql`${pages.driveId} = ${drive} AND ${condition}`);
  return rows.map(({ id }) => id).sort();
});

describe('pagesMatchPattern', { timeout: 30_000 }, () => {
  // The length of the list and the way sheets are read each give Postgres a different plan.
  it.each([
    ['a few pages', 6, 'index'], ['a few pages', 6, 'table'], ['many pages', 300, 'index'], ['many pages', 300, 'table'],
  ] as const)('runs the pattern on the named pages and their rows only: %s (%i more, %s reads)', async (_, more, plan) => {
    const named = [...open, ...blank.slice(0, more)];

    expect(await read(pagesMatchPattern(named, SLOW, 'both'), plan)).toEqual([...open].sort());
    expect(await read(pagesMatchPattern(named, SLOW, 'content'), plan)).toEqual([...open].sort());
    expect(await read(pagesMatchPattern(named, SLOW, 'title'), plan)).toEqual([]);
  });

  it.each(['index', 'table'] as const)('quotes the matching rows of the named sheets only (%s reads)', async (plan) => {
    const rows = await underLimit(plan, (tx) => sheetMatchingRowsByPage([...open, ...blank], { regex: SLOW }, {}, tx));

    expect([...rows]).toEqual([[open[1], [{ rowIndex: 0, text: 'walrus' }]]]);
  });

  it('matches nothing when no page is named', async () => {
    expect(await read(pagesMatchPattern([], SLOW, 'both'), 'index')).toEqual([]);
  });

  it('is slow on each of the other pages, so the limit above would show it', async () => {
    const all = await db.select({ id: pages.id }).from(pages).where(eq(pages.driveId, drive));
    const others = all.map(({ id }) => id).filter((id) => !open.includes(id) && !blank.includes(id));

    expect(others).toHaveLength(3);
    for (const id of others) {
      await expect(read(pagesMatchPattern([id], SLOW, 'both'), 'index')).rejects.toThrow();
    }
  });
});

describe('pageLinesMatchingPattern', () => {
  const LINES = ['TODO: call Ann (urgent)', '', 'budget 2026-03-14, $1,200.50', '  indented todo', 'naïve café 🦊 TODO', 'a\tb\\c', 'TODO again', 'last TODO', 'TODO 5', 'TODO 6', `${'x'.repeat(300)} TODO`, ''];

  it.each(['TODO', '^TODO', 'TODO$', '^$', 'TODO.*urgent', String.raw`\d{4}-\d{2}-\d{2}`, '[Tt][Oo][Dd][Oo]', 'caf(é|e)', String.raw`\$\d+`, 'Ann|2026', 'x{200}', 'a\\tb'])(
    'finds the lines a line-by-line match finds: %s', async (pattern) => {
      const page = await factories.createPage(drive, { content: LINES.join('\n') });
      const expected = LINES.flatMap((line, index) => (new RegExp(pattern).test(line) ? [{ lineNumber: index + 1, content: line.substring(0, 200) }] : []));
      expect(expected.length).toBeGreaterThan(0);

      const found = await pageLinesMatchingPattern([page.id], pattern, { limit: 5, maxChars: 200 }, db);

      expect(found.get(page.id)).toEqual({ lines: expected.slice(0, 5), total: expected.length });
    });

  it('keeps the pages apart and leaves out a page with no matching line', async () => {
    const [one, two, none] = [
      await factories.createPage(drive, { content: 'plum\nplum' }), await factories.createPage(drive, { content: 'pear\nplum' }), await factories.createPage(drive, { content: 'pear' }),
    ];

    const found = await pageLinesMatchingPattern([one.id, two.id, none.id], 'plum', { limit: 1, maxChars: 200 }, db);

    expect(Object.fromEntries(found)).toEqual({
      [one.id]: { lines: [{ lineNumber: 1, content: 'plum' }], total: 2 },
      [two.id]: { lines: [{ lineNumber: 2, content: 'plum' }], total: 1 },
    });
  });
});

describe('the time limit', () => {
  it('ends a slow query with an answer that says so', async () => {
    await expect(withPatternTimeout((tx) => tx.execute(sql`SELECT pg_sleep(10)`))).rejects.toBeInstanceOf(PatternTimeoutError);
  }, 10_000);

  it("leaves a member's search of the drive alone", async () => {
    const found = await regexSearchPages(drive, credentialActor(member, null), SLOW, null);

    expect(found.results.map((result) => result.pageId).sort()).toEqual([...open].sort());
  });
});
