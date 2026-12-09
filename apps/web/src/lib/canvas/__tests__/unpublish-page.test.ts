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

vi.mock('@pagespace/db/db', () => ({
  db: {
    query: {
      publishedPages: { findFirst: findPublished },
      drives: { findFirst: findDrive },
      pages: { findFirst: findPage },
    },
    delete: vi.fn(() => ({ where: deleteWhere })),
  },
}));
vi.mock('@pagespace/db/operators', () => ({ eq: vi.fn((a: unknown, b: unknown) => [a, b]) }));
vi.mock('@pagespace/db/schema/core', () => ({ drives: { id: 'drives.id' }, pages: { id: 'pages.id' } }));
vi.mock('@pagespace/db/schema/published-pages', () => ({ publishedPages: { pageId: 'pp.pageId' } }));

const deletePublishedArtifact = vi.hoisted(() => vi.fn(async (_key: string) => undefined));
vi.mock('@/lib/canvas/published-storage', () => ({ deletePublishedArtifact }));

const deletePageFromCustomHosts = vi.hoisted(() => vi.fn(async (_p: { isHomePage: boolean }) => undefined));
vi.mock('@/lib/canvas/custom-domain-mirror', () => ({ deletePageFromCustomHosts }));

const clearPublishedHomeRoot = vi.hoisted(() => vi.fn(async (_driveId: string) => undefined));
const regeneratePublishedSiteFiles = vi.hoisted(() => vi.fn(async (_driveId: string) => undefined));
vi.mock('@/lib/canvas/publish-page', () => ({ clearPublishedHomeRoot, regeneratePublishedSiteFiles }));

import { unpublishPage } from '../unpublish-page';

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
