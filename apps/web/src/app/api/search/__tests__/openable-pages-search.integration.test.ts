// @vitest-environment node
/**
 * A page search answers from the pages the caller can open: its limit and its counts see no other page. Each search
 * that has a limit is asked the same two questions against REAL Postgres and the real permission code: the caller's own
 * match is found, and the answer does not depend on what the other pages say.
 *
 * Requires DATABASE_URL → a running Postgres with migrations applied. FAILS LOUDLY when no DB is reachable.
 */
import { describe, it, expect, beforeAll, beforeEach, afterEach, afterAll, vi } from 'vitest';
import { createId } from '@paralleldrive/cuid2';
import { db } from '@pagespace/db/db';
import { eq, inArray, sql } from '@pagespace/db/operators';
import { factories } from '@pagespace/db/test/factories';
import { requireDb } from '@pagespace/db/test/require-db';
import { deleteDrives } from '@pagespace/db/test/cleanup';
import { mcpTokens, users } from '@pagespace/db/schema/auth';
import { drives, pages } from '@pagespace/db/schema/core';
import { agentDreams } from '@pagespace/db/schema/agent-dreams';
import { messages } from '@pagespace/db/schema/conversations';
import { driveAgentMembers, mcpTokenDrives } from '@pagespace/db/schema/members';
import { organizations, orgMembers } from '@pagespace/db/schema/organizations';
import { credentialActor } from '@pagespace/lib/permissions/access-actor';
import type { AuthResult } from '@/lib/auth';
import type { ToolExecutionContext } from '@/lib/ai/core/types';

const caller = vi.hoisted(() => ({ auth: null as unknown }));
vi.mock('@/lib/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/auth')>()),
  authenticateRequestWithOptions: vi.fn(async () => caller.auth),
  verifyAuth: vi.fn(async () => ({ id: (caller.auth as { userId: string }).userId, authentication: null })),
}));
vi.mock('@pagespace/lib/audit/audit-log', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@pagespace/lib/audit/audit-log')>()),
  auditRequest: vi.fn(),
}));

// First: loading a route that enters the auth modules elsewhere would mock this one half-loaded.
import '@/lib/auth';
import { GET as search } from '../route';
import { GET as multiDriveSearch } from '../multi-drive/route';
import { GET as mentionSearch } from '../../mentions/search/route';
import { GET as globSearch } from '../../drives/[driveId]/search/glob/route';
import { GET as regexSearch } from '../../drives/[driveId]/search/regex/route';
import { searchTools } from '@/lib/ai/tools/search-tools';

const session = (userId: string): AuthResult =>
  ({ tokenType: 'session', userId, sessionId: createId(), role: 'user', tokenVersion: 0, adminRoleVersion: 0 });

const created = { userIds: [] as string[], orgIds: [] as string[], driveIds: [] as string[] };
let dbAvailable = false;

/** More than any search's own limit, and more than a picker's recent list. */
const CLOSED_PAGES = 210;
const MATCHING = { title: 'zebra plan', content: 'the zebra plan' };
const NOT_MATCHING = { title: 'other notes', content: 'nothing here' };

interface World { owner: string; member: string; drive: string; closed: string[]; mine: string }
let w: World;

const inDrive = () => ({ params: Promise.resolve({ driveId: w.drive }) });
const json = async (response: Response) => {
  expect(response.status).toBe(200);
  return response.json();
};
const url = (path: string, query: Record<string, string>) => new Request(`http://localhost${path}?${new URLSearchParams(query)}`);
const toolCall = (context: Partial<ToolExecutionContext> = {}) => ({
  toolCallId: 'call', messages: [], experimental_context: { userId: w.member, accessActor: credentialActor(w.member, null), ...context } as ToolExecutionContext,
});

const regexTool = async (context?: Partial<ToolExecutionContext>) => searchTools.regex_search.execute!(
  { driveId: w.drive, pattern: 'zebra|walrus', searchIn: 'both', maxResults: 1, contentTypes: ['documents'] }, toolCall(context));

/** Each search, with a limit of one where it takes one: "zebra" is on the closed pages, "walrus" on the caller's. */
const SEARCHES: Record<string, () => Promise<unknown>> = {
  'text search in a drive': async () => json(await regexSearch(url('/r', { pattern: 'zebra|walrus', searchIn: 'both', maxResults: '1' }), inDrive())),
  'path search in a drive': async () => json(await globSearch(url('/g', { pattern: '*a*', maxResults: '1' }), inDrive())),
  'search across drives': async () => json(await multiDriveSearch(url('/m', { searchQuery: 'zebra|walrus', searchType: 'regex', maxResultsPerDrive: '1' }))),
  'text search across drives': async () => json(await multiDriveSearch(url('/m', { searchQuery: 'plan', maxResultsPerDrive: '1' }))),
  'page picker, by title': async () => json(await mentionSearch(url('/p', { q: 'plan', driveId: w.drive, types: 'page' }))),
  'page picker, recent pages': async () => json(await mentionSearch(url('/p', { driveId: w.drive, types: 'page' }))),
  'quick switcher, by title': async () => json(await mentionSearch(url('/p', { q: 'plan', crossDrive: 'true', types: 'page' }))),
  'quick switcher, recent pages': async () => json(await mentionSearch(url('/p', { crossDrive: 'true', types: 'page' }))),
  "the AI's text search": () => regexTool(),
  "the AI's path search": async () => searchTools.glob_search.execute!({ driveId: w.drive, pattern: '*plan*', maxResults: 1 }, toolCall()),
  "the AI's search across drives": async () => searchTools.multi_drive_search.execute!({ searchQuery: 'zebra|walrus', searchType: 'regex', maxResultsPerDrive: 1 }, toolCall()),
  "the AI's text search across drives": async () => searchTools.multi_drive_search.execute!({ searchQuery: 'plan', searchType: 'text', maxResultsPerDrive: 1 }, toolCall()),
};

async function insertPages(driveId: string, count: number, values: Partial<typeof pages.$inferInsert>): Promise<string[]> {
  const rows = Array.from({ length: count }, (_, position) => ({ id: createId(), driveId, type: 'DOCUMENT' as const, position, updatedAt: new Date(), title: 'Page', ...values }));
  await db.insert(pages).values(rows);
  return rows.map(({ id }) => id);
}

/** The caller's page is written last each time: a query with no order still reads the closed pages first. */
async function setClosed(text: typeof MATCHING) {
  await db.update(pages).set({ ...text, updatedAt: new Date() }).where(inArray(pages.id, w.closed));
  const [mine] = await db.delete(pages).where(eq(pages.id, w.mine)).returning();
  await db.insert(pages).values(mine);
}

/** The search finds the caller's page and names no other, and says the same whether or not the closed pages match. */
async function expectOwnAnswer(run: () => Promise<unknown>) {
  await setClosed(MATCHING);
  const whileMatching = await run();
  await setClosed(NOT_MATCHING);
  const whileNotMatching = await run();

  const text = JSON.stringify(whileMatching);
  expect(text).toContain(w.mine);
  for (const id of w.closed) expect(text).not.toContain(id);
  expect(whileMatching).toEqual(whileNotMatching);
}

beforeAll(async () => {
  try {
    await db.select({ id: pages.id }).from(pages).limit(1);
    dbAvailable = true;
  } catch (error) {
    requireDb('openable-pages-search.integration.test.ts', error);
  }
});

beforeEach(async () => {
  if (!dbAvailable) return;
  const owner = (await factories.createUser()).id;
  const member = (await factories.createUser()).id;
  created.userIds.push(owner, member);
  const drive = (await factories.createDrive(owner)).id;
  created.driveIds.push(drive);
  await factories.createDriveMember(drive, member, { role: 'MEMBER', acceptedAt: new Date() });
  // First in the table and newest: whatever order a query reads in, these come before the caller's page.
  const closed = await insertPages(drive, CLOSED_PAGES, { ...MATCHING, isPrivate: true });
  const [mine] = await insertPages(drive, 1, { title: 'walrus plan', content: 'the walrus plan', position: 999, updatedAt: new Date('2026-01-01') });
  w = { owner, member, drive, closed, mine };
  caller.auth = session(member);
});

afterEach(async () => {
  if (created.driveIds.length) await deleteDrives(inArray(drives.id, created.driveIds.splice(0)));
  if (created.orgIds.length) await db.delete(organizations).where(inArray(organizations.id, created.orgIds.splice(0)));
  if (created.userIds.length) await db.delete(users).where(inArray(users.id, created.userIds.splice(0)));
});
afterAll(async () => {
  if (!dbAvailable) return;
  const { pool } = await import('@pagespace/db/db');
  await pool.end();
});

// The AI's searches across drives look at every drive in the database, so they get longer than the default 5 seconds.
describe('a member who can open one page of a drive', { timeout: 20_000 }, () => {
  it.each(Object.keys(SEARCHES))('%s finds it, whatever the other pages say', async (name) => {
    if (!dbAvailable) return;
    await expectOwnAnswer(SEARCHES[name]);
  });

  it("the AI's text search finds the caller's conversation in a page they can open", async () => {
    if (!dbAvailable) return;
    const [open] = await insertPages(w.drive, 1, { title: 'Chat', type: 'AI_CHAT' });
    const [closed] = await insertPages(w.drive, 1, { title: 'Chat', type: 'AI_CHAT', isPrivate: true });
    await factories.createChatMessage(closed, { userId: w.owner, content: 'a zebra' });
    await factories.createChatMessage(open, { userId: w.member, content: 'a zebra' });

    const { results } = await searchTools.regex_search.execute!(
      { driveId: w.drive, pattern: 'z.bra', searchIn: 'content', maxResults: 1, contentTypes: ['conversations'] }, toolCall()) as { results: unknown[] };

    expect(results).toEqual([expect.objectContaining({ pageId: open, totalMatches: 1 })]);
  });

  it("the AI's text search runs a slow pattern on the conversations the caller can open only", async () => {
    if (!dbAvailable) return;
    const [chat] = await insertPages(w.drive, 1, { title: 'Chat', type: 'AI_CHAT' });
    // Many seconds of work for the pattern below, in the owner's own conversation on a page both can open.
    const longText = sql<string>`(SELECT 'zebra ' || translate(string_agg(md5(i::text), ''), '0123456789cdef', 'abababababbaab') || 'c' FROM generate_series(1, 400000) i)`;
    const others = await factories.createChatMessage(chat, { userId: w.owner, content: 'a walrus' });
    await db.update(messages).set({ content: longText }).where(eq(messages.id, others.id));
    const mine = await factories.createChatMessage(chat, { userId: w.member, content: 'a walrus' });

    const answer = await searchTools.regex_search.execute!(
      { driveId: w.drive, pattern: 'zebra .*(a.{100}b.{100}|b.{90}a.{120})cc|walrus', searchIn: 'content', maxResults: 10, contentTypes: ['conversations'] }, toolCall());

    expect(answer).toMatchObject({ results: [{ pageId: chat, conversationId: mine.conversationId, totalMatches: 1 }] });
  }, 30_000);

  it("the AI's text search gives a page's matching lines, for a repeating pattern on a long line too", async () => {
    if (!dbAvailable) return;
    await db.update(pages).set({ content: `first\n${'a'.repeat(5_000)}b\n  aaa` }).where(eq(pages.id, w.mine));

    const { results } = await searchTools.regex_search.execute!(
      { driveId: w.drive, pattern: '(a+)+$', searchIn: 'content', maxResults: 10, contentTypes: ['documents'] }, toolCall()) as { results: unknown[] };

    expect(results).toEqual([expect.objectContaining({ pageId: w.mine, matchingLines: [{ lineNumber: 3, content: '  aaa' }], totalMatches: 1 })]);
  });

  it('the owner still finds every page, up to the limit', async () => {
    if (!dbAvailable) return;
    caller.auth = session(w.owner);

    expect((await json(await regexSearch(url('/r', { pattern: 'zebra' }), inDrive()))).results).toHaveLength(50);
    expect((await json(await multiDriveSearch(url('/m', { searchQuery: 'zebra' })))).totalMatches).toBe(20);
  });
});

/** Each place a pattern can be typed, with everything it answers as one text. */
const PATTERN_SEARCHES: Record<string, (pattern: string) => Promise<unknown>> = {
  "the drive's text search": async (pattern) => json(await regexSearch(url('/r', { pattern, searchIn: 'content' }), inDrive())),
  'the search across drives': async (pattern) => json(await multiDriveSearch(url('/m', { searchQuery: pattern, searchType: 'regex' }))),
  "the AI's text search": async (pattern) => searchTools.regex_search.execute!({ driveId: w.drive, pattern, searchIn: 'content', maxResults: 10, contentTypes: ['documents'] }, toolCall()),
  "the AI's search across drives": async (pattern) => searchTools.multi_drive_search.execute!({ searchQuery: pattern, searchType: 'regex', maxResultsPerDrive: 10 }, toolCall()),
};

describe('a path search that takes too long', () => {
  it.each(['path search in a drive', "the AI's path search"])('%s says so', async (name) => {
    if (!dbAvailable) return;
    await db.update(pages).set({ title: 'a'.repeat(1_000_000) }).where(eq(pages.id, w.mine));
    const pattern = `*${'a'.repeat(498)}b`;

    const answer = name === 'path search in a drive'
      ? await json(await globSearch(url('/g', { pattern }), inDrive()))
      : await searchTools.glob_search.execute!({ driveId: w.drive, pattern, maxResults: 10 }, toolCall());

    expect(answer).toMatchObject({ success: true, results: [], summary: 'Path search timed out. Try a simpler pattern.' });
  }, 20_000);
});

describe('a pattern with a backslash', { timeout: 20_000 }, () => {
  const TEXT = 'Release v1.2 (beta) costs $5.00 [net] at C:\\temp, plan b';

  it.each(Object.keys(PATTERN_SEARCHES))('means in %s what it means in a regular expression', async (name) => {
    if (!dbAvailable) return;
    await db.update(pages).set({ content: TEXT }).where(eq(pages.id, w.mine));
    const finds = async (pattern: string) => JSON.stringify((await PATTERN_SEARCHES[name](pattern) as { results: unknown }).results).includes(w.mine);

    const all = [
      String.raw`v1\.2`, String.raw`\(beta`, String.raw`\bplan\b`, String.raw`v1\.3`, String.raw`\(beta\)`, String.raw`\$5\.\d+`, String.raw`\[net\]`, String.raw`C:\\temp`, String.raw`[\(\[]net`,
      String.raw`pla\Bn`, String.raw`\d+\s\(`,
      // These do not match the text.
      String.raw`v\.1`, String.raw`\bpla\b`, String.raw`\Bplan`, String.raw`[\b]`, String.raw`\\d`,
    ];
    // This one reads every drive in the database for each pattern, so it gets the first few.
    const patterns = name === "the AI's search across drives" ? all.slice(0, 4) : all;
    const found: string[] = [];
    for (const pattern of patterns) if (await finds(pattern)) found.push(pattern);

    expect(found).toEqual(patterns.filter((pattern) => new RegExp(pattern).test(TEXT)));
  });

  it.each(Object.keys(PATTERN_SEARCHES))('says in %s that a back-reference is not supported', async (name) => {
    if (!dbAvailable) return;
    for (const pattern of [String.raw`(\w)\1`, String.raw`(?<c>\w)\k<c>`]) {
      expect(await PATTERN_SEARCHES[name](pattern)).toMatchObject({
        success: true, results: [], summary: expect.stringContaining("aren't supported"), nextSteps: expect.arrayContaining([expect.stringContaining('repeated text')]),
      });
    }
  });

  it.each(['text search across drives', "the AI's text search across drives"])('is plain text in: %s', async (name) => {
    if (!dbAvailable) return;
    await db.update(pages).set({ content: 'Files in C:\\2024, \\k<name> and 100%_done' }).where(eq(pages.id, w.mine));
    const search = async (searchQuery: string) => (name === 'text search across drives'
      ? json(await multiDriveSearch(url('/m', { searchQuery })))
      : searchTools.multi_drive_search.execute!({ searchQuery, searchType: 'text', maxResultsPerDrive: 10 }, toolCall()));

    for (const text of [String.raw`C:\2024`, String.raw`\k<name>`, '100%_done']) {
      expect(await search(text), text).toMatchObject({ success: true, searchType: 'text', totalMatches: 1 });
    }
    expect(await search('100_%done')).toMatchObject({ totalMatches: 0 });
  });

  it("gives the AI the matching line", async () => {
    if (!dbAvailable) return;
    await db.update(pages).set({ content: `first\n${TEXT}` }).where(eq(pages.id, w.mine));

    expect(await PATTERN_SEARCHES["the AI's text search"](String.raw`v1\.2 \(beta\)`)).toMatchObject({
      results: [{ pageId: w.mine, matchingLines: [{ lineNumber: 2, content: TEXT }], totalMatches: 1 }],
    });
  });
});

describe('a caller held to less than the person behind it', () => {
  it("a key with a member's role searches the pages that role opens", async () => {
    if (!dbAvailable) return;
    const [token] = await db.insert(mcpTokens).values({ userId: w.owner, tokenHash: createId(), tokenPrefix: 'mcp_test', name: 'Key', isScoped: true }).returning();
    await db.insert(mcpTokenDrives).values({ tokenId: token.id, driveId: w.drive, role: 'MEMBER' });
    caller.auth = { tokenType: 'mcp', userId: w.owner, tokenId: token.id, allowedDriveIds: [w.drive], role: 'user', tokenVersion: 0, adminRoleVersion: 0 };

    await expectOwnAnswer(SEARCHES['text search in a drive']);
    await expectOwnAnswer(SEARCHES['path search in a drive']);
    await expectOwnAnswer(SEARCHES['search across drives']);
  });

  it('an agent searches the pages its own membership opens', async () => {
    if (!dbAvailable) return;
    const home = (await factories.createDrive(w.owner)).id;
    created.driveIds.push(home);
    const agent = await factories.createPage(home, { title: 'Helper', type: 'AI_CHAT' });
    await db.insert(driveAgentMembers).values({ driveId: w.drive, agentPageId: agent.id, role: 'MEMBER', addedBy: w.owner });

    await expectOwnAnswer(() => regexTool({
      userId: w.owner,
      accessActor: credentialActor(w.owner, null),
      chatSource: { type: 'page', agentPageId: agent.id, agentTitle: 'Helper' },
    }));
  });
});

describe('search in the drives a person owns', () => {
  it('finds a page when their sign-in does not open the others', async () => {
    if (!dbAvailable) return;
    const [org] = await db.insert(organizations).values({ name: 'Org', slug: `org-${createId()}`, ownerId: w.owner, policies: { requireStrongSignIn: true } }).returning();
    created.orgIds.push(org.id);
    await db.insert(orgMembers).values({ orgId: org.id, userId: w.owner, role: 'OWNER' });
    const agent = await factories.createPage(w.drive, { title: 'Helper', type: 'AI_CHAT' });
    await db.insert(agentDreams).values(w.closed.map((journalPageId) => ({
      agentPageId: agent.id, userId: w.owner, trigger: 'manual' as const, status: 'succeeded' as const, journalPageId, orgIds: [org.id],
    })));
    await db.update(pages).set({ isPrivate: false }).where(eq(pages.driveId, w.drive));
    caller.auth = session(w.owner);

    await expectOwnAnswer(async () => json(await search(url('/s', { q: 'plan' }))));
  });
});
