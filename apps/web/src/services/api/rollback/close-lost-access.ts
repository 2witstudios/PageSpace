/**
 * What the direct routes do once access has been taken away, for the changes an undo has committed: people who can no
 * longer view a page leave its live rooms and reload the drive's page tree, people who are no longer on a drive leave
 * its rooms, and so does everyone but the owner of a drive that went to the trash.
 *
 * Decided by who has access now, not by what each undo did: one group may take access away and give it back.
 */
import { db } from '@pagespace/db/db';
import { and, eq, inArray } from '@pagespace/db/operators';
import { drives, pages } from '@pagespace/db/schema/core';
import { activityLogs } from '@pagespace/db/schema/monitoring';
import { loggers } from '@pagespace/lib/logging/logger-config';
import { kickForDriveMembershipRevocation } from '@pagespace/lib/permissions/revocation-kick';
import { recheckDriveRooms } from '@pagespace/lib/realtime/recheck-client';
import { getDriveRecipientUserIds } from '@pagespace/lib/services/drive-member-service';
import { publishDriveTransitionInvalidation } from '@pagespace/lib/services/drive-transition-invalidation';
import { waitBriefly } from '../wait-briefly';
import { loggedRollbackError } from './shown-error';

const record = (value: unknown): Record<string, unknown> =>
  typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : {};

type UndoneChange = Pick<typeof activityLogs.$inferSelect, 'resourceType' | 'resourceId' | 'driveId' | 'pageId' | 'metadata' | 'previousValues' | 'newValues'>;

/** Whose membership or page permission the change is about. The log of an undo keeps the first change's metadata inside its own. */
function targetUserId({ metadata, previousValues, newValues }: UndoneChange): string | null {
  const own = record(metadata);
  const found = own.targetUserId ?? record(own.sourceMetadata).targetUserId ?? record(previousValues).userId ?? record(newValues).userId;
  return typeof found === 'string' ? found : null;
}

export const touchesPrivacy = ({ previousValues, newValues }: Pick<UndoneChange, 'previousValues' | 'newValues'>): boolean =>
  'isPrivate' in record(previousValues) || 'isPrivate' in record(newValues);

/** Whether undoing this change can move a drive into the trash or out of it. An undo's own entry names what it undid. */
export const touchesDriveTrash = ({ operation, rollbackSourceOperation, previousValues, newValues }: Pick<typeof activityLogs.$inferSelect, 'operation' | 'rollbackSourceOperation' | 'previousValues' | 'newValues'>): boolean =>
  [operation, rollbackSourceOperation].some((made) => made === 'create' || made === 'trash' || made === 'restore')
  || 'isTrashed' in record(previousValues) || 'isTrashed' in record(newValues);

const isReorder = ({ previousValues, newValues }: UndoneChange): boolean =>
  'order' in record(previousValues) || 'order' in record(newValues);

/** Of these people, those who are no longer on the drive leave its rooms, one after another. Resolves to whether anyone is still on it. */
async function leaveDrive(driveId: string, userIds: Iterable<string>): Promise<boolean> {
  const audience = new Set(await getDriveRecipientUserIds(driveId));
  let someoneStays = false;
  for (const userId of userIds) {
    if (audience.has(userId)) someoneStays = true;
    else await kickForDriveMembershipRevocation({ userId, driveId, reason: 'member_removed' });
  }
  return someoneStays;
}

async function closeAll(activityIds: readonly string[]): Promise<void> {
  const changes = await db
    .select({
      operation: activityLogs.operation,
      rollbackSourceOperation: activityLogs.rollbackSourceOperation,
      resourceType: activityLogs.resourceType,
      resourceId: activityLogs.resourceId,
      driveId: activityLogs.driveId,
      pageId: activityLogs.pageId,
      metadata: activityLogs.metadata,
      previousValues: activityLogs.previousValues,
      newValues: activityLogs.newValues,
    })
    .from(activityLogs)
    .where(inArray(activityLogs.id, [...activityIds]));

  const members = new Map<string, Set<string>>();
  const recheck = new Set<string>();
  const pageIds = new Set<string>();
  const driveIds = new Set<string>();
  for (const change of changes) {
    const userId = targetUserId(change);
    if (change.resourceType === 'drive' && change.driveId && touchesDriveTrash(change)) driveIds.add(change.driveId);
    if (change.resourceType === 'member' && change.driveId && userId) members.set(change.driveId, (members.get(change.driveId) ?? new Set()).add(userId));
    // The order of the roles decides nobody's access
    if (change.resourceType === 'role' && change.driveId && !isReorder(change)) recheck.add(change.driveId);
    if (change.pageId && (change.resourceType === 'permission' || (change.resourceType === 'page' && touchesPrivacy(change)))) pageIds.add(change.pageId);
  }
  // The drive a page is in now: the undo may have moved it
  if (pageIds.size > 0) {
    const rows = await db.selectDistinct({ driveId: pages.driveId }).from(pages).where(inArray(pages.id, [...pageIds]));
    for (const { driveId } of rows) recheck.add(driveId);
  }

  const trashed = driveIds.size === 0 ? [] : await db.select({ id: drives.id, orgId: drives.orgId }).from(drives).where(and(inArray(drives.id, [...driveIds]), eq(drives.isTrashed, true)));
  for (const { id, orgId } of trashed) await publishDriveTransitionInvalidation({ driveId: id, orgIdBefore: orgId, orgIdAfter: orgId, audienceBefore: [] });

  for (const [driveId, userIds] of members) if (await leaveDrive(driveId, userIds)) recheck.add(driveId);
  for (const driveId of recheck) await recheckDriveRooms(driveId);
}

/** Call once the undo has committed. Never throws: the undo stands, and every live event is checked again on its own. */
export async function closeLostAccess(activityIds: readonly string[]): Promise<void> {
  if (activityIds.length === 0) return;
  await waitBriefly(closeAll(activityIds).catch((error: unknown) => {
    loggers.api.error('Closing live access after an undo failed', { error: loggedRollbackError(error) });
  }));
}

/** The same once a backup of the drive has been restored. `memberIds` are the people who were members before it. Never throws. */
export async function closeLostAccessAfterRestore(driveId: string, memberIds: readonly string[]): Promise<void> {
  const close = async () => {
    try {
      await leaveDrive(driveId, memberIds);
    } finally {
      await recheckDriveRooms(driveId);
    }
  };
  await waitBriefly(close().catch((error: unknown) => {
    loggers.api.error('Closing live access after a restore failed', { driveId, error: loggedRollbackError(error) });
  }));
}
