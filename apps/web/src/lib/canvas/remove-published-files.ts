import 'server-only';

import { db } from '@pagespace/db/db';
import { and, eq, inArray } from '@pagespace/db/operators';
import { pages } from '@pagespace/db/schema/core';
import { publishedPages } from '@pagespace/db/schema/published-pages';
import { loggers } from '@pagespace/lib/logging/logger-config';
import { notFoundFilesFrom } from '@/lib/canvas/not-found-files';
import { buildSiteFileKey, deletePublishedArtifact, isPublishConfigured } from '@/lib/canvas/published-storage';
import { unpublishPage } from '@/lib/canvas/unpublish-page';

export interface PublishedFilesRemoval {
  /** Pages with a file that could not be removed. They must not be deleted: a later try finds the file through them. */
  failedPageIds: string[];
  /** Drives whose site changed. Call `regeneratePublishedSiteFiles` for each once the pages are deleted. */
  driveIds: string[];
}

/**
 * Remove the public files of pages that are about to be deleted for good, all in the trash: each published page with its copies on
 * custom domains, and each 404.html made from one of the pages.
 *
 * Call it BEFORE the page rows go. `published_pages` cascades from the page, and that row is the only record of
 * where the file is stored.
 *
 * A page restored from the trash since the ids were read keeps its files, checked just before each removal.
 *
 * Never throws for a storage failure: the pages it concerns are in `failedPageIds`, still with what is needed to
 * try again. Pages without public files cost one query.
 */
export async function removePublishedFiles(pageIds: readonly string[]): Promise<PublishedFilesRemoval> {
  if (pageIds.length === 0) return { failedPageIds: [], driveIds: [] };
  const ids = [...pageIds];

  if (!isPublishConfigured()) {
    // No bucket, so there is no file to remove (as for a drive, see purgeDriveSites).
    const dropped = await db.delete(publishedPages).where(inArray(publishedPages.pageId, ids)).returning({ id: publishedPages.id });
    if (dropped.length > 0) {
      loggers.api.warn('Publish records removed with no publish storage configured', { count: dropped.length });
    }
    return { failedPageIds: [], driveIds: [] };
  }

  const failed = new Set<string>();
  const driveIds = new Set<string>();
  const attempt = async (pageId: string, driveId: string, remove: () => Promise<unknown>) => {
    try {
      const [inTrash] = await db.select({ id: pages.id }).from(pages).where(and(eq(pages.id, pageId), eq(pages.isTrashed, true)));
      if (!inTrash) return;
      driveIds.add(driveId);
      await remove();
    } catch (error) {
      failed.add(pageId);
      loggers.api.error('Could not remove the public files of a page being deleted', error as Error, { pageId, driveId });
    }
  };

  const published = await db
    .select({ pageId: publishedPages.pageId, driveId: publishedPages.driveId })
    .from(publishedPages)
    .where(inArray(publishedPages.pageId, ids));
  for (const { pageId, driveId } of published) {
    await attempt(pageId, driveId, () => unpublishPage(pageId, { regenerateSiteFiles: false, requireCustomHosts: true }));
  }

  for (const { pageId, driveId, prefix } of await notFoundFilesFrom(ids)) {
    await attempt(pageId, driveId, () => deletePublishedArtifact(buildSiteFileKey(prefix, '404.html')));
  }

  return { failedPageIds: [...failed], driveIds: [...driveIds] };
}
