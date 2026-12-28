/**
 * Rollback executor shells.
 *
 * Thin interpreters of the pure rollback op-plans against the injected deps.db.
 * Cascade reads (children, pages, affected members) happen here; the decision
 * logic lives in rollback-plans.ts.
 */
import { eq, and } from '@pagespace/db/operators';
import { pages, drives } from '@pagespace/db/schema/core';
import { driveMembers, driveRoles, pagePermissions } from '@pagespace/db/schema/members';
import { changeSummarisedMessage } from '@/lib/ai/core/compaction/change-message';
import { applyPageUpdateWithRevision } from './page-mutation';
import { findMovedUpChildren, moveBackUnder } from './moved-up-children';
import { updatePageAndItsTask } from './page-move';
import { applyDriveOwnerChange } from './drive-owner';
import { pickConversationTable } from './page-mutation-plan';
import { isRoleChangeRecordedAsDrive, ROLE_CHANGE_AS_DRIVE_MESSAGE } from './preview-eligibility';
import {
  planPageRollback,
  planDriveRollback,
  planPermissionRollback,
  planAgentRollback,
  planMemberRollback,
  planRoleRollback,
  planMessageRollback,
} from './rollback-plans';
import type { RollbackDeps, PageUpdateContext, PageChangeResult } from './deps';
import type { ReentryDecision } from '@pagespace/lib/permissions/guest-holds';
import type { ActivityLogForRollback } from './types';
import { revokeAgentMembershipsGrantedBy } from '@pagespace/lib/services/drive-agent-service';
import { assertRoleUnused } from '@pagespace/lib/permissions/role-holders';
import { clearDefaultRole } from '@pagespace/lib/services/drive-role-service';
import { passOverRunsMissedInTrash } from '@pagespace/lib/services/trashed-drive-workflows';
import { disableTriggersOfTrashedDrive, disableTriggersOfTrashedTasks } from '@pagespace/lib/services/trashed-task-triggers';
import { defaultChangeOf, findDefaultRoleToRestore, ROLE_GONE_MESSAGE } from './default-role';

/** POL-2: the result of a rollback or redo write the org's guests policy did not let through (nothing was written). */
function guestPolicySkip(decision: ReentryDecision, ids: Record<string, string>): Record<string, unknown> {
  return { skipped: true, reason: decision.outcome === 'refused' ? 'guest_policy_off' : 'guest_approval_pending', ...ids };
}

const grantFlags = (v: { canView?: unknown; canEdit?: unknown; canShare?: unknown; canDelete?: unknown }) => ({
  canView: v.canView === true,
  canEdit: v.canEdit === true,
  canShare: v.canShare === true,
  canDelete: v.canDelete === true,
});

/** The drive a page lives in (a page permission's drive), or null when the page is gone. */
async function pageDriveId(deps: RollbackDeps, pageId: string): Promise<string | null> {
  const [row] = await deps.db.select({ driveId: pages.driveId }).from(pages).where(eq(pages.id, pageId)).limit(1);
  return row?.driveId ?? null;
}

/** POL-2: may this page grant (re-)enter? Asked only when it gives some access. */
async function admitGrant(deps: RollbackDeps, pageId: string, userId: string, values: { canView?: unknown; canEdit?: unknown; canShare?: unknown; canDelete?: unknown; expiresAt?: unknown }): Promise<ReentryDecision> {
  const flags = grantFlags(values);
  if (!flags.canView && !flags.canEdit && !flags.canShare && !flags.canDelete) return { outcome: 'admit' };
  const driveId = await pageDriveId(deps, pageId);
  if (!driveId) return { outcome: 'admit' };
  // The grant's expiry travels with it, so a queued request never outlives it (re-verify N1).
  const expiresAt = values.expiresAt instanceof Date || typeof values.expiresAt === 'string' ? values.expiresAt : null;
  return deps.admitReentry(deps.db, { driveId, userId, grants: [{ pageId, ...flags, expiresAt }], requestedBy: null });
}

/** POL-2: may this member row (re-)enter? A row that already exists is a role change, not an admission. */
async function admitMember(deps: RollbackDeps, driveId: string, userId: string, values: object): Promise<ReentryDecision> {
  return deps.admitReentry(deps.db, { driveId, userId, member: JSON.parse(JSON.stringify(values)) as Record<string, unknown>, requestedBy: null, memberRowIsRoleChange: true });
}


/** Execute a page rollback: trash-created cascade (orphan children to grandparent) or field restore + orphaned-child re-parenting. */
export async function rollbackPageChange(
  deps: RollbackDeps,
  activity: ActivityLogForRollback,
  resolvedContentSnapshot: string | null,
  pageUpdateContext: PageUpdateContext
): Promise<PageChangeResult> {
  if (!activity.pageId) {
    throw new Error('Page ID not found in activity');
  }

  const plan = planPageRollback(activity, resolvedContentSnapshot);

  if (plan.kind === 'trash-created') {
    const [page] = await deps.db
      .select({ parentId: pages.parentId, isTrashed: pages.isTrashed })
      .from(pages)
      .where(eq(pages.id, activity.pageId));

    if (page?.isTrashed) {
      return { restoredValues: { isTrashed: true }, pageMutationMeta: undefined };
    }

    await disableTriggersOfTrashedTasks(deps.db, [activity.pageId]);
    const childPages = await deps.db
      .select({ id: pages.id })
      .from(pages)
      .where(eq(pages.parentId, activity.pageId));

    const nextParentId = page?.parentId ?? null;
    for (const child of childPages) {
      await applyPageUpdateWithRevision(deps, child.id, { parentId: nextParentId, originalParentId: activity.pageId }, pageUpdateContext);
    }

    const pageMutationMeta = await applyPageUpdateWithRevision(deps, activity.pageId, { isTrashed: true, trashedAt: deps.clock() }, pageUpdateContext);
    return { restoredValues: { isTrashed: true }, pageMutationMeta };
  }

  if (plan.kind === 'not-rollbackable') {
    // Refused, not silently no-op'd. Returning 200 having restored nothing is
    // the failure mode this replaced.
    throw new Error(plan.reason);
  }

  const { updateData, restoreOrphanedChildren } = plan;
  // Undoing a restore puts the page back in the trash
  if (updateData.isTrashed === true) await disableTriggersOfTrashedTasks(deps.db, [activity.pageId]);
  const movedUp = restoreOrphanedChildren ? await findMovedUpChildren(deps, activity.pageId) : [];
  const pageMutationMeta = await updatePageAndItsTask(deps, activity.pageId, updateData, pageUpdateContext);
  await moveBackUnder(deps, activity.pageId, movedUp, pageUpdateContext);

  return { restoredValues: updateData, pageMutationMeta };
}

/** Execute a drive rollback: trash the created drive and its pages, or restore the recorded drive fields. */
export async function rollbackDriveChange(
  deps: RollbackDeps,
  activity: ActivityLogForRollback,
  pageUpdateContext: PageUpdateContext
): Promise<Record<string, unknown>> {
  if (!activity.driveId) {
    throw new Error('Drive ID not found in activity');
  }

  // The preview asks this too; asked again here, where the write happens
  const [drive] = await deps.db.select({ createdAt: drives.createdAt }).from(drives).where(eq(drives.id, activity.driveId)).limit(1);
  if (drive && isRoleChangeRecordedAsDrive(activity, drive)) throw new Error(ROLE_CHANGE_AS_DRIVE_MESSAGE);

  const plan = planDriveRollback(activity);

  if (plan.kind === 'trash-created') {
    await disableTriggersOfTrashedDrive(deps.db, activity.driveId);
    const trashedAt = deps.clock();
    const drivePages = await deps.db
      .select({ id: pages.id })
      .from(pages)
      .where(eq(pages.driveId, activity.driveId));

    for (const page of drivePages) {
      await applyPageUpdateWithRevision(deps, page.id, { isTrashed: true, trashedAt }, pageUpdateContext);
    }

    await deps.db
      .update(drives)
      .set({ isTrashed: true, trashedAt: deps.clock(), updatedAt: deps.clock() })
      .where(eq(drives.id, activity.driveId));

    return { trashed: true, driveId: activity.driveId, pagesTrashed: true };
  }

  if (plan.updateData.isTrashed === true) await disableTriggersOfTrashedDrive(deps.db, activity.driveId);
  if (plan.updateData.isTrashed === false) await passOverRunsMissedInTrash(deps.db, activity.driveId);
  const fields = await applyDriveOwnerChange(deps, activity.driveId, plan.updateData, pageUpdateContext);
  await deps.db
    .update(drives)
    .set({ ...fields, updatedAt: deps.clock() })
    .where(eq(drives.id, activity.driveId));

  return plan.updateData;
}

/** Execute a permission rollback plan against pagePermissions (delete/insert/update). */
export async function rollbackPermissionChange(
  deps: RollbackDeps,
  activity: ActivityLogForRollback
): Promise<Record<string, unknown>> {
  const plan = planPermissionRollback(activity);

  switch (plan.op) {
    case 'delete': {
      await deps.db
        .delete(pagePermissions)
        .where(and(eq(pagePermissions.pageId, plan.pageId), eq(pagePermissions.userId, plan.userId)));
      deps.logger.info('[RollbackService] Deleted permission that was granted', { pageId: plan.pageId, userId: plan.userId });
      return { deleted: true, pageId: plan.pageId, userId: plan.userId };
    }
    case 'insert': {
      const decision = await admitGrant(deps, plan.values.pageId, plan.values.userId, plan.values);
      if (decision.outcome !== 'admit') return guestPolicySkip(decision, { pageId: plan.values.pageId, userId: plan.values.userId });
      await deps.db.insert(pagePermissions).values(plan.values);
      deps.logger.info('[RollbackService] Re-created revoked permission', { pageId: plan.values.pageId, userId: plan.values.userId });
      return { ...plan.values };
    }
    case 'update': {
      const decision = await admitGrant(deps, plan.pageId, plan.userId, plan.set);
      if (decision.outcome !== 'admit') return guestPolicySkip(decision, { pageId: plan.pageId, userId: plan.userId });
      await deps.db
        .update(pagePermissions)
        .set(plan.set)
        .where(and(eq(pagePermissions.pageId, plan.pageId), eq(pagePermissions.userId, plan.userId)));
      deps.logger.info('[RollbackService] Restored previous permission values', { pageId: plan.pageId, userId: plan.userId, restoredFields: Object.keys(plan.set) });
      return plan.set;
    }
  }
}

/** Execute an agent-config rollback: restore the whitelisted fields onto the page via a revision-guarded write. */
export async function rollbackAgentConfigChange(
  deps: RollbackDeps,
  activity: ActivityLogForRollback,
  pageUpdateContext: PageUpdateContext,
  agentFields: readonly string[]
): Promise<PageChangeResult> {
  const { updateData } = planAgentRollback(activity, agentFields);
  const pageMutationMeta = await applyPageUpdateWithRevision(deps, activity.pageId as string, updateData, pageUpdateContext);
  return { restoredValues: updateData, pageMutationMeta };
}

/** Execute a member rollback plan against driveMembers (delete/insert/update). */
export async function rollbackMemberChange(
  deps: RollbackDeps,
  activity: ActivityLogForRollback
): Promise<Record<string, unknown>> {
  const plan = planMemberRollback(activity, deps.clock());

  switch (plan.op) {
    case 'delete': {
      await deps.db
        .delete(driveMembers)
        .where(and(eq(driveMembers.driveId, plan.driveId), eq(driveMembers.userId, plan.userId)));
      // As the member-removal route does: agent grants this user made in the
      // drive (their Imago agents included) must not outlive the membership.
      await revokeAgentMembershipsGrantedBy(deps.db, plan.driveId, plan.userId);
      deps.logger.info('[RollbackService] Removed member that was added', { driveId: plan.driveId, userId: plan.userId });
      return { deleted: true, driveId: plan.driveId, userId: plan.userId };
    }
    case 'insert': {
      const decision = await admitMember(deps, plan.values.driveId, plan.values.userId, plan.values);
      if (decision.outcome !== 'admit') return guestPolicySkip(decision, { driveId: plan.values.driveId, userId: plan.values.userId });
      await deps.db.insert(driveMembers).values(plan.values);
      deps.logger.info('[RollbackService] Re-added removed member', { driveId: plan.values.driveId, userId: plan.values.userId, role: plan.values.role });
      return { ...plan.values };
    }
    case 'update': {
      await deps.db
        .update(driveMembers)
        .set(plan.set)
        .where(and(eq(driveMembers.driveId, plan.driveId), eq(driveMembers.userId, plan.userId)));
      deps.logger.info('[RollbackService] Restored previous member values', { driveId: plan.driveId, userId: plan.userId, restoredFields: Object.keys(plan.set) });
      return plan.set;
    }
  }
}

/** Execute a role rollback plan against driveRoles (reorder/delete/insert/update). */
export async function rollbackRoleChange(
  deps: RollbackDeps,
  activity: ActivityLogForRollback
): Promise<Record<string, unknown>> {
  const now = deps.clock();
  const plan = planRoleRollback(activity, now);

  // Before the former default is set again: who holds the default role must not depend on that.
  if (plan.op === 'delete-role') await assertRoleUnused(deps.db, plan.roleId);
  const { becomes, ends } = defaultChangeOf(plan);
  if (becomes && activity.driveId) await clearDefaultRole(deps.db, activity.driveId);
  const formerDefault = ends ? await findDefaultRoleToRestore(deps, activity, ends) : null;
  if (formerDefault) await deps.db.update(driveRoles).set({ isDefault: true }).where(eq(driveRoles.id, formerDefault));

  switch (plan.op) {
    case 'reorder': {
      for (const [index, roleId] of plan.order.entries()) {
        await deps.db.update(driveRoles).set({ position: index, updatedAt: now }).where(eq(driveRoles.id, roleId));
      }
      deps.logger.info('[RollbackService] Restored previous role order', { driveId: activity.driveId, roleCount: plan.order.length });
      return { order: plan.order };
    }
    case 'delete-role': {
      const affectedMembers = await deps.db
        .select({ userId: driveMembers.userId })
        .from(driveMembers)
        .where(eq(driveMembers.customRoleId, plan.roleId));
      await deps.db.delete(driveRoles).where(eq(driveRoles.id, plan.roleId));
      deps.logger.info('[RollbackService] Deleted role that was created', { driveId: activity.driveId, roleId: plan.roleId, affectedMemberCount: affectedMembers.length });
      return { deleted: true, roleId: plan.roleId, affectedMemberUserIds: affectedMembers.map(m => m.userId) };
    }
    case 'insert-role': {
      await deps.db.insert(driveRoles).values(plan.values);
      deps.logger.info('[RollbackService] Re-created deleted role', { driveId: activity.driveId, roleId: plan.values.id, name: plan.values.name });
      return { ...plan.values };
    }
    case 'update-role': {
      const changed = await deps.db.update(driveRoles).set(plan.set).where(eq(driveRoles.id, plan.roleId)).returning({ id: driveRoles.id });
      if (changed.length === 0) throw new Error(ROLE_GONE_MESSAGE);
      deps.logger.info('[RollbackService] Restored previous role values', { driveId: activity.driveId, roleId: plan.roleId, restoredFields: Object.keys(plan.set) });
      // Not the time of writing: a redo compares these with the role as it is
      return Object.fromEntries(Object.entries(plan.set).filter(([field]) => field !== 'updatedAt'));
    }
  }
}

/** Execute a message rollback: apply the plan's set to the conversation table and return the restored values. */
export async function rollbackMessageChange(
  deps: RollbackDeps,
  activity: ActivityLogForRollback
): Promise<Record<string, unknown>> {
  const messageId = activity.resourceId;
  const metadata = activity.metadata as Record<string, unknown> | null;
  const conversationType = metadata?.conversationType as string | undefined;

  const { table, isChannel, label: tableLabel } = pickConversationTable({
    conversationType,
    hasPageId: !!activity.pageId,
  });

  const plan = planMessageRollback(activity, isChannel);

  const write = () => deps.db.update(table).set(plan.set).where(eq(table.id, messageId));
  await (isChannel ? write() : changeSummarisedMessage(deps.db, messageId, write));

  deps.logger.info(`[RollbackService] Applied message rollback (${tableLabel})`, {
    messageId,
    operation: activity.operation,
    pageId: activity.pageId,
  });

  return plan.returnValue;
}
