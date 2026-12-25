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
import { kickForDriveMembershipRevocation } from '@pagespace/lib/permissions/revocation-kick';
import { getDriveRecipientUserIds } from '@pagespace/lib/services/drive-member-service';
import { closeAfterMemberChange, closeAfterRoleUndo } from '../close-role-access';
import { waitBriefly } from '../wait-briefly';
import { closePages } from './close-pages';

const record = (value: unknown): Record<string, unknown> =>
  typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : {};

type UndoneChange = Pick<typeof activityLogs.$inferSelect, 'resourceType' | 'resourceId' | 'driveId' | 'pageId' | 'metadata' | 'previousValues' | 'newValues'>;

/** Whose membership or page permission the change is about. The log of an undo keeps the first change's metadata inside its own. */
function targetUserId({ metadata, previousValues, newValues }: UndoneChange): string | null {
  const own = record(metadata);
  const found = own.targetUserId ?? record(own.sourceMetadata).targetUserId ?? record(previousValues).userId ?? record(newValues).userId;
  return typeof found === 'string' ? found : null;
}

const touchesPrivacy = ({ previousValues, newValues }: UndoneChange): boolean =>
  'isPrivate' in record(previousValues) || 'isPrivate' in record(newValues);

const isReorder = ({ previousValues, newValues }: UndoneChange): boolean =>
  'order' in record(previousValues) || 'order' in record(newValues);

/** The pages a role named before or after the change. */
const namedPageIds = ({ previousValues, newValues }: UndoneChange): string[] =>
  [previousValues, newValues].flatMap((values) => Object.keys(record(record(values).permissions)));

async function closeAll(activityIds: readonly string[]): Promise<void> {
  const changes = await db
    .select({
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
  const permissions = new Map<string, Set<string>>();
  const privacy = new Set<string>();
  const roles = new Map<string, { driveId: string; pageIds: string[] }>();
  const add = (map: Map<string, Set<string>>, key: string, userId: string) => map.set(key, (map.get(key) ?? new Set()).add(userId));
  for (const change of changes) {
    const userId = targetUserId(change);
    if (change.resourceType === 'member' && change.driveId && userId) add(members, change.driveId, userId);
    // The order of the roles decides nobody's access
    if (change.resourceType === 'role' && change.driveId && !isReorder(change)) {
      roles.set(change.resourceId, { driveId: change.driveId, pageIds: [...(roles.get(change.resourceId)?.pageIds ?? []), ...namedPageIds(change)] });
    }
    if (change.resourceType === 'permission' && change.pageId && userId) add(permissions, change.pageId, userId);
    if (change.resourceType === 'page' && change.pageId && touchesPrivacy(change)) privacy.add(change.pageId);
  }

  for (const [driveId, userIds] of members) {
    const audience = new Set(await getDriveRecipientUserIds(driveId));
    const removed = [...userIds].filter((userId) => !audience.has(userId));
    await Promise.all(removed.map((userId) => kickForDriveMembershipRevocation({ userId, driveId, reason: 'member_removed' })));
    for (const userId of userIds) if (audience.has(userId)) await closeAfterMemberChange(driveId, userId);
  }
  for (const [roleId, { driveId, pageIds }] of roles) await closeAfterRoleUndo(driveId, roleId, pageIds);
  for (const pageId of new Set([...permissions.keys(), ...privacy])) {
    const [page] = await db.select({ driveId: pages.driveId, isPrivate: pages.isPrivate }).from(pages).where(eq(pages.id, pageId)).limit(1);
    if (!page) continue;
    await closePages([pageId], page.driveId, [...(permissions.get(pageId) ?? [])], 'permission_revoked');
    if (privacy.has(pageId) && page.isPrivate) await closePages([pageId], page.driveId, await getDriveRecipientUserIds(page.driveId), 'page_private');
  }
}

/** Call once the undo has committed. Never throws: the undo stands, and every live event is checked again on its own. */
export async function closeLostAccess(activityIds: readonly string[]): Promise<void> {
  if (activityIds.length === 0) return;
  await waitBriefly(closeAll(activityIds).catch((error: unknown) => {
    loggers.api.error('Closing live access after an undo failed', error as Error);
  }));
}
