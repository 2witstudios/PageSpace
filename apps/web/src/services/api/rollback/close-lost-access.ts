/**
 * What the direct routes do once access has been taken away, for the changes an undo has committed: people who can no
 * longer view a page leave its live rooms and reload the drive's page tree, people who are no longer on a drive leave
 * its rooms.
 *
 * Decided by who has access now, not by what each undo did: one group may take access away and give it back.
 */
import { db } from '@pagespace/db/db';
import { eq, inArray } from '@pagespace/db/operators';
import { pages } from '@pagespace/db/schema/core';
import { activityLogs } from '@pagespace/db/schema/monitoring';
import { loggers } from '@pagespace/lib/logging/logger-config';
import { getUsersWhoCanViewPage } from '@pagespace/lib/permissions/permissions';
import { kickForDriveMembershipRevocation, kickForPagePermissionRevocation, type PageRevocationReason } from '@pagespace/lib/permissions/revocation-kick';
import { getDriveRecipientUserIds } from '@pagespace/lib/services/drive-member-service';
import { broadcastPageTreeChanged } from '@/lib/websocket';

const record = (value: unknown): Record<string, unknown> =>
  typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : {};

type UndoneChange = Pick<typeof activityLogs.$inferSelect, 'resourceType' | 'driveId' | 'pageId' | 'metadata' | 'previousValues' | 'newValues'>;

/** Whose membership or page permission the change is about. The log of an undo keeps the first change's metadata inside its own. */
function targetUserId({ metadata, previousValues, newValues }: UndoneChange): string | null {
  const own = record(metadata);
  const found = own.targetUserId ?? record(own.sourceMetadata).targetUserId ?? record(previousValues).userId ?? record(newValues).userId;
  return typeof found === 'string' ? found : null;
}

const touchesPrivacy = ({ previousValues, newValues }: UndoneChange): boolean =>
  'isPrivate' in record(previousValues) || 'isPrivate' in record(newValues);

/** Ask `candidates` to leave the page unless they can view it. The trash is not asked about: that is not a loss of access. */
async function closePage(pageId: string, driveId: string, candidates: string[], reason: PageRevocationReason): Promise<void> {
  const viewers = await getUsersWhoCanViewPage(pageId, candidates, { trashedToo: true });
  const lost = candidates.filter((userId) => !viewers.has(userId));
  await Promise.all(lost.map((userId) => kickForPagePermissionRevocation({ userId, pageId, reason })));
  await broadcastPageTreeChanged(driveId, lost);
}

async function closeAll(activityIds: readonly string[]): Promise<void> {
  const changes = await db
    .select({
      resourceType: activityLogs.resourceType,
      driveId: activityLogs.driveId,
      pageId: activityLogs.pageId,
      metadata: activityLogs.metadata,
      previousValues: activityLogs.previousValues,
      newValues: activityLogs.newValues,
    })
    .from(activityLogs)
    .where(inArray(activityLogs.id, [...activityIds]));

  const members = new Map<string, Set<string>>();
  const permissions = new Map<string, Set<string>>();
  const privacy = new Set<string>();
  const add = (map: Map<string, Set<string>>, key: string, userId: string) => map.set(key, (map.get(key) ?? new Set()).add(userId));
  for (const change of changes) {
    const userId = targetUserId(change);
    if (change.resourceType === 'member' && change.driveId && userId) add(members, change.driveId, userId);
    if (change.resourceType === 'permission' && change.pageId && userId) add(permissions, change.pageId, userId);
    if (change.resourceType === 'page' && change.pageId && touchesPrivacy(change)) privacy.add(change.pageId);
  }

  for (const [driveId, userIds] of members) {
    const audience = new Set(await getDriveRecipientUserIds(driveId));
    const removed = [...userIds].filter((userId) => !audience.has(userId));
    await Promise.all(removed.map((userId) => kickForDriveMembershipRevocation({ userId, driveId, reason: 'member_removed' })));
  }
  for (const pageId of new Set([...permissions.keys(), ...privacy])) {
    const [page] = await db.select({ driveId: pages.driveId, isPrivate: pages.isPrivate }).from(pages).where(eq(pages.id, pageId)).limit(1);
    if (!page) continue;
    await closePage(pageId, page.driveId, [...(permissions.get(pageId) ?? [])], 'permission_revoked');
    if (privacy.has(pageId) && page.isPrivate) await closePage(pageId, page.driveId, await getDriveRecipientUserIds(page.driveId), 'page_private');
  }
}

/** Call once the undo has committed. Never throws: the undo stands, and every live event is checked again on its own. */
export async function closeLostAccess(activityIds: readonly string[]): Promise<void> {
  if (activityIds.length === 0) return;
  try {
    await closeAll(activityIds);
  } catch (error) {
    loggers.api.error('Closing live access after an undo failed', error as Error);
  }
}
