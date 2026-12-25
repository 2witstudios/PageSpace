import { db } from '@pagespace/db/db';
import { and, eq, inArray, isNotNull, or } from '@pagespace/db/operators';
import { drives, pages } from '@pagespace/db/schema/core';
import { customDomains } from '@pagespace/db/schema/custom-domains';
import { dataSubjectRequests } from '@pagespace/db/schema/data-subject-requests';
import { publishedPages } from '@pagespace/db/schema/published-pages';
import { drivesClearedInRun } from '../compliance/erasure/cleared-sites';

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

/**
 * A drive about to be deleted still has published pages, or a site that isn't cleared yet. Their records say where the public files are and go with the
 * drive, so the files have to be removed first (`purgeDriveSites` in the web app, which drops the records too).
 */
export class DriveStillPublishedError extends Error {
  constructor(readonly driveIds: string[]) {
    super(`Published sites have to be cleared first in ${driveIds.length} drive(s): ${driveIds.join(', ')}`);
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

/**
 * Refuse until the erasure may delete these drives: nothing is published in them any more, and every one with an
 * address (a subdomain or a custom domain) is recorded as cleared in the request's current run. A site can hold files
 * without a published page, such as its 404 page, and only the drive's address says where they are.
 */
export async function assertErasureSitesCleared(requestId: string, driveIds: readonly string[]): Promise<void> {
  if (driveIds.length === 0) return;
  const publishing = await publishingDrives(driveIds);
  if (publishing.length > 0) throw new DriveStillPublishedError(publishing);

  const ids = [...driveIds];
  const withAddress = await db
    .selectDistinct({ id: drives.id })
    .from(drives)
    .leftJoin(customDomains, eq(customDomains.driveId, drives.id))
    .where(and(inArray(drives.id, ids), or(isNotNull(drives.publishSubdomain), isNotNull(customDomains.id))));
  if (withAddress.length === 0) return;
  const [request] = await db.select({ steps: dataSubjectRequests.stepResults }).from(dataSubjectRequests).where(eq(dataSubjectRequests.id, requestId));
  const cleared = drivesClearedInRun(request?.steps);
  const waiting = withAddress.map((drive) => drive.id).filter((id) => !cleared.has(id));
  if (waiting.length > 0) throw new DriveStillPublishedError(waiting);
}
