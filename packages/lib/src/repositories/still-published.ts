import { db } from '@pagespace/db/db';
import { eq, inArray, or } from '@pagespace/db/operators';
import { drives, pages } from '@pagespace/db/schema/core';
import { publishedPages } from '@pagespace/db/schema/published-pages';

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

/**
 * A drive about to be deleted still has published pages. Their records say where the public files are and go with the
 * drive, so the files have to be removed first (`purgeDriveSites` in the web app, which drops the records too).
 */
export class DriveStillPublishedError extends Error {
  constructor(readonly driveIds: string[]) {
    super(`Published pages have to be taken down first in ${driveIds.length} drive(s): ${driveIds.join(', ')}`);
    this.name = 'DriveStillPublishedError';
  }
}

/** The drives among these with a published page: published on the drive's site, or living in the drive. */
export async function publishingDrives(driveIds: readonly string[], executor: typeof db | Tx = db): Promise<string[]> {
  if (driveIds.length === 0) return [];
  const ids = [...driveIds];
  const rows = await executor
    .select({ site: publishedPages.driveId, home: pages.driveId })
    .from(publishedPages)
    .innerJoin(pages, eq(pages.id, publishedPages.pageId))
    .where(or(inArray(publishedPages.driveId, ids), inArray(pages.driveId, ids)));
  const found = new Set(rows.flatMap((row) => [row.site, row.home]));
  return ids.filter((id) => found.has(id));
}

/** Lock drives about to be deleted, so nothing can be published in them any more, and refuse if something still is. */
export async function lockUnpublishedDrives(tx: Tx, driveIds: readonly string[]): Promise<void> {
  if (driveIds.length === 0) return;
  await tx.select({ id: drives.id }).from(drives).where(inArray(drives.id, [...driveIds])).orderBy(drives.id).for('update');
  const publishing = await publishingDrives(driveIds, tx);
  if (publishing.length > 0) throw new DriveStillPublishedError(publishing);
}
