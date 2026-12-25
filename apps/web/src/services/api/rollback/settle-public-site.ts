/**
 * What the direct routes do on the public site, for the changes an undo has committed: pages that went to the trash leave
 * it, a drive that went there takes its site offline and one that came back gets it back, and a page that became private
 * is named when it is still published. An undo or redo never publishes anything new.
 *
 * Decided by how the pages are now, not by what each undo did: one group may trash a page and restore it.
 */
import { db } from '@pagespace/db/db';
import { and, eq, inArray } from '@pagespace/db/operators';
import { drives, pages } from '@pagespace/db/schema/core';
import { activityLogs } from '@pagespace/db/schema/monitoring';
import { loggers } from '@pagespace/lib/logging/logger-config';
import { canPrincipalEditPage, canPrincipalViewPage, type AuthResult } from '@/lib/auth';
import { findStillPublished, unpublishTrashed } from '@/lib/canvas/find-still-published';
import { stillPublishedField, trashedSiteFields } from '@/lib/canvas/still-published';
import { bringRestoredDriveSitesBack, takeTrashedDriveSitesOffline } from '@/lib/drives/drive-trash-sites';
import { touchesDriveTrash, touchesPrivacy } from './close-lost-access';
import { loggedRollbackError } from './shown-error';

export interface PublicSiteAfterUndo {
  trashed: ReturnType<typeof trashedSiteFields>;
  madePrivate: ReturnType<typeof stillPublishedField>;
}

async function settle(activityIds: readonly string[], auth: AuthResult): Promise<PublicSiteAfterUndo> {
  const changes = await db
    .select({
      operation: activityLogs.operation,
      rollbackSourceOperation: activityLogs.rollbackSourceOperation,
      resourceType: activityLogs.resourceType,
      driveId: activityLogs.driveId,
      pageId: activityLogs.pageId,
      previousValues: activityLogs.previousValues,
      newValues: activityLogs.newValues,
    })
    .from(activityLogs)
    .where(and(inArray(activityLogs.id, [...activityIds]), inArray(activityLogs.resourceType, ['page', 'drive'])));

  const ofPages = changes.flatMap((change) => (change.resourceType === 'page' && change.pageId ? [{ ...change, pageId: change.pageId }] : []));
  const changedDriveIds = changes.flatMap(({ resourceType, driveId }) => (resourceType === 'drive' && driveId ? [driveId] : []));
  const changedDrives = changedDriveIds.length === 0 ? [] : await db
    .select({ id: drives.id, isTrashed: drives.isTrashed })
    .from(drives)
    .where(inArray(drives.id, changedDriveIds));
  const trashedDrives = changedDrives.filter((drive) => drive.isTrashed);
  const inTrashedDrives = trashedDrives.length === 0 ? [] : await db
    .select({ id: pages.id })
    .from(pages)
    .where(and(inArray(pages.driveId, trashedDrives.map(({ id }) => id)), eq(pages.isTrashed, true)));

  const access = {
    canView: (id: string) => canPrincipalViewPage(auth, id),
    canEdit: (id: string) => canPrincipalEditPage(auth, id),
  };
  const site = await unpublishTrashed([...new Set([...ofPages.map(({ pageId }) => pageId), ...inTrashedDrives.map(({ id }) => id)])], { ...access, below: false });
  // After its pages: what is offline keeps the files it has, and comes back with them when the drive is restored.
  let siteUnchecked = site.siteUnchecked;
  for (const { id } of trashedDrives) {
    try {
      await takeTrashedDriveSitesOffline(id, auth.userId);
    } catch (error) {
      loggers.api.error('Could not take the site of a drive offline after an undo', { driveId: id, error: loggedRollbackError(error) });
      siteUnchecked = true;
    }
  }

  // Only what was taken offline with the drive. Never throws, and tries again later by itself.
  const mayBeBack = new Set(changes.flatMap((change) => (change.resourceType === 'drive' && change.driveId && touchesDriveTrash(change) ? [change.driveId] : [])));
  for (const { id } of changedDrives.filter((drive) => !drive.isTrashed && mayBeBack.has(drive.id))) await bringRestoredDriveSitesBack(id);

  const privacyChanged = ofPages.filter(touchesPrivacy).map(({ pageId }) => pageId);
  const madePrivate = privacyChanged.length === 0 ? [] : await db
    .select({ id: pages.id })
    .from(pages)
    .where(and(inArray(pages.id, privacyChanged), eq(pages.isPrivate, true), eq(pages.isTrashed, false)));
  // They undid the change of these pages, so they are told even when that closed a page to them.
  const stillPublished = await findStillPublished(madePrivate.map(({ id }) => id), { ...access, canView: async () => true });

  return { trashed: trashedSiteFields({ ...site, siteUnchecked }), madePrivate: stillPublishedField(stillPublished) };
}

/**
 * Call once the undo has committed; spread the result into its answer. Never throws: the undo stands, and
 * `siteUnchecked` says when the site could not be looked at.
 */
export async function settlePublicSite(activityIds: readonly string[], auth: AuthResult): Promise<{ publicSite?: PublicSiteAfterUndo }> {
  if (activityIds.length === 0) return {};
  let publicSite: PublicSiteAfterUndo;
  try {
    publicSite = await settle(activityIds, auth);
  } catch (error) {
    loggers.api.error('Could not look at the public site after an undo', { error: loggedRollbackError(error) });
    publicSite = { trashed: { siteUnchecked: true }, madePrivate: {} };
  }
  return Object.keys({ ...publicSite.trashed, ...publicSite.madePrivate }).length === 0 ? {} : { publicSite };
}
