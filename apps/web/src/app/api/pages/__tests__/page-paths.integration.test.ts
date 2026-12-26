// @vitest-environment node
/**
 * Where a page sits, for someone who can't open every page above it: the ancestor keeps its place as an unnamed
 * placeholder in breadcrumbs, the drive tree, search paths and the AI's page context, and no search pattern matches
 * its title — REAL Postgres, the real permission code.
 *
 * Requires DATABASE_URL → a running Postgres with migrations applied. FAILS LOUDLY when no DB is reachable.
 */
import { describe, it, expect, beforeAll, beforeEach, afterEach, afterAll, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { createId } from '@paralleldrive/cuid2';
import { db } from '@pagespace/db/db';
import { eq, inArray } from '@pagespace/db/operators';
import { factories } from '@pagespace/db/test/factories';
import { requireDb } from '@pagespace/db/test/require-db';
import { deleteDrives } from '@pagespace/db/test/cleanup';
import { users } from '@pagespace/db/schema/auth';
import { drives, pages } from '@pagespace/db/schema/core';
import { credentialActor } from '@pagespace/lib/permissions/access-actor';
import type { AuthResult } from '@/lib/auth';
import type { ContextRef } from '@/lib/ai/shared/buildContextRef';
import type { ToolExecutionContext } from '@/lib/ai/core/types';

const caller = vi.hoisted(() => ({ auth: null as unknown }));
vi.mock('@/lib/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/auth')>()),
  authenticateRequestWithOptions: vi.fn(async () => caller.auth),
}));
vi.mock('@pagespace/lib/audit/audit-log', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@pagespace/lib/audit/audit-log')>()),
  auditRequest: vi.fn(),
}));

// First: loading a route that enters the auth modules elsewhere would mock this one half-loaded.
import '@/lib/auth';
import { GET as getBreadcrumbs } from '../[pageId]/breadcrumbs/route';
import { GET as getDrivePages } from '../../drives/[driveId]/pages/route';
import { GET as globSearch } from '../../drives/[driveId]/search/glob/route';
import { GET as regexSearch } from '../../drives/[driveId]/search/regex/route';
import { searchTools } from '@/lib/ai/tools/search-tools';
import { resolveRequestContext } from '@/lib/ai/core/resolve-request-context';

const session = (userId: string): AuthResult =>
  ({ tokenType: 'session', userId, sessionId: createId(), role: 'user', tokenVersion: 0, adminRoleVersion: 0 });

const created = { userIds: [] as string[], driveIds: [] as string[] };
let dbAvailable = false;

interface World { owner: string; member: string; drive: string; slug: string; top: string; closed: string; leaf: string }
let w: World;

const HIDDEN = 'Quartz folder';

beforeAll(async () => {
  try {
    await db.select({ id: pages.id }).from(pages).limit(1);
    dbAvailable = true;
  } catch (error) {
    requireDb('page-paths.integration.test.ts', error);
  }
});

beforeEach(async () => {
  if (!dbAvailable) return;
  const owner = (await factories.createUser()).id;
  const member = (await factories.createUser()).id;
  created.userIds.push(owner, member);
  const drive = await factories.createDrive(owner);
  created.driveIds.push(drive.id);
  await factories.createDriveMember(drive.id, member, { role: 'MEMBER', acceptedAt: new Date() });
  const top = (await factories.createPage(drive.id, { title: 'Top', type: 'FOLDER' })).id;
  const closed = (await factories.createPage(drive.id, {
    title: HIDDEN, type: 'FILE', parentId: top, isPrivate: true, content: 'needle', mimeType: 'application/x-quartz', originalFileName: 'quartz.bin', fileSize: 4242,
  })).id;
  const leaf = (await factories.createPage(drive.id, { title: 'Leaf', type: 'DOCUMENT', parentId: closed, content: 'needle' })).id;
  w = { owner, member, drive: drive.id, slug: drive.slug ?? drive.id, top, closed, leaf };
  caller.auth = session(member);
});

afterEach(async () => {
  if (created.driveIds.length) await deleteDrives(inArray(drives.id, created.driveIds.splice(0)));
  if (created.userIds.length) await db.delete(users).where(inArray(users.id, created.userIds.splice(0)));
});
afterAll(async () => {
  if (!dbAvailable) return;
  const { pool } = await import('@pagespace/db/db');
  await pool.end();
});

/** Nothing the placeholder's page is made of, anywhere in the answer. */
const expectUnnamed = (body: unknown) => expect(JSON.stringify(body)).not.toMatch(/quartz|4242/i);

const breadcrumbs = async () =>
  (await getBreadcrumbs(new Request(`http://localhost/api/pages/${w.leaf}/breadcrumbs`), { params: Promise.resolve({ pageId: w.leaf }) })).json();
const driveRequest = async (route: typeof getDrivePages, path: string) =>
  (await route(new NextRequest(`http://localhost/api/drives/${w.drive}/${path}`), { params: Promise.resolve({ driveId: w.drive }) })).json();
const glob = (pattern: string) => driveRequest(globSearch as typeof getDrivePages, `search/glob?pattern=${encodeURIComponent(pattern)}`);
const regex = (pattern: string) => driveRequest(regexSearch as typeof getDrivePages, `search/regex?pattern=${encodeURIComponent(pattern)}`);
const globTool = async (pattern: string) => (await searchTools.glob_search.execute!(
  { driveId: w.drive, pattern, maxResults: 100 },
  { toolCallId: 'call', messages: [], experimental_context: { userId: w.member, accessActor: credentialActor(w.member, null) } as ToolExecutionContext },
)) as { results: Array<{ semanticPath: string }> };

describe('a page below one the reader cannot open', () => {
  it('breadcrumbs keep the ancestor as an unnamed placeholder', async () => {
    if (!dbAvailable) return;
    const body = await breadcrumbs();

    expect(body.map((crumb: { title: string }) => crumb.title)).toEqual(['Top', '…', 'Leaf']);
    expect(body[1]).toEqual({ id: w.closed, title: '…', type: 'FOLDER', driveId: null, parentId: w.top, drive: null });
    expectUnnamed(body);
  });

  it('breadcrumbs treat an ancestor in the trash the same way', async () => {
    if (!dbAvailable) return;
    await db.update(pages).set({ isPrivate: false, isTrashed: true }).where(eq(pages.id, w.closed));

    const body = await breadcrumbs();

    expect(body.map((crumb: { title: string }) => crumb.title)).toEqual(['Top', '…', 'Leaf']);
    expectUnnamed(body);
  });

  it('the drive tree carries only where the ancestor sits', async () => {
    if (!dbAvailable) return;
    const [top] = await driveRequest(getDrivePages, 'pages');

    expect(top.title).toBe('Top');
    const [placeholder] = top.children;
    const { children, ...facts } = placeholder;
    expect(facts).toEqual({
      id: w.closed, parentId: w.top, position: expect.any(Number), driveId: w.drive, title: '…', type: 'FOLDER',
      isPrivate: false, isTrashed: false, isTaskLinked: false, hasChanges: false,
    });
    expect(children.map((page: { title: string }) => page.title)).toEqual(['Leaf']);
    expectUnnamed(top);
  });

  it('the drive tree has no row for an ancestor above a page in the trash', async () => {
    if (!dbAvailable) return;
    const between = (await factories.createPage(w.drive, { title: 'Between', type: 'FOLDER', parentId: w.closed, isTrashed: true })).id;
    await db.update(pages).set({ parentId: between }).where(eq(pages.id, w.leaf));

    const tree = await driveRequest(getDrivePages, 'pages');

    expect(tree.map((page: { title: string }) => page.title).sort()).toEqual(['Leaf', 'Top']);
    expect(JSON.stringify(tree)).not.toContain(w.closed);
  });

  it('the drive listing names it nowhere', async () => {
    if (!dbAvailable) return;
    const body = await driveRequest(getDrivePages, `pages?ls=true&recursive=true&parentId=${w.closed}`);

    expect(body.location).toBe(`/${w.slug}/Top/…`);
    expect(body.breadcrumb.map((crumb: { title: string }) => crumb.title)).toEqual(['Top', '…']);
    expect(body.pages.map((page: { title: string }) => page.title)).toEqual(['Leaf']);
    expectUnnamed(body);
  });

  it('search shows the placeholder in paths, and no pattern matches the ancestor', async () => {
    if (!dbAvailable) return;
    const found = await glob('Top/*');
    expect(found.results.map((r: { semanticPath: string }) => r.semanticPath)).toEqual([`/${w.slug}/Top/…/Leaf`]);
    expect(found.stats.totalPagesScanned).toBe(2);
    expectUnnamed(found);
    expect((await glob('*Quartz*')).results).toEqual([]);

    const tool = await globTool('Top/*');
    expect(tool.results.map((r) => r.semanticPath)).toEqual([`/${w.slug}/Top/…/Leaf`]);
    expect((await globTool('*Quartz*')).results).toEqual([]);
  });

  it('text search shows the placeholder and counts only pages the reader can open', async () => {
    if (!dbAvailable) return;
    const found = await regex('needle');

    expect(found.results.map((r: { semanticPath: string }) => r.semanticPath)).toEqual([`/${w.slug}/Top/…/Leaf`]);
    expect(found.stats).toMatchObject({ pagesScanned: 1, pagesWithAccess: 1 });
    expectUnnamed(found);
  });

  it("the AI's page context shows the placeholder", async () => {
    if (!dbAvailable) return;
    const context = await resolveRequestContext(session(w.member), { routeType: 'page', pageId: w.leaf } as ContextRef);

    expect(JSON.stringify(context)).toContain('Top/…/Leaf');
    expectUnnamed(context);
  });
});

describe('a page whose ancestors the reader can all open', () => {
  it('is named in full everywhere for the drive owner', async () => {
    if (!dbAvailable) return;
    caller.auth = session(w.owner);

    expect((await breadcrumbs()).map((crumb: { title: string }) => crumb.title)).toEqual(['Top', HIDDEN, 'Leaf']);
    const [top] = await driveRequest(getDrivePages, 'pages');
    expect(top.children[0]).toMatchObject({ title: HIDDEN, type: 'FILE', fileSize: 4242 });
    expect((await glob('*Quartz*')).results.map((r: { semanticPath: string }) => r.semanticPath))
      .toEqual([`/${w.slug}/Top/${HIDDEN}`, `/${w.slug}/Top/${HIDDEN}/Leaf`]);
  });

  it('is named for a member once the ancestor is shared with them', async () => {
    if (!dbAvailable) return;
    await factories.createPagePermission(w.closed, w.member, { canView: true });

    expect((await breadcrumbs()).map((crumb: { title: string }) => crumb.title)).toEqual(['Top', HIDDEN, 'Leaf']);
    expect((await glob('*Quartz*')).results).toHaveLength(2);
  });
});
