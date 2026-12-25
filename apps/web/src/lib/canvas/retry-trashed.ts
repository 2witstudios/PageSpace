import 'server-only';

import { db } from '@pagespace/db/db';
import { and, eq, gte } from '@pagespace/db/operators';
import { pages } from '@pagespace/db/schema/core';
import { publishedPages } from '@pagespace/db/schema/published-pages';
import { regeneratePublishedSiteFiles } from '@/lib/canvas/publish-page';
import { removePublishedFiles } from '@/lib/canvas/remove-published-files';

/**
 * Pages that went to the trash before this are left as they are. `bun run list:unowned-published-files` lists the ones
 * still published, with the date.
 */
export const RETRY_TRASHED_SINCE = new Date('2027-01-01T00:00:00Z');

/** Take pages off the web that went to the trash and are still published, because a file could not be removed then. */
export async function retryTrashedPublished(since: Date = RETRY_TRASHED_SINCE): Promise<{ trashed: number; failed: number }> {
  const rows = await db
    .select({ pageId: publishedPages.pageId })
    .from(publishedPages)
    .innerJoin(pages, eq(pages.id, publishedPages.pageId))
    .where(and(eq(pages.isTrashed, true), gte(pages.trashedAt, since)));
  const removal = await removePublishedFiles(rows.map((row) => row.pageId));
  for (const driveId of removal.driveIds) await regeneratePublishedSiteFiles(driveId);
  return { trashed: rows.length, failed: removal.failedPageIds.length };
}
