import type { db } from '@pagespace/db/db';
import { and, eq } from '@pagespace/db/operators';
import { drives, pages } from '@pagespace/db/schema/core';
import { driveMembers, pagePermissions } from '@pagespace/db/schema/members';

/**
 * Hold a person's own access rows until `tx` ends, so that access taken away meanwhile either is seen by the check that
 * follows or waits for the write. A drive or member change also holds the drive, whose owner decides. This decides nothing itself:
 * ask the permission check right after.
 */
export async function lockActorAccess(
  tx: Pick<typeof db, 'select'>,
  userId: string,
  change: { resourceType: string; pageId: string | null; driveId: string | null },
): Promise<void> {
  const { pageId } = change;
  let { driveId } = change;
  if ((change.resourceType === 'drive' || change.resourceType === 'member') && driveId) {
    await tx.select({ id: drives.id }).from(drives).where(eq(drives.id, driveId)).for('no key update');
  }
  if (pageId) {
    await tx.select({ id: pagePermissions.id }).from(pagePermissions)
      .where(and(eq(pagePermissions.pageId, pageId), eq(pagePermissions.userId, userId))).for('update');
    const [page] = await tx.select({ driveId: pages.driveId }).from(pages).where(eq(pages.id, pageId)).limit(1);
    driveId = page?.driveId ?? driveId;
  }
  if (driveId) {
    await tx.select({ id: driveMembers.id }).from(driveMembers)
      .where(and(eq(driveMembers.driveId, driveId), eq(driveMembers.userId, userId))).for('update');
  }
}
