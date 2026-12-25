import 'server-only';

import { db } from '@pagespace/db/db';
import { and, eq, inArray, sql } from '@pagespace/db/operators';
import { pages } from '@pagespace/db/schema/core';
import { publishedPages } from '@pagespace/db/schema/published-pages';
import { loggers } from '@pagespace/lib/logging/logger-config';
import {
  deleteDriveTrashHold,
  isDriveSiteHeld,
  listDrivePublishPrefixes,
  listOutlyingPublishedFiles,
  parkDriveSites,
  releaseDriveHold,
} from '@pagespace/lib/organizations/published-visibility';
import { clearPublishedPrefix, createPublishedObjectStoreOrEmpty, deletePublishedArtifact, isPublishConfigured } from '@/lib/canvas/published-storage';
import { unpublishPage } from '@/lib/canvas/unpublish-page';

/**
 * What trashing, restoring and permanently deleting a drive do to its published sites.
 *
 * The edge serves `published/<prefix>/` straight from the public bucket and never reads the database, so flagging
 * a drive as trashed cannot take its site down. Trashing places a `drive_trash` site hold instead: every prefix the
 * drive publishes under — its `<sub>.pagespace.site` and each custom domain host — is moved to the private
 * `suspended/` twin, and while the hold exists every publish write into those prefixes is refused and the
 * reconcile sweep re-parks anything that reappears. Nothing is deleted, so restoring the drive lifts the hold and
 * the site comes back exactly as it was (unless a takedown case or a suspension still holds it). Permanent delete
 * clears both copies for good.
 */

const HOLDER = { driveTrash: true } as const;

export type RestoreSitesOutcome =
  /** The trash hold was the last: the sites are public again. */
  | { status: 'restored' }
  /** The trash hold is gone, but a takedown case or a suspension still holds the drive offline. */
  | { status: 'still_held'; remainingHolds: number }
  /** The drive had no trash hold (nothing was published, or it was trashed before trash holds existed). */
  | { status: 'no_trash_hold' }
  /** The move back failed; the hold stays and the reconcile sweep retries. */
  | { status: 'failed'; error: string };

export type TrashSitesOutcome =
  /** Every object is off the public bucket. */
  | { status: 'parked' }
  /** The hold is in place, so writes are refused, but the move failed part-way; the reconcile sweep finishes it. */
  | { status: 'hold_placed'; error: string };

/**
 * Take a drive's published sites offline because it is being trashed. Call BEFORE flagging the drive as trashed.
 *
 * Throws only when the hold could not be placed at all, so the caller can refuse the trash rather than leave a
 * trashed drive still served. Once the hold row exists the site can only get more hidden, never less, so a storage
 * failure after that is logged and reported, not thrown.
 */
export async function takeTrashedDriveSitesOffline(driveId: string, actorUserId: string | null): Promise<TrashSitesOutcome> {
  try {
    await parkDriveSites({ driveId, holder: HOLDER, createdBy: actorUserId }, createPublishedObjectStoreOrEmpty());
    return { status: 'parked' };
  } catch (error) {
    if (!(await isDriveSiteHeld(driveId))) throw error;
    const message = error instanceof Error ? error.message : String(error);
    loggers.api.error('Trashed drive held but its sites were not fully parked; the reconcile sweep will finish', error as Error, { driveId });
    return { status: 'hold_placed', error: message };
  }
}

/**
 * Lift the trash hold because the drive has been restored. Call AFTER clearing the drive's trashed flag: the
 * reconcile sweep re-checks the flag under the drive's hold lock, so with the flag already clear it can never
 * re-hold the drive behind this release.
 *
 * Never throws: a failed move leaves the hold (and the site offline), it is logged, and the reconcile sweep lifts
 * it on a later tick, so the restore itself still succeeds. The site comes back only when no other hold remains;
 * a drive a takedown case or a suspension also holds stays offline.
 */
export async function bringRestoredDriveSitesBack(driveId: string): Promise<RestoreSitesOutcome> {
  try {
    const outcome = await releaseDriveHold({ driveId, holder: HOLDER }, createPublishedObjectStoreOrEmpty());
    if (!outcome.released) return { status: 'no_trash_hold' };
    return outcome.remainingHolds === 0 ? { status: 'restored' } : { status: 'still_held', remainingHolds: outcome.remainingHolds };
  } catch (error) {
    loggers.api.error('Restored drive is still held: its sites could not be brought back; the reconcile sweep will retry', error as Error, { driveId });
    return { status: 'failed', error: error instanceof Error ? error.message : String(error) };
  }
}

/**
 * Delete every published and parked object of a drive, because the drive is being deleted for good. Call while the
 * drive's rows still exist (its subdomain and custom domains name the prefixes), and drop its trash hold with
 * `deleteDriveTrashHold` in the same transaction that deletes the drive. Throws on a storage failure so the delete is
 * refused and can be retried, rather than leaving a parked copy that the reconcile sweep would restore onto
 * whichever drive next claims the subdomain or domain.
 *
 * Covers the drive's published pages stored elsewhere too: at an earlier address, or on another drive's site.
 *
 * Once the files are gone, so are the drive's `published_pages` records: a record means there are files. A page
 * published again meanwhile keeps its record, and this throws.
 */
export async function purgeDriveSites(driveId: string): Promise<void> {
  // As text: a JS date would drop the microseconds.
  const version = sql<string>`${publishedPages.id} || ' ' || ${publishedPages.updatedAt}::text`;
  const before = await db.select({ version }).from(publishedPages).where(eq(publishedPages.driveId, driveId));

  if (isPublishConfigured()) {
    for (const file of await listOutlyingPublishedFiles(driveId)) {
      if (file.onOtherDriveSite) await unpublishPage(file.pageId, { requireCustomHosts: true });
      else await deletePublishedArtifact(file.artifactKey);
    }
    for (const prefix of await listDrivePublishPrefixes(driveId)) {
      await clearPublishedPrefix(prefix);
    }
  } else {
    // No bucket, so no files: a page of this drive published on another drive's site has only its record.
    const own = db.select({ id: pages.id }).from(pages).where(eq(pages.driveId, driveId));
    await db.delete(publishedPages).where(inArray(publishedPages.pageId, own));
  }

  if (before.length > 0) {
    await db.delete(publishedPages).where(and(eq(publishedPages.driveId, driveId), inArray(version, before.map((row) => row.version))));
  }
  const [left] = await db.select({ id: publishedPages.id }).from(publishedPages).where(eq(publishedPages.driveId, driveId)).limit(1);
  if (left) throw new Error('A page of this drive was published while its site was being cleared');
}

// Re-exported so the permanent-delete route takes everything about a drive's sites from this one module.
export { deleteDriveTrashHold };
