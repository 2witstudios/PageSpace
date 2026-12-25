/**
 * unpublishPage — which root mirrors it clears.
 *
 * The root decision is read from the drive as it stands at unpublish time, so
 * it holds for a normal unpublish, for the cleanup a cross-drive move runs
 * after it has already cleared the source drive's homePageId, and for a later
 * retry of that cleanup through the ordinary unpublish route.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';

const findPublished = vi.hoisted(() => vi.fn());
const findDrive = vi.hoisted(() => vi.fn());
const findPage = vi.hoisted(() => vi.fn());
const deleteWhere = vi.hoisted(() => vi.fn(async () => undefined));
// unpublishStrandedPage's locked reads: each `tx.select(...)...for('update')`
// resolves to the next queued result (page row first, then publish row).
const lockedSelects = vi.hoisted(() => [] as unknown[][]);
const forUpdate = vi.hoisted(() => vi.fn(async (_mode: string) => lockedSelects.shift() ?? []));
const transaction = vi.hoisted(() => vi.fn());

// Taking turns is covered on real Postgres (site-address-change.integration.test.ts).
vi.mock('../site-lock', () => ({ withSiteLock: (_driveId: string, fn: (signal: AbortSignal) => unknown) => fn(new AbortController().signal) }));

vi.mock('@pagespace/db/db', () => ({
  db: {
    query: {
      publishedPages: { findFirst: findPublished },
      drives: { findFirst: findDrive },
      pages: { findFirst: findPage },
    },
    delete: vi.fn(() => ({ where: deleteWhere })),
    transaction,
  },
}));

function makeTx() {
  return {
    select: vi.fn(() => ({ from: vi.fn(() => ({ where: vi.fn(() => ({ for: forUpdate })) })) })),
    query: {
      drives: { findFirst: findDrive },
      pages: { findFirst: findPage },
    },
    delete: vi.fn(() => ({ where: deleteWhere })),
  };
}
vi.mock('@pagespace/db/operators', () => ({ eq: vi.fn((a: unknown, b: unknown) => [a, b]) }));
vi.mock('@pagespace/db/schema/core', () => ({ drives: { id: 'drives.id' }, pages: { id: 'pages.id', driveId: 'pages.driveId' } }));
vi.mock('@pagespace/db/schema/published-pages', () => ({
  publishedPages: { id: 'pp.id', pageId: 'pp.pageId', driveId: 'pp.driveId', path: 'pp.path', artifactKey: 'pp.artifactKey' },
}));

vi.mock('@pagespace/lib/organizations/published-visibility', () => ({ resolvePrefixOwner: async () => null }));

const deletePublishedArtifact = vi.hoisted(() => vi.fn(async (_key: string) => undefined));
vi.mock('@/lib/canvas/published-storage', () => ({ deletePublishedArtifact, buildPublishedKey: vi.fn() }));

const deletePageFromCustomHosts = vi.hoisted(() => vi.fn(async (_p: { isHomePage: boolean }) => undefined));
vi.mock('@/lib/canvas/custom-domain-mirror', () => ({ deletePageFromCustomHosts }));

const clearPublishedHomeRoot = vi.hoisted(() => vi.fn(async (_driveId: string) => undefined));
const regeneratePublishedSiteFiles = vi.hoisted(() => vi.fn(async (_driveId: string) => undefined));
// The first takes the site lock, the second is for a caller that holds it.
vi.mock('@/lib/canvas/publish-page', () => ({ clearPublishedHomeRoot, regeneratePublishedSiteFiles, regenerateSiteFilesInTurn: regeneratePublishedSiteFiles }));

import { unpublishPage, unpublishStrandedPage } from '../unpublish-page';

const ROW = { id: 'row-1', artifactKey: 'published/acme/p', driveId: 'drive-a', path: 'p' };

describe('unpublishPage', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    findPublished.mockResolvedValue(ROW);
    findPage.mockResolvedValue({ driveId: 'drive-a' });
  });

  it('is a no-op when the page is not published', async () => {
    findPublished.mockResolvedValue(undefined);

    await expect(unpublishPage('page-1')).resolves.toEqual({ unpublished: false });
    expect(deletePublishedArtifact).not.toHaveBeenCalled();
  });

  it('clears the root when the page is the drive home page', async () => {
    findDrive.mockResolvedValue({ homePageId: 'page-1' });

    await unpublishPage('page-1');

    expect(clearPublishedHomeRoot).toHaveBeenCalledWith('drive-a');
    expect(deletePageFromCustomHosts).toHaveBeenCalledWith(expect.objectContaining({ isHomePage: true }));
  });

  it('leaves the root alone for a page that is not the home page', async () => {
    findDrive.mockResolvedValue({ homePageId: 'other-page' });

    await unpublishPage('page-1');

    expect(clearPublishedHomeRoot).not.toHaveBeenCalled();
    expect(deletePageFromCustomHosts).toHaveBeenCalledWith(expect.objectContaining({ isHomePage: false }));
  });

  it('leaves the root alone for a page still in a drive that has no home page', async () => {
    findDrive.mockResolvedValue({ homePageId: null });

    await unpublishPage('page-1');

    expect(clearPublishedHomeRoot).not.toHaveBeenCalled();
  });

  it('clears the root for a page that left a drive with no home page (moved-out home page, or a retry of its cleanup)', async () => {
    findDrive.mockResolvedValue({ homePageId: null });
    findPage.mockResolvedValue({ driveId: 'drive-b' });

    await unpublishPage('page-1');

    expect(clearPublishedHomeRoot).toHaveBeenCalledWith('drive-a');
    expect(deletePageFromCustomHosts).toHaveBeenCalledWith(expect.objectContaining({ isHomePage: true }));
  });

  it('keeps the root of a replacement home page set after the page left', async () => {
    findDrive.mockResolvedValue({ homePageId: 'replacement' });
    findPage.mockResolvedValue({ driveId: 'drive-b' });

    await unpublishPage('page-1');

    expect(clearPublishedHomeRoot).not.toHaveBeenCalled();
    expect(deletePageFromCustomHosts).toHaveBeenCalledWith(expect.objectContaining({ isHomePage: false }));
  });

  it('rebuilds site files by default and skips it when asked', async () => {
    findDrive.mockResolvedValue({ homePageId: null });

    await unpublishPage('page-1');
    expect(regeneratePublishedSiteFiles).toHaveBeenCalledWith('drive-a');

    regeneratePublishedSiteFiles.mockClear();
    await unpublishPage('page-1', { regenerateSiteFiles: false });
    expect(regeneratePublishedSiteFiles).not.toHaveBeenCalled();
  });

  it('keeps the row when storage fails, so the unpublish can be retried', async () => {
    findDrive.mockResolvedValue({ homePageId: null });
    deletePublishedArtifact.mockRejectedValueOnce(new Error('storage down'));

    await expect(unpublishPage('page-1')).rejects.toThrow('storage down');
    expect(deleteWhere).not.toHaveBeenCalled();
  });
});

describe('unpublishStrandedPage', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    lockedSelects.length = 0;
    transaction.mockImplementation(async (fn: (tx: ReturnType<typeof makeTx>) => unknown) => fn(makeTx()));
    findDrive.mockResolvedValue({ homePageId: null });
  });

  it('given a publish still on a drive the page has left, should take it down under the row locks', async () => {
    lockedSelects.push([{ driveId: 'drive-b' }], [ROW]);
    findPage.mockResolvedValue({ driveId: 'drive-b' });

    const result = await unpublishStrandedPage('page-1', { regenerateSiteFiles: false });

    expect(result).toEqual({ unpublished: true, driveId: 'drive-a', path: 'p' });
    expect(forUpdate).toHaveBeenCalledTimes(2);
    expect(forUpdate).toHaveBeenCalledWith('update');
    expect(deletePublishedArtifact).toHaveBeenCalledWith('published/acme/p');
    expect(clearPublishedHomeRoot).toHaveBeenCalledWith('drive-a');
    expect(deleteWhere).toHaveBeenCalled();
  });

  it('given the page moved back into its published drive before the lock, should keep the publish', async () => {
    lockedSelects.push([{ driveId: 'drive-a' }], [ROW]);

    await expect(unpublishStrandedPage('page-1')).resolves.toEqual({ unpublished: false });
    expect(deletePublishedArtifact).not.toHaveBeenCalled();
    expect(deleteWhere).not.toHaveBeenCalled();
    expect(regeneratePublishedSiteFiles).not.toHaveBeenCalled();
  });

  it('given the publish is already gone, should do nothing', async () => {
    lockedSelects.push([{ driveId: 'drive-b' }], []);

    await expect(unpublishStrandedPage('page-1')).resolves.toEqual({ unpublished: false });
    expect(deletePublishedArtifact).not.toHaveBeenCalled();
  });

  it('given the page row is gone, should do nothing', async () => {
    lockedSelects.push([]);

    await expect(unpublishStrandedPage('page-1')).resolves.toEqual({ unpublished: false });
    expect(deletePublishedArtifact).not.toHaveBeenCalled();
  });

  it('given storage fails, should keep the row by rolling back', async () => {
    lockedSelects.push([{ driveId: 'drive-b' }], [ROW]);
    deletePublishedArtifact.mockRejectedValueOnce(new Error('storage down'));

    await expect(unpublishStrandedPage('page-1')).rejects.toThrow('storage down');
    expect(deleteWhere).not.toHaveBeenCalled();
  });

  it('should rebuild site files after the takedown by default', async () => {
    lockedSelects.push([{ driveId: 'drive-b' }], [ROW]);

    await unpublishStrandedPage('page-1');

    expect(regeneratePublishedSiteFiles).toHaveBeenCalledWith('drive-a');
  });
});
