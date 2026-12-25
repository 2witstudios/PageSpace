/**
 * Drive owner changes during rollback and redo.
 *
 * An `ownership_transfer` activity records the owner before and after. Undoing or redoing it changes the owner again,
 * so it runs the write of the direct change: transferPersonalDriveInTx for a personal drive, changeOrgDriveLeadInTx
 * for an organization's. Those decide the new owner's standing and move what goes with the drive (stored bytes,
 * membership rows). Writing `ownerId` directly would skip all of that.
 */
import type { db } from '@pagespace/db/db';
import { and, eq, inArray } from '@pagespace/db/operators';
import { drives } from '@pagespace/db/schema/core';
import { orgMembers } from '@pagespace/db/schema/organizations';
import { publishOrgAuditEvents, stageOrgAuditEvents, type StagedOrgAuditEvent } from '@pagespace/lib/audit/org-audit';
import { decideChangeOrgDriveLead } from '@pagespace/lib/organizations/org-drive-ownership';
import { listDriveAudience } from '@pagespace/lib/permissions/drive-audience';
import { mayGetPersonalDriveBack } from '@pagespace/lib/permissions/drive-relationship';
import { loadUserDriveRelationships } from '@pagespace/lib/permissions/drive-relationship-loader';
import { homeDriveActionError } from '@pagespace/lib/services/drive-guards';
import { changeOrgDriveLeadInTx, lockOrgRolesOfDrive, type OrgDriveTx } from '@pagespace/lib/services/org-drive-service';
import { orgDriveServiceDeps } from '@pagespace/lib/services/org-drive-service-deps';
import { transferPersonalDriveInTx } from '@pagespace/lib/services/personal-drive-transfer';
import type { PageUpdateContext, RollbackDeps } from './deps';
import { rollbackWrites } from './rollback-access';
import type { ActivityLogForRollback } from './types';

export const FORMER_MEMBER_LEAD_MESSAGE = 'This drive belongs to an organization, and the person it would hand back to is no longer a member of it, so they cannot lead it again.';
export const NOT_AN_ADMIN_MESSAGE = 'The person this drive would go back to must be an admin of it. Add them as an admin first.';
export const DRIVE_OWNER_CHANGED_MESSAGE = 'This drive changed while the change was being undone. Reload and try again.';

const leadRefusalMessage = (refusal: { code: string; message: string }): string =>
  refusal.code === 'TARGET_NOT_ORG_MEMBER' ? FORMER_MEMBER_LEAD_MESSAGE : refusal.message;

/**
 * Why the drive may not go to the owner in `writes`, or null when it may or when the owner stays: what the write below
 * decides, asked without a lock for a preview.
 */
export async function findOwnerChangeRefusal(
  deps: RollbackDeps,
  actorId: string,
  drive: typeof drives.$inferSelect,
  { ownerId: toUserId }: Record<string, unknown>,
): Promise<string | null> {
  if (typeof toUserId !== 'string' || toUserId === drive.ownerId) return null;
  const homeRefusal = homeDriveActionError(drive, 'transfer');
  if (homeRefusal) return homeRefusal;
  if (drive.orgId === null) {
    const relationships = await loadUserDriveRelationships(toUserId, [drive], { audit: false, executor: deps.db });
    return mayGetPersonalDriveBack(relationships.get(drive.id)) ? null : NOT_AN_ADMIN_MESSAGE;
  }
  const members = await deps.db
    .select({ userId: orgMembers.userId, role: orgMembers.role })
    .from(orgMembers)
    .where(and(eq(orgMembers.orgId, drive.orgId), inArray(orgMembers.userId, [actorId, toUserId])));
  const roleOf = (userId: string) => members.find((member) => member.userId === userId)?.role ?? null;
  const verdict = decideChangeOrgDriveLead({ drive, actorId, actorOrgRole: roleOf(actorId), targetId: toUserId, targetOrgRole: roleOf(toUserId) });
  return verdict.ok ? null : leadRefusalMessage(verdict);
}

/**
 * Hold the organization and the memberships an owner change depends on, before the rollback locks anything of the
 * drive: the order of every other lead change and departure. Nothing to hold for a personal drive or another change.
 */
export async function lockOwnerChange(deps: RollbackDeps, actorId: string, activity: ActivityLogForRollback): Promise<void> {
  const { driveId } = activity;
  const { ownerId: toUserId } = rollbackWrites(activity);
  if (driveId === null || typeof toUserId !== 'string') return;
  const [drive] = await deps.db.select({ ownerId: drives.ownerId }).from(drives).where(eq(drives.id, driveId)).limit(1);
  if (drive) await lockOrgRolesOfDrive(asTx(deps.db), driveId, [actorId, toUserId, drive.ownerId], orgDriveServiceDeps);
}

/** A rollback write always runs with a transaction as its `db`. */
const asTx = (handle: typeof db): OrgDriveTx => handle as unknown as OrgDriveTx;

/**
 * Apply the `ownerId` in `updateData` (if any) on `deps.db`, and return the remaining fields for the plain drive
 * update. What has to wait for the commit goes to `context.afterCommit`.
 */
export async function applyDriveOwnerChange(
  deps: RollbackDeps,
  driveId: string,
  updateData: Record<string, unknown>,
  context: PageUpdateContext,
): Promise<Record<string, unknown>> {
  const { ownerId, ...rest } = updateData;
  if (ownerId === undefined) return updateData;
  if (typeof ownerId !== 'string') throw new Error('Invalid ownerId to restore');

  const [drive] = await deps.db.select({ ownerId: drives.ownerId, orgId: drives.orgId }).from(drives).where(eq(drives.id, driveId)).limit(1);
  if (!drive) throw new Error('Drive not found');
  if (drive.ownerId === ownerId) return rest;

  if (drive.orgId === null) {
    const result = await deps.db.transaction((tx) => transferPersonalDriveInTx(tx, { driveId, fromUserId: drive.ownerId, toUserId: ownerId, undoing: true }));
    if (!result.ok) throw new Error(result.code === 'NOT_A_DRIVE_ADMIN' ? NOT_AN_ADMIN_MESSAGE : DRIVE_OWNER_CHANGED_MESSAGE);
    return rest;
  }

  const audienceBefore = (await listDriveAudience(driveId)).map((member) => member.userId);
  const staged: StagedOrgAuditEvent[] = [];
  const result = await deps.db.transaction((tx) => changeOrgDriveLeadInTx(
    tx,
    async (...events) => { staged.push(...(await stageOrgAuditEvents(tx, events))); },
    context.userId,
    driveId,
    { newLeadId: ownerId, audienceBefore },
    orgDriveServiceDeps,
  ));
  if (!result.ok) throw new Error(leadRefusalMessage(result));
  context.afterCommit?.(async () => {
    await publishOrgAuditEvents(staged);
    await result.publish();
  });
  return rest;
}
