// @vitest-environment node
/**
 * Deleting a page or a drive for good removes its public files first, and keeps the page or drive when a file could
 * not be removed — REAL Postgres, the real routes. Only the publish bucket is faked, as a map of keys to bytes.
 *
 * Requires DATABASE_URL → a running Postgres with migrations applied. FAILS LOUDLY when no DB is reachable.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createId } from '@paralleldrive/cuid2';
import { db } from '@pagespace/db/db';
import { eq, inArray } from '@pagespace/db/operators';
import { factories } from '@pagespace/db/test/factories';
import { requireDb } from '@pagespace/db/test/require-db';
import { deleteDrives } from '@pagespace/db/test/cleanup';
import { users } from '@pagespace/db/schema/auth';
import { drives, pages } from '@pagespace/db/schema/core';
import { customDomains } from '@pagespace/db/schema/custom-domains';
import { publishedNotFoundFiles, publishedPages } from '@pagespace/db/schema/published-pages';
import { dataSubjectRequests } from '@pagespace/db/schema/data-subject-requests';
import { driveMembers } from '@pagespace/db/schema/members';
import { organizations } from '@pagespace/db/schema/organizations';
import { userPersonalization } from '@pagespace/db/schema/personalization';

const bucket = vi.hoisted(() => ({ objects: new Map<string, string>(), failDelete: null as null | ((key: string) => boolean), afterClear: null as null | ((prefix: string) => void), configured: true }));
const afterClearing = vi.hoisted(() => ({ run: null as null | (() => Promise<void>) }));
const session = vi.hoisted(() => ({ userId: '' }));

vi.mock('@/lib/canvas/published-storage', () => {
  const twin = (key: string) => key.replace(/^published\//, 'suspended/');
  const remove = (key: string) => {
    if (bucket.failDelete?.(key)) throw new Error('storage is down');
    bucket.objects.delete(key);
  };
  // As in the real module: a site that may not be written to refuses the write.
  const write = async (prefix: string, key: string, body: string) => {
    const { assertPrefixWritable } = await import('@pagespace/lib/organizations/published-visibility');
    await assertPrefixWritable(prefix);
    bucket.objects.set(key, body);
    return { key };
  };
  const copy = async (from: string, to: string) => {
    const body = bucket.objects.get(from);
    if (body === undefined) throw new Error(`no object ${from}`);
    await write(to.split('/')[1], to, body);
  };
  return {
    isPublishConfigured: () => bucket.configured,
    buildPublishedKey: (prefix: string, path: string) => (path ? `published/${prefix}/${path}/index.html` : `published/${prefix}/index.html`),
    buildSiteFileKey: (prefix: string, file: string) => `published/${prefix}/${file}`,
    putPublishedSiteFile: (p: { prefix: string; file: string; body: string }) => write(p.prefix, `published/${p.prefix}/${p.file}`, p.body),
    putPublishedArtifact: (p: { subdomain: string; path: string; html: string }) => write(p.subdomain, `published/${p.subdomain}/${p.path}/index.html`, p.html),
    publishedArtifactExists: async (key: string) => bucket.objects.has(key),
    deletePublishedArtifact: async (key: string) => { remove(key); remove(twin(key)); },
    clearPublishedPrefix: async (prefix: string) => {
      for (const key of [...bucket.objects.keys()]) {
        if (key.startsWith(`published/${prefix}/`) || key.startsWith(`suspended/${prefix}/`)) remove(key);
      }
      bucket.afterClear?.(prefix);
    },
    copyPublishedArtifact: copy,
    copyPublishedSiteFileArtifact: copy,
    createPublishedObjectStoreOrEmpty: () => ({ listKeys: async (prefix: string) => [...bucket.objects.keys()].filter((key) => key.startsWith(prefix)) }),
    createPublishedObjectStore: () => ({}),
    getPublicAssetHost: () => 'cdn.example.com',
    getPublishAssetBaseUrl: () => 'https://cdn.example.com',
  };
});
vi.mock('@/lib/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/auth')>()),
  authenticateRequestWithOptions: async () => ({ userId: session.userId, tokenType: 'session', sessionId: 's', role: 'user', tokenVersion: 0, adminRoleVersion: 0 }),
}));
// The rest of that job moves paused sites, and would run over every drive in the database.
vi.mock('@pagespace/lib/organizations/published-visibility', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@pagespace/lib/organizations/published-visibility')>()),
  reconcileAllPublishedVisibility: async () => [],
}));
// Only this file's pages: other test files keep old pages in the trash of the same database.
vi.mock('@/services/api/page-permanent-delete', async (importOriginal) => {
  const original = await importOriginal<typeof import('@/services/api/page-permanent-delete')>();
  return {
    ...original,
    listExpiredTrashedPageIds: async (olderThan: Date) => {
      const own = await db.select({ id: pages.id }).from(pages).where(inArray(pages.driveId, created.driveIds));
      const ids = new Set(own.map((page) => page.id));
      return (await original.listExpiredTrashedPageIds(olderThan)).filter((id) => ids.has(id));
    },
  };
});
// Pages of other test files are trashed today, so this file's own go to the trash far in the future.
vi.mock('@/lib/canvas/retry-trashed', async (importOriginal) => {
  const original = await importOriginal<typeof import('@/lib/canvas/retry-trashed')>();
  return { retryTrashedPublished: () => original.retryTrashedPublished(new Date('2100-01-01T00:00:00Z')) };
});
// Something that happens between clearing a drive's site and deleting the drive.
vi.mock('@/lib/drives/drive-trash-sites', async (importOriginal) => {
  const original = await importOriginal<typeof import('@/lib/drives/drive-trash-sites')>();
  return { ...original, purgeDriveSites: async (driveId: string) => { await original.purgeDriveSites(driveId); await afterClearing.run?.(); } };
});
const queue = vi.hoisted(() => ({ down: false }));
vi.mock('@/lib/erasure/enqueue', () => ({
  enqueueAccountErasure: async () => {
    if (queue.down) throw new Error('processor down');
    return 'job-1';
  },
}));
vi.mock('@pagespace/lib/services/page-content-store', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@pagespace/lib/services/page-content-store')>()),
  writePageContent: async () => ({ ref: 'test', size: 0 }),
}));
vi.mock('@pagespace/lib/services/page-version-service', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@pagespace/lib/services/page-version-service')>()),
  createPageVersion: async () => undefined,
}));
vi.mock('@/lib/auth/cron-auth', () => ({ validateSignedCronRequest: () => null }));
vi.mock('@/lib/storage/reap-orphaned-files', () => ({ reapOrphanedFiles: async () => ({ dbRecordsDeleted: 0 }) }));
vi.mock('@/lib/drives/drive-avatar-storage', () => ({ mintDriveAvatarToken: async () => null, callDriveAvatarStorage: async () => new Response() }));

import '@/lib/auth';
import { DELETE as deletePage } from '@/app/api/trash/[pageId]/route';
import { GET as purgeTrash } from '@/app/api/cron/purge-trashed-pages/route';
import { DELETE as deleteTrashedDrive } from '@/app/api/trash/drives/[driveId]/route';
import { POST as handleDrive } from '@/app/api/account/handle-drive/route';
import { POST as removeDriveFiles } from '@/app/api/internal/published-files/drive/route';
import { GET as visibilityJob } from '@/app/api/cron/reconcile-published-visibility/route';
import { lodgeAndEnqueueErasure } from '@/lib/erasure/request-erasure';
import { clearSitesForErasure } from '@/lib/erasure/clear-sites';
import { publishCanvasPage, regeneratePublishedSiteFiles } from '@/lib/canvas/publish-page';
import { removePublishedFiles } from '@/lib/canvas/remove-published-files';
import { withSiteLock } from '@/lib/canvas/site-lock';
import { unpublishPage } from '@/lib/canvas/unpublish-page';
import { listExpiredTrashedPageIds, purgeExpiredTrashedPages } from '@/services/api/page-permanent-delete';
import { credentialActor } from '@pagespace/lib/permissions/access-actor';
import { accountRepository } from '@pagespace/lib/repositories/account-repository';
import { dataSubjectRequestRepository } from '@pagespace/lib/repositories/data-subject-request-repository';
import { assertErasureSitesCleared } from '@pagespace/lib/repositories/still-published';
import { purgeDriveSites } from '@/lib/drives/drive-trash-sites';

let dbAvailable = false;
const created = { userIds: [] as string[], driveIds: [] as string[] };
let w: { owner: string; drive: string; site: string; host: string; parent: string; child: string; other: string };

const MONTHS_AGO = new Date(Date.now() - 60 * 24 * 60 * 60 * 1000);
const DAYS_AGO = new Date(Date.now() - 3 * 24 * 60 * 60 * 1000);

async function publish(page: string, drive: string, prefix: string, path: string, hosts: string[] = []) {
  const artifactKey = `published/${prefix}/${path}/index.html`;
  await db.insert(publishedPages).values({ driveId: drive, pageId: page, path, artifactKey });
  for (const at of [prefix, ...hosts]) bucket.objects.set(`published/${at}/${path}/index.html`, path);
}

async function site(owner: string) {
  const prefix = `site-${createId().slice(0, 10)}`;
  const drive = (await factories.createDrive(owner, { publishSubdomain: prefix })).id;
  created.driveIds.push(drive);
  return { drive, prefix };
}

beforeAll(async () => {
  try {
    await db.select({ id: pages.id }).from(pages).limit(1);
    dbAvailable = true;
  } catch (error) {
    requireDb('remove-published-files.integration.test.ts', error);
  }
});

beforeEach(async () => {
  if (!dbAvailable) return;
  bucket.objects.clear();
  bucket.failDelete = null;
  bucket.afterClear = null;
  bucket.configured = true;
  afterClearing.run = null;
  const owner = (await factories.createUser()).id;
  created.userIds.push(owner);
  session.userId = owner;
  const { drive, prefix } = await site(owner);
  const host = `${prefix}.example.com`;
  await db.insert(customDomains).values({ driveId: drive, hostname: host, status: 'active' });
  const trashed = { type: 'CANVAS' as const, isTrashed: true, trashedAt: MONTHS_AGO };
  const parent = (await factories.createPage(drive, { title: 'Parent', ...trashed })).id;
  const child = (await factories.createPage(drive, { title: 'Child', parentId: parent, ...trashed })).id;
  const other = (await factories.createPage(drive, { title: 'Other', type: 'CANVAS' })).id;
  await publish(parent, drive, prefix, 'parent', [host]);
  await publish(child, drive, prefix, 'child', [host]);
  await publish(other, drive, prefix, 'other', [host]);
  w = { owner, drive, site: prefix, host, parent, child, other };
});

afterEach(async () => {
  if (created.driveIds.length) await deleteDrives(inArray(drives.id, created.driveIds.splice(0)));
  if (created.userIds.length) await db.delete(users).where(inArray(users.id, created.userIds.splice(0)));
});

const files = (path: string) => [...bucket.objects.keys()].filter((key) => key.endsWith(`/${path}/index.html`));
const pageRow = async (id: string) => (await db.select().from(pages).where(eq(pages.id, id)))[0];
const publishRow = async (id: string) => (await db.select().from(publishedPages).where(eq(publishedPages.pageId, id)))[0];
const visibilityRun = () => visibilityJob(new Request('http://localhost/api/cron/reconcile-published-visibility'));
const removePage = (id: string) => deletePage(new Request('http://localhost/api/trash', { method: 'DELETE' }), { params: Promise.resolve({ pageId: id }) });
const cron = () => purgeTrash(new Request('http://localhost/api/cron/purge-trashed-pages'));
const deleteDrive = () => handleDrive(new Request('http://localhost/api/account/handle-drive', { method: 'POST', body: JSON.stringify({ driveId: w.drive, action: 'delete' }) }));

describe('deleting a page from the trash', () => {
  it('removes the files of the page and the pages below it, on every address', async () => {
    expect((await removePage(w.parent)).status).toBe(200);

    expect(files('parent')).toEqual([]);
    expect(files('child')).toEqual([]);
    expect(files('other')).toHaveLength(2);
    expect(await pageRow(w.parent)).toBeUndefined();
    expect(await pageRow(w.child)).toBeUndefined();
    expect(bucket.objects.get(`published/${w.site}/sitemap.xml`)).toContain('/other');
    expect(bucket.objects.get(`published/${w.site}/sitemap.xml`)).not.toContain('/parent');
  });

  it('removes the copy kept while the site is paused', async () => {
    bucket.objects.set(`suspended/${w.site}/parent/index.html`, 'parent');
    await removePage(w.parent);
    expect(files('parent')).toEqual([]);
  });

  it.each([
    ['on the drive address', () => `published/${w.site}/child/`],
    ['on a custom domain', () => `published/${w.host}/child/`],
  ])('keeps the pages when a file %s cannot be removed, and finishes when tried again', async (_where, stuck) => {
    bucket.failDelete = (key) => key.startsWith(stuck());
    const refused = await removePage(w.parent);

    expect(refused.status).toBe(503);
    expect((await refused.json()).error).toContain('still in the trash');
    expect(await pageRow(w.parent)).toBeDefined();
    expect(await publishRow(w.child)).toBeDefined();

    bucket.failDelete = null;
    expect((await removePage(w.parent)).status).toBe(200);
    expect(files('child')).toEqual([]);
    expect(await pageRow(w.child)).toBeUndefined();
  });

  it('removes a 404 page made from it, on the drive address and the hosts that share it', async () => {
    await db.update(drives).set({ notFoundPageId: w.parent }).where(eq(drives.id, w.drive));
    for (const at of [w.site, w.host]) bucket.objects.set(`published/${at}/404.html`, 'made from the page');
    await removePage(w.parent);

    expect(bucket.objects.get(`published/${w.site}/404.html`)).not.toBe('made from the page');
    expect(bucket.objects.get(`published/${w.host}/404.html`)).not.toBe('made from the page');
  });

  it('removes a 404 page a custom domain chose itself, and keeps the page when it cannot', async () => {
    await db.update(customDomains).set({ publishNotFoundPageId: w.parent }).where(eq(customDomains.hostname, w.host));
    bucket.objects.set(`published/${w.host}/404.html`, 'made from the page');
    bucket.failDelete = (key) => key === `published/${w.host}/404.html`;
    expect((await removePage(w.parent)).status).toBe(503);
    expect(await pageRow(w.parent)).toBeDefined();

    bucket.failDelete = null;
    expect((await removePage(w.parent)).status).toBe(200);
    expect(bucket.objects.get(`published/${w.host}/404.html`)).not.toBe('made from the page');
  });

  it('removes a 404 page still made from it after another choice, and keeps the page when it cannot', async () => {
    const key = `published/${w.site}/404.html`;
    await db.insert(publishedNotFoundFiles).values({ prefix: w.site, driveId: w.drive, pageId: w.parent });
    bucket.objects.set(key, 'made from the page');
    bucket.failDelete = (deleted) => deleted === key;
    expect((await removePage(w.parent)).status).toBe(503);
    expect(await pageRow(w.parent)).toBeDefined();

    bucket.failDelete = null;
    expect((await removePage(w.parent)).status).toBe(200);
    expect(bucket.objects.get(key)).not.toBe('made from the page');
  });

  it('deletes the page where publishing is not set up', async () => {
    bucket.configured = false;
    expect((await removePage(w.parent)).status).toBe(200);
    expect(await pageRow(w.parent)).toBeUndefined();
  });
});

describe('deleting a page from the trash, with pages below that stay', () => {
  it('keeps a live page below published', async () => {
    await db.update(pages).set({ isTrashed: false, trashedAt: null }).where(eq(pages.id, w.child));
    expect((await removePage(w.parent)).status).toBe(200);
    expect(files('parent')).toEqual([]);
    expect(files('child')).toHaveLength(2);
    expect(await publishRow(w.child)).toBeDefined();
  });

  it('removes no file when a page below may not be deleted', async () => {
    const member = (await factories.createUser()).id;
    created.userIds.push(member);
    await factories.createDriveMember(w.drive, member);
    await factories.createPagePermission(w.parent, member, { canView: true, canEdit: true, canDelete: true });
    await factories.createPagePermission(w.child, member, { canView: true, canEdit: true, canDelete: false });
    session.userId = member;
    expect((await removePage(w.parent)).status).toBe(403);
    expect(files('parent')).toHaveLength(2);
    expect(files('child')).toHaveLength(2);
  });

  it('keeps the pages when one is published again before they go', async () => {
    let again = false;
    bucket.failDelete = (key) => {
      if (key === `published/${w.host}/child/index.html`) again = true;
      return false;
    };
    // Between removing the files and the transaction that deletes the pages.
    const original = db.transaction.bind(db);
    const spy = vi.spyOn(db, 'transaction').mockImplementationOnce(async (run) => {
      expect(again).toBe(true);
      await publish(w.child, w.drive, w.site, 'child');
      return original(run);
    });
    expect((await removePage(w.parent)).status).toBe(503);
    spy.mockRestore();
    expect(await pageRow(w.parent)).toBeDefined();
    expect(await publishRow(w.child)).toBeDefined();
  });
});

describe('unpublishing a page whose record names another address', () => {
  const recordAt = (prefix: string) =>
    db.update(publishedPages).set({ artifactKey: `published/${prefix}/other/index.html` }).where(eq(publishedPages.pageId, w.other));

  it('removes it from the present address and the recorded one', async () => {
    await recordAt('attempted-address');
    bucket.objects.set('published/attempted-address/other/index.html', 'other');
    await unpublishPage(w.other);
    expect(files('other')).toEqual([]);
  });

  it('leaves the recorded file when that address is another drive’s', async () => {
    const next = await site(w.owner);
    await recordAt(next.prefix);
    bucket.objects.set(`published/${next.prefix}/other/index.html`, 'theirs');
    await unpublishPage(w.other);
    expect(files('other')).toEqual([`published/${next.prefix}/other/index.html`]);
    expect(await publishRow(w.other)).toBeUndefined();
  });
});

describe('unpublishing a page', () => {
  it('keeps the record when a copy on a custom domain cannot be removed, so it can be tried again', async () => {
    bucket.failDelete = (key) => key.startsWith(`published/${w.host}/`);
    await expect(unpublishPage(w.other)).rejects.toThrow('storage is down');
    expect(await publishRow(w.other)).toBeDefined();

    bucket.failDelete = null;
    await unpublishPage(w.other);
    expect(files('other')).toEqual([]);
    expect(await publishRow(w.other)).toBeUndefined();
  });
});

describe('pages in the trash that are still published', () => {
  const trashAt = (id: string, date: string) => db.update(pages).set({ isTrashed: true, trashedAt: new Date(date) }).where(eq(pages.id, id));

  it('takes them off the web from the start date on, and leaves earlier ones and live pages', async () => {
    await trashAt(w.parent, '2100-01-01T00:00:00Z');
    await trashAt(w.child, '2099-12-31T23:59:59Z');
    const run = await visibilityRun();

    expect(run.status).toBe(200);
    expect(await run.json()).toMatchObject({ trashed: 1, trashedFailed: 0 });
    expect(files('parent')).toEqual([]);
    expect(await publishRow(w.parent)).toBeUndefined();
    expect(await pageRow(w.parent)).toMatchObject({ isTrashed: true });
    expect(files('child')).toHaveLength(2);
    expect(files('other')).toHaveLength(2);
    expect(bucket.objects.get(`published/${w.site}/sitemap.xml`)).toBeDefined();
  });

  it('answers 500 when a file cannot be removed, and tries again on the next run', async () => {
    await trashAt(w.parent, '2100-01-02T00:00:00Z');
    bucket.failDelete = (key) => key.startsWith(`published/${w.host}/`);
    const run = await visibilityRun();
    expect(run.status).toBe(500);
    expect(await run.json()).toMatchObject({ trashedFailed: 1 });
    expect(await publishRow(w.parent)).toBeDefined();

    bucket.failDelete = null;
    expect((await visibilityRun()).status).toBe(200);
    expect(files('parent')).toEqual([]);
  });
});

describe('emptying old pages from the trash', () => {
  it('leaves a page restored meanwhile published', async () => {
    await db.update(pages).set({ isTrashed: false, trashedAt: null }).where(eq(pages.id, w.child));
    expect(await removePublishedFiles([w.parent, w.child])).toEqual({ failedPageIds: [], driveIds: [w.drive] });
    expect(files('parent')).toEqual([]);
    expect(files('child')).toHaveLength(2);
  });

  it('keeps a memory page below a deleted page, still published', async () => {
    await db.insert(userPersonalization).values({ userId: w.owner, bioPageId: w.child });
    expect((await cron()).status).toBe(200);
    expect(await pageRow(w.parent)).toBeUndefined();
    expect(await pageRow(w.child)).toMatchObject({ parentId: null });
    expect(files('child')).toHaveLength(2);
  });

  it('keeps a page published again after its files were removed', async () => {
    const cutoff = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
    const listed = await listExpiredTrashedPageIds(cutoff);
    await removePublishedFiles(listed);
    await publish(w.child, w.drive, w.site, 'child');
    expect(await purgeExpiredTrashedPages(cutoff, listed)).toBe(1);
    expect(await pageRow(w.child)).toMatchObject({ parentId: null, isTrashed: true });
  });

  it('removes the files of the pages it deletes, and no others', async () => {
    await db.update(pages).set({ trashedAt: DAYS_AGO }).where(eq(pages.id, w.child));
    expect((await cron()).status).toBe(200);

    expect(files('parent')).toEqual([]);
    expect(await pageRow(w.parent)).toBeUndefined();
    expect(files('child')).toHaveLength(2);
    expect(await pageRow(w.child)).toBeDefined();
    expect(files('other')).toHaveLength(2);
  });

  it('keeps only the page whose file cannot be removed, and deletes it on the next run', async () => {
    bucket.failDelete = (key) => key.startsWith(`published/${w.host}/child/`);
    const run = await cron();

    expect(run.status).toBe(500);
    expect(await run.json()).toMatchObject({ success: false, pagesKept: 1 });
    expect(await pageRow(w.parent)).toBeUndefined();
    // Moved up, because the page it was in is gone.
    expect(await pageRow(w.child)).toMatchObject({ parentId: null, isTrashed: true });
    expect(await publishRow(w.child)).toBeDefined();

    bucket.failDelete = null;
    expect((await cron()).status).toBe(200);
    expect(files('child')).toEqual([]);
    expect(await pageRow(w.child)).toBeUndefined();
  });
});

describe('deleting a drive', () => {
  const ownFiles = () => [...bucket.objects.keys()].filter((key) => key.includes(`/${w.site}/`) || key.includes(`/${w.host}/`));

  it('removes its whole site first when an account is being closed', async () => {
    bucket.objects.set(`published/${w.site}/robots.txt`, 'robots');
    expect((await deleteDrive()).status).toBe(200);
    expect(ownFiles()).toEqual([]);
    expect(await db.select().from(drives).where(eq(drives.id, w.drive))).toEqual([]);
  });

  it('keeps the drive when a file cannot be removed', async () => {
    bucket.failDelete = (key) => key.startsWith(`published/${w.host}/`);
    expect((await deleteDrive()).status).toBe(503);
    expect(await db.select().from(drives).where(eq(drives.id, w.drive))).toHaveLength(1);
    expect(await publishRow(w.parent)).toBeDefined();
  });

  it('covers a page stored at an earlier address, but not one that address now serves for another drive', async () => {
    const next = await site(w.owner);
    await db.update(publishedPages).set({ artifactKey: 'published/earlier-address/parent/index.html' }).where(eq(publishedPages.pageId, w.parent));
    await db.update(publishedPages).set({ artifactKey: `published/${next.prefix}/child/index.html` }).where(eq(publishedPages.pageId, w.child));
    bucket.objects.set('published/earlier-address/parent/index.html', 'parent');
    bucket.objects.set(`published/${next.prefix}/child/index.html`, 'theirs');

    await purgeDriveSites(w.drive);
    expect(ownFiles()).toEqual([]);
    expect(bucket.objects.has('published/earlier-address/parent/index.html')).toBe(false);
    expect(bucket.objects.get(`published/${next.prefix}/child/index.html`)).toBe('theirs');
  });

  it('covers a page that lives in the drive but is published on another site', async () => {
    const next = await site(w.owner);
    const moved = (await factories.createPage(w.drive, { title: 'Moved', type: 'CANVAS' })).id;
    await publish(moved, next.drive, next.prefix, 'moved');
    bucket.objects.set(`published/${next.prefix}/kept/index.html`, 'kept');

    await purgeDriveSites(w.drive);
    expect(files('moved')).toEqual([]);
    expect(files('kept')).toHaveLength(1);
  });

  it('clears the site in turn with a publish that is running', async () => {
    let clearing: Promise<void> | undefined;
    await withSiteLock(w.drive, async () => {
      clearing = purgeDriveSites(w.drive);
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(files('other')).toHaveLength(2);
    });
    await clearing;
    expect(files('other')).toEqual([]);
  });

  it.each([
    ['when an account is being closed', () => deleteDrive()],
    ['from the trash', async () => {
      await db.update(drives).set({ isTrashed: true, trashedAt: new Date() }).where(eq(drives.id, w.drive));
      return deleteTrashedDrive(new Request('http://localhost/api/trash/drives', { method: 'DELETE' }), { params: Promise.resolve({ driveId: w.drive }) });
    }],
  ])('keeps the drive when a page is published after the site was cleared, %s', async (_name, remove) => {
    afterClearing.run = () => publish(w.other, w.drive, w.site, 'other');
    expect((await remove()).status).toBe(409);
    expect(await pageRow(w.other)).toBeDefined();
    expect(files('other')).toHaveLength(1);

    afterClearing.run = null;
    expect((await remove()).status).toBe(200);
    expect(files('other')).toEqual([]);
    expect(await db.select().from(drives).where(eq(drives.id, w.drive))).toEqual([]);
  });
});

describe('closing an account', () => {
  const lodge = (forceDelete = false) => lodgeAndEnqueueErasure({
    subjectUserId: w.owner, subjectEmail: 'someone@example.com', stripeCustomerId: null, caller: credentialActor(w.owner, null),
    requestedByType: 'self', forceDelete, subjectAppleLinked: false,
  });
  const job = async () => (await visibilityRun()).status;
  const setStatus = (id: string, status: 'cancelled' | 'blocked' | 'failed') => db.update(dataSubjectRequests).set({ status }).where(eq(dataSubjectRequests.id, id));
  const steps = async (id: string) => (await db.select().from(dataSubjectRequests).where(eq(dataSubjectRequests.id, id)))[0].stepResults ?? [];
  const publishOther = () => publishCanvasPage({ pageId: w.other, driveId: w.drive, actor: credentialActor(w.owner, null) });
  const onSite = () => [...bucket.objects.keys()].filter((key) => key.includes(`/${w.site}/`) || key.includes(`/${w.host}/`));
  const removeDrive = () => accountRepository.deleteDrive(w.drive);
  const join = async () => {
    const member = (await factories.createUser()).id;
    created.userIds.push(member);
    await factories.createDriveMember(w.drive, w.owner, { role: 'OWNER' });
    await factories.createDriveMember(w.drive, member);
  };

  afterEach(() => db.delete(dataSubjectRequests).where(inArray(dataSubjectRequests.userId, [w.owner])));

  it('clears the site when the request is lodged, and needs nothing from the processor', async () => {
    vi.stubEnv('WEB_APP_INTERNAL_URL', '');
    vi.stubEnv('SERVICE_API_SECRET', '');
    const { requestId } = await lodge();
    expect(onSite()).toEqual([]);
    expect(await steps(requestId)).toContainEqual(expect.objectContaining({ step: 'published-sites', status: 'ok' }));

    await removeDrive();
    await accountRepository.deleteUser(w.owner);
    expect(await pageRow(w.other)).toBeUndefined();
    vi.unstubAllEnvs();
  });

  it('leaves the site up when the request cannot be queued, also at the next run of the job', async () => {
    queue.down = true;
    try {
      await expect(lodge()).rejects.toThrow('processor down');
    } finally {
      queue.down = false;
    }
    expect(files('other')).toHaveLength(2);
    expect(await job()).toBe(200);
    expect(files('other')).toHaveLength(2);
    await publishOther();
  });

  it('keeps the drive and the account while a page is published, until the next run of the job', async () => {
    await lodge();
    await publish(w.other, w.drive, w.site, 'other');
    await expect(removeDrive()).rejects.toMatchObject({ name: 'DriveStillPublishedError' });
    await expect(accountRepository.deleteUser(w.owner)).rejects.toMatchObject({ name: 'DriveStillPublishedError' });

    expect(await job()).toBe(200);
    expect(onSite()).toEqual([]);
    await removeDrive();
  });

  it('covers a drive made after the request, and a request lodged before', async () => {
    await db.insert(dataSubjectRequests).values({ userId: w.owner, subjectEmail: 'someone@example.com', status: 'queued', slaDeadline: new Date() });
    const later = await site(w.owner);
    const page = (await factories.createPage(later.drive, { title: 'Later', type: 'CANVAS' })).id;
    await publish(page, later.drive, later.prefix, 'later');

    expect(await job()).toBe(200);
    expect(onSite()).toEqual([]);
    expect(files('later')).toEqual([]);
  });

  it('lodges the request also when a file cannot be removed; the job finishes', async () => {
    bucket.failDelete = (key) => key.startsWith(`published/${w.host}/`);
    const { requestId } = await lodge();
    expect(await steps(requestId)).toContainEqual(expect.objectContaining({ step: 'published-sites', status: 'failed' }));
    await expect(removeDrive()).rejects.toMatchObject({ name: 'DriveStillPublishedError' });
    expect(await job()).toBe(500);

    bucket.failDelete = null;
    expect(await job()).toBe(200);
    expect(onSite()).toEqual([]);
    await removeDrive();
  });

  it('leaves the site up when a drive has other members, unless an admin decided', async () => {
    await join();
    expect(await clearSitesForErasure(w.owner, { forceDelete: false })).toMatchObject({ status: 'skipped' });
    expect(files('other')).toHaveLength(2);
    expect(await clearSitesForErasure(w.owner, { forceDelete: true })).toMatchObject({ status: 'ok' });
    expect(onSite()).toEqual([]);
  });

  it('leaves the site up for the owner of an organization', async () => {
    await db.insert(organizations).values({ name: 'Org', slug: `org-${createId()}`, ownerId: w.owner });
    expect(await clearSitesForErasure(w.owner, { forceDelete: true })).toMatchObject({ status: 'skipped' });
    expect(files('other')).toHaveLength(2);
    await db.delete(organizations).where(eq(organizations.ownerId, w.owner));
  });

  it('refuses to publish and writes no site file meanwhile; after a cancellation pages can be published again', async () => {
    const { requestId } = await lodge();
    await expect(publishOther()).rejects.toMatchObject({ statusCode: 403, message: expect.stringContaining('deleting their account') });
    await regeneratePublishedSiteFiles(w.drive);
    expect(onSite()).toEqual([]);

    await setStatus(requestId, 'cancelled');
    expect(await publishRow(w.other)).toBeUndefined();
    await publishOther();
    expect(files('other').length).toBeGreaterThan(0);
  });

  it('lets others publish while the request waits for an admin', async () => {
    const { requestId } = await lodge();
    await setStatus(requestId, 'blocked');
    await publishOther();
    expect(files('other').length).toBeGreaterThan(0);
  });

  const failedHoursAgo = (hours: number) => db.insert(dataSubjectRequests).values({
    userId: w.owner, subjectEmail: 'someone@example.com', status: 'failed', slaDeadline: new Date(), startedAt: new Date(Date.now() - hours * 60 * 60 * 1000),
  });

  it('clears the site between two attempts of a request', async () => {
    await failedHoursAgo(1);
    await expect(publishOther()).rejects.toMatchObject({ statusCode: 403 });
    expect(await job()).toBe(200);
    expect(onSite()).toEqual([]);
    await removeDrive();
  });

  it('leaves the site alone once a request is not retried any more, until a new attempt starts', async () => {
    await failedHoursAgo(48);
    const run = await visibilityRun();
    expect(run.status).toBe(200);
    expect((await run.json()).erasuresGivenUp).toBeGreaterThanOrEqual(1);
    expect(files('other')).toHaveLength(2);
    await publishOther();

    await db.update(dataSubjectRequests).set({ status: 'in_progress', startedAt: new Date() }).where(eq(dataSubjectRequests.userId, w.owner));
    expect(await job()).toBe(200);
    expect(onSite()).toEqual([]);
  });

  it('keeps a drive someone joined while its files were being removed', async () => {
    const result = await accountRepository.checkAndDeleteSoloDrives(w.owner, async (driveId) => {
      await purgeDriveSites(driveId);
      await join();
    });
    expect(result.multiMemberDriveNames).toHaveLength(1);
    expect(await db.select().from(driveMembers).where(eq(driveMembers.driveId, w.drive))).toHaveLength(2);

    await db.delete(driveMembers).where(eq(driveMembers.driveId, w.drive));
    expect(await accountRepository.checkAndDeleteSoloDrives(w.owner, purgeDriveSites)).toEqual({ multiMemberDriveNames: [] });
    expect(await db.select().from(drives).where(eq(drives.id, w.drive))).toEqual([]);
  });

  describe('what the worker waits for', () => {
    const mayDelete = (id: string, ids = [w.drive]) => assertErasureSitesCleared(id, ids);
    const waits = { name: 'DriveStillPublishedError' };
    const notFoundPage = () => `published/${w.site}/404.html`;
    /** The worker got the job before the site was cleared. */
    const queued = async () => {
      const id = createId();
      await db.insert(dataSubjectRequests).values({ id, userId: w.owner, subjectEmail: 'someone@example.com', status: 'queued', slaDeadline: new Date() });
      return id;
    };
    const only404 = async () => {
      await db.delete(publishedPages).where(eq(publishedPages.driveId, w.drive));
      bucket.objects.clear();
      bucket.objects.set(notFoundPage(), 'chosen page');
    };

    it('the clearing of a site that has a 404 page and no published page', async () => {
      await only404();
      const id = await queued();
      await expect(mayDelete(id)).rejects.toMatchObject(waits);

      expect(await job()).toBe(200);
      expect(onSite()).toEqual([]);
      await mayDelete(id);
      await removeDrive();
    });

    it('nothing more once the request is lodged and its sites are cleared', async () => {
      await only404();
      const { requestId } = await lodge();
      expect(onSite()).toEqual([]);
      await mayDelete(requestId);
    });

    it('every drive: one that could not be cleared holds them all', async () => {
      await only404();
      const second = await site(w.owner);
      bucket.failDelete = (key) => key === notFoundPage();
      const { requestId } = await lodge();
      await mayDelete(requestId, [second.drive]);
      await expect(mayDelete(requestId, [second.drive, w.drive])).rejects.toMatchObject({ ...waits, driveIds: [w.drive] });
      expect(await job()).toBe(500);
      await expect(mayDelete(requestId, [second.drive, w.drive])).rejects.toMatchObject(waits);

      bucket.failDelete = null;
      expect(await job()).toBe(200);
      await mayDelete(requestId, [second.drive, w.drive]);
    });

    it('nothing for a drive without an address, but for one with only a custom domain', async () => {
      const id = await queued();
      await db.delete(publishedPages).where(eq(publishedPages.driveId, w.drive));
      await db.update(drives).set({ publishSubdomain: null }).where(eq(drives.id, w.drive));
      await expect(mayDelete(id)).rejects.toMatchObject(waits);
      await db.delete(customDomains).where(eq(customDomains.driveId, w.drive));
      await mayDelete(id);
    });

    it('nothing where publishing is not set up', async () => {
      bucket.configured = false;
      const { requestId } = await lodge();
      await mayDelete(requestId);
    });

    it('a clearing after the request was queued again, since the site could be written to while it was blocked', async () => {
      const { requestId } = await lodge();
      await mayDelete(requestId);
      await setStatus(requestId, 'blocked');
      await regeneratePublishedSiteFiles(w.drive);
      expect(onSite()).not.toEqual([]);

      expect(await dataSubjectRequestRepository.reopenErasure(requestId, { grantForceDelete: true, admin: 'admin', legalBasis: 'test' })).toEqual({ forceDelete: true });
      await dataSubjectRequestRepository.markQueued(requestId, 'job-2');
      await expect(mayDelete(requestId)).rejects.toMatchObject(waits);
      // A clearing that began before it was blocked and ends only now.
      await dataSubjectRequestRepository.appendStepResult(requestId, { step: 'published-sites', status: 'ok', run: 0, clearedDrives: [w.drive], at: new Date().toISOString() });
      await expect(mayDelete(requestId)).rejects.toMatchObject(waits);

      expect(await job()).toBe(200);
      expect(onSite()).toEqual([]);
      await mayDelete(requestId);
    });

    it('a new clearing when an attempt comes later than the 24 hours, and none between two attempts', async () => {
      const { requestId } = await lodge();
      const failedAgo = (hours: number) => db.update(dataSubjectRequests).set({ status: 'failed', startedAt: new Date(Date.now() - hours * 60 * 60 * 1000) }).where(eq(dataSubjectRequests.id, requestId));
      await failedAgo(23);
      expect(await dataSubjectRequestRepository.claimErasure(requestId, w.owner, 'job-1')).toBe(true);
      await mayDelete(requestId);

      await failedAgo(25);
      expect(await dataSubjectRequestRepository.claimErasure(requestId, w.owner, 'job-1')).toBe(true);
      await expect(mayDelete(requestId)).rejects.toMatchObject(waits);
      expect(await job()).toBe(200);
      await mayDelete(requestId);
    });

    it.each(['blocked', 'failed'] as const)('a new clearing when a second job claims a request that was not under way: %s', async (status) => {
      const { requestId } = await lodge();
      await mayDelete(requestId);
      // Failed without ever starting: queueing it seemed to fail, and the job came all the same.
      await setStatus(requestId, status);
      await regeneratePublishedSiteFiles(w.drive);
      expect(onSite()).not.toEqual([]);

      expect(await dataSubjectRequestRepository.claimErasure(requestId, w.owner, 'job-1')).toBe(true);
      await expect(mayDelete(requestId)).rejects.toMatchObject(waits);
      expect(await job()).toBe(200);
      expect(onSite()).toEqual([]);
      await mayDelete(requestId);
    });

    it('the clearing of a drive that got its address after the first one', async () => {
      const { requestId } = await lodge();
      const later = await site(w.owner);
      await expect(mayDelete(requestId, [w.drive, later.drive])).rejects.toMatchObject({ ...waits, driveIds: [later.drive] });
      expect(await job()).toBe(200);
      await mayDelete(requestId, [w.drive, later.drive]);
    });

    it.each(['published', 'suspended'])('a clearing after which nothing is left: a file that came back under %s/', async (root) => {
      const back = `${root}/${w.site}/late/index.html`;
      bucket.afterClear = (prefix) => { if (prefix === w.site) bucket.objects.set(back, 'came back'); };
      const { requestId } = await lodge();
      expect(await steps(requestId)).toContainEqual(expect.objectContaining({ step: 'published-sites', status: 'failed', clearedDrives: [] }));
      await expect(mayDelete(requestId)).rejects.toMatchObject(waits);

      bucket.afterClear = null;
      expect(await job()).toBe(200);
      expect(bucket.objects.has(back)).toBe(false);
      await mayDelete(requestId);
    });

    it('a record made once, however often the job runs', async () => {
      const id = await queued();
      expect([await job(), await job(), await job()]).toEqual([200, 200, 200]);
      expect((await steps(id)).filter((step) => step.step === 'published-sites')).toHaveLength(1);
    });
  });

  it('drops the records where publishing is not set up', async () => {
    bucket.configured = false;
    await lodge();
    await removeDrive();
  });
});

describe('POST /api/internal/published-files/drive', () => {
  const call = (userId: string, secret = 'test-secret') => {
    vi.stubEnv('SERVICE_API_SECRET', 'test-secret');
    return removeDriveFiles(new Request('http://localhost/api/internal/published-files/drive', {
      method: 'POST',
      headers: { 'x-service-secret': secret, 'x-service-user-id': userId },
      body: JSON.stringify({ driveId: w.drive }),
    }));
  };
  afterEach(() => vi.unstubAllEnvs());

  it('removes the files for an admin', async () => {
    const admin = (await factories.createUser({ role: 'admin' })).id;
    created.userIds.push(admin);
    expect((await call(admin)).status).toBe(200);
    expect(files('parent')).toEqual([]);
  });

  it('refuses a wrong secret and anyone else, removing nothing', async () => {
    const someone = (await factories.createUser()).id;
    created.userIds.push(someone);
    expect((await call(someone, 'wrong')).status).toBe(403);
    expect((await call(someone)).status).toBe(403);
    expect((await call(w.owner)).status).toBe(403);
    expect(files('parent')).toHaveLength(2);
  });

  it('does not answer success when a file is left', async () => {
    const admin = (await factories.createUser({ role: 'admin' })).id;
    created.userIds.push(admin);
    bucket.failDelete = () => true;
    expect((await call(admin)).status).toBe(502);
  });
});
