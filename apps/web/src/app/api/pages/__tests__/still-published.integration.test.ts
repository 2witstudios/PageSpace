// @vitest-environment node
/**
 * Making a page private says it is still published; moving pages to the trash takes them off the
 * public site — REAL Postgres, the real permission code. Only the publish bucket is faked, as a set of keys.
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
import { users } from '@pagespace/db/schema/auth';
import { drives, pages } from '@pagespace/db/schema/core';
import { driveMembers, driveRoles, pagePermissions } from '@pagespace/db/schema/members';
import { customDomains } from '@pagespace/db/schema/custom-domains';
import { userPersonalization } from '@pagespace/db/schema/personalization';
import { orgMembers, organizations } from '@pagespace/db/schema/organizations';
import { publishedPages } from '@pagespace/db/schema/published-pages';
import { taskItems, taskLists } from '@pagespace/db/schema/tasks';
import type { AuthResult } from '@/lib/auth';
import type { ToolExecutionContext } from '@/lib/ai/core/types';

const siteLock = vi.hoisted(() => ({ asked: 0 }));
const caller = vi.hoisted(() => ({ auth: null as unknown }));
const bucket = vi.hoisted(() => ({ keys: new Set<string>(), beforePut: null as null | (() => Promise<void>), failDelete: null as null | ((key: string) => boolean), onPut: null as null | (() => Promise<void>), notFound: new Map<string, string>(), onNotFound: null as null | (() => Promise<void>), rebuilt: [] as string[], deleted: [] as string[] }));
vi.mock('@/lib/canvas/published-storage', () => {
  const keyOf = (prefix: string, path: string) => (path ? `published/${prefix}/${path}/index.html` : `published/${prefix}/index.html`);
  return {
    isPublishConfigured: () => true,
    getPublishAssetBaseUrl: () => 'https://cdn.example.com',
    getPublicAssetHost: () => 'cdn.example.com',
    buildPublishedKey: keyOf,
    buildSiteFileKey: (prefix: string, file: string) => `published/${prefix}/${file}`,
    putPublishedArtifact: async (p: { subdomain: string; path: string }) => { await bucket.beforePut?.(); bucket.keys.add(keyOf(p.subdomain, p.path)); await bucket.onPut?.(); },
    putPublishedSiteFile: async (p: { prefix: string; file: string; body: string }) => { if (p.file === '404.html') { await bucket.onNotFound?.(); bucket.notFound.set(p.prefix, p.body); } bucket.keys.add(`published/${p.prefix}/${p.file}`); bucket.rebuilt.push(`${p.prefix}/${p.file}`); },
    readPublishedArtifact: async (key: string) => (bucket.keys.has(key) ? '<html></html>' : null),
    publishedArtifactExists: async (key: string) => bucket.keys.has(key),
    deletePublishedArtifact: async (key: string) => {
      if (bucket.failDelete?.(key)) throw new Error('storage is down');
      bucket.keys.delete(key);
      if (key.endsWith('/404.html')) bucket.notFound.delete(key.split('/')[1]);
      bucket.deleted.push(key);
    },
    copyPublishedArtifact: async () => undefined,
    copyPublishedSiteFileArtifact: async () => undefined,
  };
});
vi.mock('@/lib/canvas/site-lock', async (importOriginal) => {
  const { withSiteLock: original } = await importOriginal<typeof import('@/lib/canvas/site-lock')>();
  return { withSiteLock: ((driveId, fn) => { siteLock.asked += 1; return original(driveId, fn); }) as typeof original };
});
vi.mock('@/lib/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/auth')>()),
  authenticateRequestWithOptions: vi.fn(async () => caller.auth),
}));
vi.mock('@/lib/websocket', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/websocket')>()),
  broadcastPageEvent: vi.fn(async () => undefined),
  broadcastTaskEvent: vi.fn(async () => undefined),
  kickForPagePermissionRevocation: vi.fn(async () => undefined),
}));
// Written fire-and-forget after the response; they would race this file's cleanup.
vi.mock('@pagespace/lib/monitoring/activity-logger', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@pagespace/lib/monitoring/activity-logger')>()),
  logPageActivity: vi.fn(),
}));
vi.mock('@pagespace/lib/monitoring/activity-tracker', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@pagespace/lib/monitoring/activity-tracker')>()),
  trackPageOperation: vi.fn(),
}));
vi.mock('@pagespace/lib/audit/audit-log', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@pagespace/lib/audit/audit-log')>()),
  auditRequest: vi.fn(),
}));
// The page mutations store content and versions in the object store, which this file does not need.
vi.mock('@pagespace/lib/services/page-content-store', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@pagespace/lib/services/page-content-store')>()),
  writePageContent: vi.fn(async () => ({ ref: 'test', size: 0 })),
}));
vi.mock('@pagespace/lib/services/page-version-service', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@pagespace/lib/services/page-version-service')>()),
  createPageVersion: vi.fn(async () => ({ id: 'test-version', contentRef: 'test', contentSize: 0 })),
}));

// The domain's DNS always checks out.
vi.mock('@/lib/publish/dns-resolver', () => ({ resolveHostname: async () => ({ a: [], aaaa: [], cname: [] }), resolveTxtRecords: async () => [] }));
vi.mock('@pagespace/lib/validators/custom-domain', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@pagespace/lib/validators/custom-domain')>()),
  verifyDnsRecords: () => ({ verified: true }),
}));

import '@/lib/auth';
import { GET as listDomains } from '@/app/api/drives/[driveId]/domains/route';
import { POST as verifyDomain } from '@/app/api/drives/[driveId]/domains/[domainId]/verify/route';
import { DELETE as trash, PATCH as update } from '../[pageId]/route';
import { DELETE as bulkTrash } from '../bulk-delete/route';
import { POST as checkTrash } from '../trash-check/route';
import { POST as restore } from '../[pageId]/restore/route';
import { DELETE as unpublish, POST as publishPage } from '../[pageId]/publish/route';
import { DELETE as deleteTask } from '../[pageId]/tasks/[taskId]/route';
import { mirrorDriveToCustomHost } from '@/lib/canvas/custom-domain-mirror';
import { notFoundFileSource } from '@/lib/canvas/not-found-files';
import { regeneratePublishedSiteFiles, renderDomainNotFoundBy, renderDomainNotFoundOverride, republishDriveCanonical } from '@/lib/canvas/publish-page';
import { withSiteLock } from '@/lib/canvas/site-lock';
import { actorFromAuth } from '@/lib/auth/request-actor';
import { pageWriteTools } from '@/lib/ai/tools/page-write-tools';

const session = (userId: string): AuthResult =>
  ({ tokenType: 'session', userId, sessionId: createId(), role: 'user', tokenVersion: 0, adminRoleVersion: 0 });

const created = { userIds: [] as string[], driveIds: [] as string[], orgIds: [] as string[] };
let dbAvailable = false;
let w: { owner: string; member: string; drive: string; root: string };

const page = async (title: string, parentId: string | null, over: Partial<typeof pages.$inferInsert> = {}) =>
  (await factories.createPage(w.drive, { title, parentId, ...over })).id;
const keyOf = (pageId: string) => `published/t/${pageId}/index.html`;
const publish = async (pageId: string) => {
  await db.insert(publishedPages).values({ driveId: w.drive, pageId, path: pageId, artifactKey: keyOf(pageId) });
  bucket.keys.add(keyOf(pageId));
  return pageId;
};
const publishedCount = async () =>
  (await db.select({ id: publishedPages.id }).from(publishedPages).where(eq(publishedPages.driveId, w.drive)).limit(50)).length;
const grant = (pageId: string, rights: Partial<typeof pagePermissions.$inferInsert>) =>
  db.insert(pagePermissions).values({ id: createId(), pageId, userId: w.member, canView: true, canEdit: false, canShare: false, canDelete: false, ...rights });

const request = (method: string, body: object) =>
  new Request('http://localhost/api/pages', { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
const params = <T extends object>(value: T) => ({ params: Promise.resolve(value) });
const read = async (response: Response) => {
  expect(response.status).toBe(200);
  return (await response.json()) as { message?: string; unpublished?: true; stillPublished?: Array<{ pageId: string; title: string; canUnpublish: boolean }> };
};
const setPrivate = async (pageId: string, isPrivate: boolean) => read(await update(request('PATCH', { isPrivate }), params({ pageId })));
const trashOne = async (pageId: string, trash_children: boolean) => read(await trash(request('DELETE', { trash_children }), params({ pageId })));

// The trash waits for the site's turn before it takes anything down, so it runs beside what has it: this returns once the page is in the trash.
let trashing: Promise<unknown> = Promise.resolve();
const trashMeanwhile = async (pageId: string) => {
  trashing = trashOne(pageId, true);
  await vi.waitFor(async () => {
    const [row] = await db.select({ isTrashed: pages.isTrashed }).from(pages).where(eq(pages.id, pageId));
    expect(row.isTrashed).toBe(true);
  }, { timeout: 5000 });
};

async function cleanup() {
  if (created.driveIds.length) await deleteDrives(inArray(drives.id, created.driveIds.splice(0)));
  if (created.orgIds.length) await db.delete(organizations).where(inArray(organizations.id, created.orgIds.splice(0)));
  if (created.userIds.length) await db.delete(users).where(inArray(users.id, created.userIds.splice(0)));
}

beforeAll(async () => {
  try {
    await db.select({ id: pages.id }).from(pages).limit(1);
    dbAvailable = true;
  } catch (error) {
    requireDb('still-published.integration.test.ts', error);
  }
});

beforeEach(async () => {
  if (!dbAvailable) return;
  bucket.keys.clear();
  bucket.failDelete = null;
  bucket.onPut = null;
  bucket.beforePut = null;
  bucket.notFound.clear();
  bucket.onNotFound = null;
  bucket.rebuilt = [];
  bucket.deleted = [];
  const owner = (await factories.createUser()).id;
  const member = (await factories.createUser()).id;
  created.userIds.push(owner, member);
  const drive = (await factories.createDrive(owner)).id;
  created.driveIds.push(drive);
  await factories.createDriveMember(drive, member, { role: 'MEMBER', acceptedAt: new Date() });
  w = { owner, member, drive, root: '' };
  w.root = await page('Root', null);
  caller.auth = session(owner);
});

afterEach(async () => {
  if (dbAvailable) await cleanup();
});
afterAll(async () => {
  if (!dbAvailable) return;
  const { pool } = await import('@pagespace/db/db');
  await pool.end();
});

describe('making a page private', () => {
  it('says the page is still published, and leaves it published', async () => {
    if (!dbAvailable) return;
    await publish(w.root);
    expect((await setPrivate(w.root, true)).stillPublished).toEqual([{ pageId: w.root, title: 'Root', canUnpublish: true }]);
    expect(await publishedCount()).toBe(1);
  });

  it('says so to someone the page closes to when it becomes private', async () => {
    if (!dbAvailable) return;
    await publish(w.root);
    const rights = { canView: true, canEdit: true, canShare: true };
    const [role] = await db.insert(driveRoles).values({ driveId: w.drive, name: 'Editors', permissions: {}, driveWidePermissions: rights }).returning({ id: driveRoles.id });
    await db.update(driveMembers).set({ customRoleId: role.id }).where(eq(driveMembers.userId, w.member));
    caller.auth = session(w.member);
    expect((await setPrivate(w.root, true)).stillPublished).toEqual([{ pageId: w.root, title: 'Root', canUnpublish: false }]);
  });

  it('says nothing for a page that is not published, or is made visible again', async () => {
    if (!dbAvailable) return;
    expect(await setPrivate(w.root, true)).not.toHaveProperty('stillPublished');
    await publish(w.root);
    expect(await setPrivate(w.root, false)).not.toHaveProperty('stillPublished');
  });
});

describe('moving a page to the trash', () => {
  it('takes every published page that went with it off the public site, at any depth, and not after a restore', async () => {
    if (!dbAvailable) return;
    const child = await page('Child', w.root);
    await publish(await page('Deep', child));
    await publish(w.root);
    const other = await publish(await page('Other', null));
    expect(await trashOne(w.root, true)).toEqual({ message: 'Page moved to trash successfully.', unpublished: true });
    expect([...bucket.keys]).toEqual([keyOf(other)]);
    expect(await publishedCount()).toBe(1);

    await read(await restore(request('POST', {}), params({ pageId: w.root })));
    expect(await publishedCount()).toBe(1);
  });

  it('takes a published page below it off as well when that one is in the trash already', async () => {
    if (!dbAvailable) return;
    await publish(await page('Child', w.root, { isTrashed: true, trashedAt: new Date() }));
    expect(await trashOne(w.root, true)).toEqual({ message: 'Page moved to trash successfully.', unpublished: true });
    expect(bucket.keys.size).toBe(0);
    expect(await publishedCount()).toBe(0);
  });

  it('leaves children published that stay when only the page itself is trashed', async () => {
    if (!dbAvailable) return;
    const child = await publish(await page('Child', w.root));
    expect(await trashOne(w.root, false)).toEqual({ message: 'Page moved to trash successfully.' });
    expect([...bucket.keys]).toEqual([keyOf(child)]);
  });

  it('names a page it could not take off, which can be tried again, and takes off the rest', async () => {
    if (!dbAvailable) return;
    const child = await publish(await page('Child', w.root));
    await publish(w.root);
    bucket.failDelete = (key) => key === keyOf(child);
    expect(await trashOne(w.root, true)).toEqual({
      message: 'Page moved to trash successfully.',
      unpublished: true,
      stillPublished: [{ pageId: child, title: 'Child', canUnpublish: true }],
    });
    expect([...bucket.keys]).toEqual([keyOf(child)]);

    bucket.failDelete = null;
    await read(await unpublish(request('DELETE', {}), params({ pageId: child })));
    expect(bucket.keys.size).toBe(0);
  });

  it('names only pages the caller can open, and offers no unpublish without edit access', async () => {
    if (!dbAvailable) return;
    await publish(w.root);
    // In the trash already: a live page the caller may not delete would refuse the whole.
    await publish(await page('Second', w.root, { isPrivate: true, isTrashed: true, trashedAt: new Date() }));
    await db.update(pages).set({ isPrivate: true }).where(eq(pages.id, w.root));
    await grant(w.root, { canDelete: true });
    caller.auth = session(w.member);
    bucket.failDelete = () => true;
    const answer = await trashOne(w.root, true);
    expect(answer.stillPublished).toEqual([{ pageId: w.root, title: 'Root', canUnpublish: false }]);
    expect(JSON.stringify(answer)).not.toContain('Second');
  });

  it('works the same for several pages at once', async () => {
    if (!dbAvailable) return;
    const other = await publish(await page('Other', null));
    await publish(await page('Child', w.root));
    const answer = await read(await bulkTrash(request('DELETE', { pageIds: [w.root, other], trashChildren: true })));
    expect(answer).toEqual({ success: true, trashedCount: 2, unpublished: true });
    expect(bucket.keys.size).toBe(0);
  });

  const ways: Array<[string, (pageId: string) => Promise<Response>]> = [
    ['one page', (pageId) => trash(request('DELETE', { trash_children: true }), params({ pageId }))],
    ['several pages', (pageId) => bulkTrash(request('DELETE', { pageIds: [pageId], trashChildren: true }))],
  ];

  it.each(ways)('takes pages two levels down off, and leaves a memory page that stays where it is (%s)', async (_name, remove) => {
    if (!dbAvailable) return;
    const child = await page('Child', w.root);
    await publish(await page('Deep', child));
    const kept = await publish(await page('About me', child));
    await db.insert(userPersonalization).values({ userId: w.owner, bioPageId: kept });
    expect((await remove(w.root)).status).toBe(200);
    expect([...bucket.keys]).toEqual([keyOf(kept)]);
    expect(await publishedCount()).toBe(1);
  });

  it.each(ways)('takes nothing off when a page below may not be deleted (%s)', async (_name, remove) => {
    if (!dbAvailable) return;
    const child = await publish(await page('Child', w.root, { isPrivate: true }));
    await publish(w.root);
    await db.update(pages).set({ isPrivate: true }).where(eq(pages.id, w.root));
    await grant(w.root, { canDelete: true });
    caller.auth = session(w.member);
    expect((await remove(w.root)).status).toBe(403);
    expect([...bucket.keys].sort()).toEqual([keyOf(child), keyOf(w.root)].sort());
    expect(await publishedCount()).toBe(2);
  });

  it('works the same for a deleted task, whose page goes to the trash with the pages below it', async () => {
    if (!dbAvailable) return;
    const list = await page('List', null, { type: 'TASK_LIST' });
    const taskPage = await publish(await page('Task', list, { type: 'TASK_LIST' }));
    await publish(await page('Sub-task', taskPage, { type: 'TASK_LIST' }));
    await db.insert(taskLists).values({ id: createId(), pageId: list, userId: w.owner, title: 'List' });
    const taskId = createId();
    await db.insert(taskItems).values({ id: taskId, pageId: taskPage, userId: w.owner });
    expect(await read(await deleteTask(request('DELETE', {}), params({ pageId: list, taskId })))).toEqual({ success: true, unpublished: true });
    expect(bucket.keys.size).toBe(0);
  });

  it('works the same for the assistant, which is told in words it can pass on', async () => {
    if (!dbAvailable) return;
    await publish(w.root);
    const context = { userId: w.owner, accessActor: actorFromAuth(caller.auth as AuthResult) } as ToolExecutionContext;
    const result = await pageWriteTools.trash_page.execute!(
      { id: w.root, withChildren: true },
      { toolCallId: 't', messages: [], experimental_context: context },
    );
    expect(result).toMatchObject({ success: true, publicSite: expect.stringContaining('taken off the public site') });
    expect(await publishedCount()).toBe(0);
  });
});

describe('moving a 404 page to the trash', () => {
  const notFound = (prefix: string) => `published/${prefix}/404.html`;
  const site = async () => {
    const prefix = `site-${createId().slice(0, 10)}`;
    const host = `${prefix}.example.com`;
    await db.update(drives).set({ publishSubdomain: prefix }).where(eq(drives.id, w.drive));
    await db.insert(customDomains).values({ driveId: w.drive, hostname: host, status: 'active' });
    for (const at of [prefix, host]) bucket.keys.add(notFound(at));
    return { prefix, host };
  };

  it('clears it on the site, and says so before and after', async () => {
    if (!dbAvailable) return;
    const { prefix, host } = await site();
    await db.update(drives).set({ notFoundPageId: w.root }).where(eq(drives.id, w.drive));
    expect(await read(await checkTrash(request('POST', { pageIds: [w.root] })))).toEqual({ pages: true, below: false });
    expect(await trashOne(w.root, true)).toMatchObject({ unpublished: true });
    expect(bucket.deleted).toEqual(expect.arrayContaining([notFound(prefix), notFound(host)]));
    expect(bucket.rebuilt).toContain(`${prefix}/404.html`);
  });

  it('clears the one a custom domain chose, and says when it cannot', async () => {
    if (!dbAvailable) return;
    const { prefix, host } = await site();
    const child = await page('Lost', w.root);
    await db.update(customDomains).set({ publishNotFoundPageId: child }).where(eq(customDomains.hostname, host));
    bucket.failDelete = (key) => key === notFound(host);
    expect(await trashOne(w.root, true)).toEqual({ message: 'Page moved to trash successfully.', siteUnchecked: true });
    expect(bucket.deleted).not.toContain(notFound(prefix));
    expect(bucket.rebuilt).toContain(`${prefix}/404.html`);
  });

  describe('and back', () => {
    const lost = async () => {
      const { prefix } = await site();
      await db.update(pages).set({ type: 'DOCUMENT', content: '<p>Lost and found</p>' }).where(eq(pages.id, w.root));
      await db.update(drives).set({ notFoundPageId: w.root }).where(eq(drives.id, w.drive));
      await trashOne(w.root, true);
      expect(bucket.notFound.get(prefix)).toContain('Page not found');
      return () => bucket.notFound.get(prefix);
    };
    const restoreRoot = async () => read(await restore(request('POST', {}), params({ pageId: w.root })));

    it('serves it again when the person restoring it may publish it', async () => {
      if (!dbAvailable) return;
      const served = await lost();
      await restoreRoot();
      expect(served()).toContain('Lost and found');
    });

    it('serves the generic page when that person may delete it but not publish it', async () => {
      if (!dbAvailable) return;
      const served = await lost();
      await grant(w.root, { canDelete: true });
      caller.auth = session(w.member);
      await restoreRoot();
      expect((await db.select().from(pages).where(eq(pages.id, w.root)))[0].isTrashed).toBe(false);
      expect(served()).toContain('Page not found');
    });

    it('works the same for the assistant', async () => {
      if (!dbAvailable) return;
      const served = await lost();
      const context = { userId: w.owner, accessActor: actorFromAuth(caller.auth as AuthResult) } as ToolExecutionContext;
      await pageWriteTools.restore_page.execute!({ id: w.root }, { toolCallId: 't', messages: [], experimental_context: context });
      expect(served()).toContain('Lost and found');
    });
  });

  it.each(['the site', 'a custom domain'])('is not put back by a rendering that was under way, for %s', async (chosenBy) => {
    if (!dbAvailable) return;
    const { prefix, host } = await site();
    await db.update(pages).set({ type: 'DOCUMENT', content: '<p>Lost and found</p>' }).where(eq(pages.id, w.root));
    const publication = { pageId: w.root, actor: actorFromAuth(caller.auth as AuthResult) };
    let rendered = 0;
    bucket.onNotFound = async () => { bucket.onNotFound = null; rendered += 1; await trashMeanwhile(w.root); };
    if (chosenBy === 'the site') {
      await db.update(drives).set({ notFoundPageId: w.root }).where(eq(drives.id, w.drive));
      await regeneratePublishedSiteFiles(w.drive, publication);
    } else {
      await db.update(customDomains).set({ publishNotFoundPageId: w.root }).where(eq(customDomains.hostname, host));
      await mirrorDriveToCustomHost(w.drive, host, (params) => renderDomainNotFoundOverride(params, publication));
    }
    await trashing;
    expect(rendered).toBe(1);
    expect([...bucket.notFound.keys()]).toEqual([prefix]);
    expect(bucket.notFound.get(prefix)).not.toContain('Lost and found');
  });
});

describe('a 404 page a domain chose before it was active', () => {
  const PAGE = '<p>Domain 404</p>';
  const chosen = async (status: 'pending' | 'verified') => {
    const prefix = `site-${createId().slice(0, 10)}`;
    const host = `${prefix}.example.com`;
    await db.update(drives).set({ publishSubdomain: prefix }).where(eq(drives.id, w.drive));
    await db.update(pages).set({ type: 'CANVAS', content: PAGE }).where(eq(pages.id, w.root));
    const [{ id }] = await db.insert(customDomains)
      .values({ driveId: w.drive, hostname: host, status, publishNotFoundPageId: w.root }).returning({ id: customDomains.id });
    return { host, id };
  };
  const verify = async (domainId: string) =>
    expect((await verifyDomain(request('POST', {}), params({ driveId: w.drive, domainId }))).status).toBe(200);
  const listed = async () =>
    ((await (await listDomains(new Request('http://localhost/api/domains'), params({ driveId: w.drive }))).json()) as { domains: Array<{ notFoundPageWaiting?: true; notFoundPageInTrash?: true }> }).domains[0];

  it('is served once someone who may publish it verifies the domain', async () => {
    if (!dbAvailable) return;
    const { host, id } = await chosen('pending');
    await verify(id);
    await vi.waitFor(() => expect(bucket.notFound.get(host)).toContain('Domain 404'));
    await vi.waitFor(async () => expect(await notFoundFileSource(w.drive, host)).toBe(w.root));
    expect(await listed()).not.toHaveProperty('notFoundPageWaiting');
  });

  it('changes nothing when a domain that is serving is verified again', async () => {
    if (!dbAvailable) return;
    const { host, id } = await chosen('verified');
    await regeneratePublishedSiteFiles(w.drive);
    const asked = siteLock.asked;
    await verify(id);
    await vi.waitFor(() => expect(siteLock.asked).toBeGreaterThan(asked));
    await withSiteLock(w.drive, async () => undefined);
    expect(bucket.notFound.has(host)).toBe(false);
    expect(await listed()).toMatchObject({ notFoundPageWaiting: true });
  });

  it('is said to wait where a job made the domain active, until it is chosen again', async () => {
    if (!dbAvailable) return;
    const { host } = await chosen('verified');
    await regeneratePublishedSiteFiles(w.drive);
    await mirrorDriveToCustomHost(w.drive, host, renderDomainNotFoundOverride);
    expect(bucket.notFound.has(host)).toBe(false);
    expect(await listed()).toMatchObject({ notFoundPageWaiting: true });
    expect(await listed()).not.toHaveProperty('notFoundPageInTrash');
    for (const isTrashed of [true, false]) {
      await db.update(pages).set({ isTrashed }).where(eq(pages.id, w.root));
      expect((await listed()).notFoundPageInTrash).toBe(isTrashed || undefined);
    }

    await regeneratePublishedSiteFiles(w.drive, { pageId: w.root, actor: actorFromAuth(caller.auth as AuthResult) });
    expect(bucket.notFound.get(host)).toContain('Domain 404');
    expect(await listed()).not.toHaveProperty('notFoundPageWaiting');
  });

  it.each([true, false])('needs the right to publish it: %s', async (may) => {
    if (!dbAvailable) return;
    const { host } = await chosen('verified');
    const by = { actor: actorFromAuth(caller.auth as AuthResult), canEdit: async () => may };
    await mirrorDriveToCustomHost(w.drive, host, renderDomainNotFoundBy(by));
    expect(bucket.notFound.has(host)).toBe(may);
  });
});

describe('before a move to the trash', () => {
  const check = async (...pageIds: string[]) => checkTrash(request('POST', { pageIds }));

  it('says whether the pages, or pages below them, are published', async () => {
    if (!dbAvailable) return;
    const child = await page('Child', w.root);
    expect(await read(await check(w.root))).toEqual({ pages: false, below: false });
    await publish(await page('Deep', child));
    expect(await read(await check(w.root))).toEqual({ pages: false, below: true });
    await publish(w.root);
    expect(await read(await check(w.root, child))).toEqual({ pages: true, below: true });
  });

  it('answers only someone who may trash the pages', async () => {
    if (!dbAvailable) return;
    caller.auth = session(w.member);
    const response = await check(w.root);
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ error: 'You need delete permission to remove these pages' });
  });

  it('SEC-2 (partial) tells someone who has to sign in again for their organization, and nobody else', async () => {
    if (!dbAvailable) return;
    const [org] = await db.insert(organizations).values({ name: 'Org', slug: `org-${createId()}`, ownerId: w.owner, policies: { requireStrongSignIn: true } }).returning({ id: organizations.id });
    created.orgIds.push(org.id);
    await db.insert(orgMembers).values({ orgId: org.id, userId: w.owner, role: 'OWNER' });
    const orgDrive = (await factories.createDrive(w.owner, { orgId: org.id })).id;
    created.driveIds.push(orgDrive);
    const orgPage = (await factories.createPage(orgDrive, { title: 'Plan', parentId: null })).id;
    const signedIn = (userId: string, assurance: 'single_factor' | 'user_verified_passkey'): AuthResult =>
      ({ ...session(userId), authentication: { authenticatedAtMs: Date.now(), assurance } });

    caller.auth = signedIn(w.owner, 'single_factor');
    const refused = await check(w.root, orgPage);
    expect(refused.status).toBe(403);
    expect(await refused.json()).toEqual({
      error: 'This organization requires you to sign in with a passkey to open its content.',
      code: 'org_strong_sign_in_required',
    });

    caller.auth = signedIn(w.owner, 'user_verified_passkey');
    expect(await read(await check(w.root, orgPage))).toEqual({ pages: false, below: false });

    caller.auth = signedIn(w.member, 'single_factor');
    const outsider = await check(orgPage);
    expect(outsider.status).toBe(403);
    expect(await outsider.json()).toEqual({ error: 'You need delete permission to remove these pages' });
  });
});

describe('publishing', () => {
  const publishRoot = () => publishPage(request('POST', {}), params({ pageId: w.root }));
  beforeEach(async () => {
    if (dbAvailable) await db.update(pages).set({ type: 'DOCUMENT', content: '<p>Text</p>' }).where(eq(pages.id, w.root));
  });

  it('is allowed for a private page, and the answer says it is private', async () => {
    if (!dbAvailable) return;
    expect(await read(await publishRoot())).not.toHaveProperty('isPrivate');
    await db.update(pages).set({ isPrivate: true }).where(eq(pages.id, w.root));
    expect(await read(await publishRoot())).toMatchObject({ isPrivate: true });
  });

  const stored = () => [...bucket.keys].filter((key) => key.endsWith('/index.html'));

  const nothingLeft = async () => {
    await trashing;
    expect(stored()).toEqual([]);
    expect(await publishedCount()).toBe(0);
  };

  it('is not for a page in the trash', async () => {
    if (!dbAvailable) return;
    await trashOne(w.root, true);
    expect((await publishRoot()).status).toBe(404);
    await nothingLeft();
  });

  it('is refused when the page goes to the trash before its first publish has a record', async () => {
    if (!dbAvailable) return;
    let publishing: Promise<Response> | undefined;
    await withSiteLock(w.drive, async () => {
      siteLock.asked = 0;
      publishing = publishRoot();
      await vi.waitFor(() => expect(siteLock.asked).toBe(1), { timeout: 5000 });
      await trashOne(w.root, true);
    });
    expect((await publishing)?.status).toBe(404);
    await nothingLeft();
  });

  it('lets a trash wait for the record that is being written, and find it', async () => {
    if (!dbAvailable) return;
    let publishing: Promise<Response> | undefined;
    await db.transaction(async (tx) => {
      // Reads go on, so the publish has seen the page and waits to write its record.
      await tx.execute(sql`lock table published_pages in share mode`);
      publishing = publishRoot();
      await vi.waitFor(async () => {
        // It holds this page while it writes. Who waits for the table says nothing: other test files write to it too.
        const free = await db.select({ id: pages.id }).from(pages).where(eq(pages.id, w.root)).for('update', { skipLocked: true });
        expect(free).toEqual([]);
      }, { timeout: 5000 });
      trashing = trashOne(w.root, true);
      await new Promise((resolve) => setTimeout(resolve, 300));
    });
    expect((await publishing)?.status).toBe(200);
    await nothingLeft();
  });

  it.each(['beforePut', 'onPut'] as const)('leaves nothing public when the page goes to the trash meanwhile (%s)', async (moment) => {
    if (!dbAvailable) return;
    await db.update(drives).set({ homePageId: w.root }).where(eq(drives.id, w.drive));
    bucket[moment] = async () => { bucket[moment] = null; await trashMeanwhile(w.root); };
    expect((await publishRoot()).status).toBe(200);
    await nothingLeft();
  });

  it('leaves nothing public when the page goes to the trash and the publish then fails', async () => {
    if (!dbAvailable) return;
    await db.update(drives).set({ homePageId: w.root }).where(eq(drives.id, w.drive));
    let puts = 0;
    bucket.beforePut = async () => {
      puts += 1;
      if (puts === 1) await trashMeanwhile(w.root);
      if (puts === 2) throw new Error('storage is down');
    };
    expect((await publishRoot()).status).toBe(500);
    expect(puts).toBe(2);
    await nothingLeft();
  });

  it.each([1, 2])('does not call a page published whose first publish fails (upload %i)', async (failing) => {
    if (!dbAvailable) return;
    await db.update(drives).set({ homePageId: w.root }).where(eq(drives.id, w.drive));
    let puts = 0;
    bucket.beforePut = async () => {
      puts += 1;
      if (puts === failing) throw new Error('storage is down');
    };
    expect((await publishRoot()).status).toBe(500);
    expect(puts).toBe(failing);
    await nothingLeft();

    bucket.beforePut = null;
    expect((await publishRoot()).status).toBe(200);
    expect(await publishedCount()).toBe(1);
  });

  it('keeps the record of a failed first publish while its file cannot be removed', async () => {
    if (!dbAvailable) return;
    await db.update(drives).set({ homePageId: w.root }).where(eq(drives.id, w.drive));
    let puts = 0;
    bucket.beforePut = async () => {
      puts += 1;
      if (puts === 2) throw new Error('storage is down');
    };
    bucket.failDelete = () => true;
    expect((await publishRoot()).status).toBe(500);
    expect(stored()).toHaveLength(1);
    expect(await publishedCount()).toBe(1);
  });

  it('leaves a live page up when publishing it again fails half way', async () => {
    if (!dbAvailable) return;
    await db.update(drives).set({ homePageId: w.root }).where(eq(drives.id, w.drive));
    await read(await publishRoot());
    const before = stored();
    expect(before).toHaveLength(2);
    let puts = 0;
    bucket.beforePut = async () => {
      puts += 1;
      if (puts === 2) throw new Error('storage is down');
    };
    expect((await publishRoot()).status).toBe(500);
    expect(stored()).toEqual(before);
    expect(await publishedCount()).toBe(1);
  });

  it('does not bring back a page that goes to the trash while the site is published again', async () => {
    if (!dbAvailable) return;
    const second = await page('Second', null, { type: 'DOCUMENT', content: '<p>Text</p>' });
    await read(await publishRoot());
    await read(await publishPage(request('POST', {}), params({ pageId: second })));
    let puts = 0;
    bucket.onPut = async () => {
      puts += 1;
      if (puts === 1) await trashMeanwhile(second);
    };
    await republishDriveCanonical(w.drive);
    await trashing;
    expect(puts).toBeGreaterThan(0);
    expect((await db.select().from(publishedPages).where(eq(publishedPages.driveId, w.drive))).map((row) => row.pageId)).toEqual([w.root]);
    expect(stored()).toHaveLength(1);
  });
});
