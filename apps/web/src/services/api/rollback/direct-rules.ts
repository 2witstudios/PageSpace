/**
 * What no undo or redo may write, whoever asks: the rules the direct routes apply after deciding access, asked of the
 * fields a rollback is about to set. Previews ask once; an execution asks again inside the transaction that writes.
 */
import { and, eq, ne } from '@pagespace/db/operators';
import { drives, pages } from '@pagespace/db/schema/core';
import { driveRoles } from '@pagespace/db/schema/members';
import { IMAGO_PAGE_DELETE_ERROR, findBuiltinImagoPages } from '@pagespace/lib/agents/imago-page-care';
import { findProtectedMemoryPages, MEMORY_PAGE_DELETE_ERROR, MEMORY_PAGE_MOVE_ERROR } from '@pagespace/lib/memory/memory-pages';
import type { AccessActor } from '@pagespace/lib/permissions/access-actor';
import { countRoleHolders } from '@pagespace/lib/permissions/role-holders';
import { roleInUseMessage } from '@pagespace/lib/permissions/role-holders-core';
import { isDriveLead } from '@pagespace/lib/permissions/drive-relationship';
import { canUserEditPage } from '@pagespace/lib/permissions/permissions';
import { validatePageMove } from '@pagespace/lib/pages/circular-reference-guard';
import { isValidDriveHomePage } from '@pagespace/lib/services/drive-service';
import { validateRolePermissions } from '@pagespace/lib/services/drive-role-service';
import { homeDriveActionError } from '@pagespace/lib/services/drive-guards';
import { agentModelSaveRefusal } from '@/lib/ai/core/org-model-policy';
import type { ActivityOperation } from '@pagespace/lib/monitoring/activity-logger';
import { isLivePlaceInDrive, PLACEMENT_REFUSED } from '../page-placement';
import type { RollbackDeps } from './deps';
import { findOwnerChangeRefusal } from './drive-owner';
import { planMemberRedo, planPermissionRedo, planRoleRedo } from './redo-plans';
import { rollbackWrites } from './rollback-access';
import { planMemberRollback, planPermissionRollback, planRoleRollback } from './rollback-plans';
import { buildActionTargetValues, getEffectiveOperation, isRollingBackRollback } from './target-values';
import type { ActivityLogForRollback } from './types';

/** The drive settings an undo may set. A field logged later stays out until someone decides which access it needs. */
const DRIVE_FIELDS = new Set(['name', 'drivePrompt', 'homePageId', 'ownerId', 'isTrashed']);

export const DRIVE_FIELD_MESSAGE = 'This drive setting cannot be changed by undoing.';
export const DRIVE_CHANGED_MESSAGE = 'A move to another drive cannot be undone. Move the page back instead.';
export const FOLDER_BELOW_MESSAGE = 'The folder this page was in is now below the page itself. Move the page instead.';
export const HOME_PAGE_GONE_MESSAGE = 'The former home page is in the trash or no longer in this drive. Choose a home page instead.';
export const OWNER_MEMBERSHIP_MESSAGE = "The drive owner's membership cannot be changed.";
export const OWNER_ROLE_MESSAGE = 'The owner role cannot be given back by undoing a change. Transfer the drive instead.';
export const OWN_PERMISSIONS_MESSAGE = 'Cannot modify your own permissions';

export const ROLE_NAME_TAKEN_MESSAGE = 'Another role in this drive has this name now. Rename that role first.';
export const ROLE_NOT_RECORDED_MESSAGE = 'This role change was recorded without the details needed to undo it. Set the role up in the drive settings instead.';

const text = (value: unknown): string | null => (typeof value === 'string' && value !== '' ? value : null);

interface BlockedWriteOptions {
  /**
   * Asked before a group of changes is undone, newest first. Whether a folder or a home page fits then depends on the
   * steps before this one, so only the run answers that, inside its transaction.
   */
  beforeGroup?: boolean;
}

async function blockedPageWrite(deps: RollbackDeps, actor: AccessActor, activity: ActivityLogForRollback, options: BlockedWriteOptions): Promise<string | null> {
  if (!activity.pageId) return null;
  const writes = rollbackWrites(activity);
  const [page] = await deps.db
    .select({ driveId: pages.driveId, parentId: pages.parentId, isTrashed: pages.isTrashed, aiProvider: pages.aiProvider, aiModel: pages.aiModel })
    .from(pages)
    .where(eq(pages.id, activity.pageId))
    .limit(1);
  if (!page) return null;

  // Undoing a move between drives would carry over neither the pages below nor either drive's rules.
  if ('driveId' in writes && writes.driveId !== page.driveId) return DRIVE_CHANGED_MESSAGE;

  const trashes = writes.isTrashed === true && !page.isTrashed;
  const moves = 'parentId' in writes && writes.parentId !== page.parentId;
  if (trashes || moves) {
    const isMemoryPage = (await findProtectedMemoryPages([activity.pageId])).size > 0;
    if (isMemoryPage) return trashes ? MEMORY_PAGE_DELETE_ERROR : MEMORY_PAGE_MOVE_ERROR;
    if (trashes && (await findBuiltinImagoPages([activity.pageId])).size > 0) return IMAGO_PAGE_DELETE_ERROR;
  }
  if (moves) {
    // The rule of a direct move (mayPlacePage), with the folder read in the rollback's transaction: a step before this
    // one may just have taken it out of the trash.
    const parentId = typeof writes.parentId === 'string' ? writes.parentId : null;
    if (!options.beforeGroup && !(await isLivePlaceInDrive(deps.db, page.driveId, parentId))) return PLACEMENT_REFUSED;
    if (!(await canUserEditPage(actor, parentId ?? page.driveId))) return PLACEMENT_REFUSED;
    if (parentId !== null && !options.beforeGroup && !(await validatePageMove(activity.pageId, parentId, deps.db)).valid) return FOLDER_BELOW_MESSAGE;
  }

  // Only what the rollback changes is judged: an agent's undo sets every setting it logged, changed or not.
  const provider = writes.aiProvider !== page.aiProvider ? text(writes.aiProvider) : null;
  const modelId = writes.aiModel !== page.aiModel ? text(writes.aiModel) : null;
  if (provider !== null || modelId !== null) {
    const decision = await agentModelSaveRefusal(page.driveId, { provider, modelId });
    if (!decision.ok) return decision.message;
  }
  return null;
}

async function blockedDriveWrite(deps: RollbackDeps, actorId: string, activity: ActivityLogForRollback, options: BlockedWriteOptions): Promise<string | null> {
  if (!activity.driveId) return null;
  const writes = rollbackWrites(activity);
  const [drive] = await deps.db.select().from(drives).where(eq(drives.id, activity.driveId)).limit(1);
  if (!drive) return null;
  if (Object.keys(writes).some((field) => !DRIVE_FIELDS.has(field))) return DRIVE_FIELD_MESSAGE;
  if ('name' in writes && writes.name !== drive.name) return homeDriveActionError(drive, 'rename');
  if (!options.beforeGroup && typeof writes.homePageId === 'string' && writes.homePageId !== drive.homePageId
    && !(await isValidDriveHomePage(drive.id, writes.homePageId, deps.db))) return HOME_PAGE_GONE_MESSAGE;
  const ownerRefusal = options.beforeGroup ? null : await findOwnerChangeRefusal(deps, actorId, drive, writes);
  if (ownerRefusal) return ownerRefusal;
  if (writes.isTrashed === true) return homeDriveActionError(drive, 'trash');
  if (writes.isTrashed === false && drive.isTrashed) return homeDriveActionError(drive, 'restore');
  return null;
}

/** The plan the executor will run, or null when it throws because there is nothing to restore. */
function planOf<U, R>(activity: ActivityLogForRollback, undo: () => U, redo: (target: Record<string, unknown> | null, operation: ActivityOperation) => R): U | R | null {
  const operation = getEffectiveOperation(activity);
  if (!operation) return null;
  try {
    return isRollingBackRollback(activity) ? redo(buildActionTargetValues(activity), operation) : undo();
  } catch {
    return null;
  }
}

async function blockedMemberWrite(deps: RollbackDeps, activity: ActivityLogForRollback): Promise<string | null> {
  const now = deps.clock();
  const plan = planOf(activity, () => planMemberRollback(activity, now), (target, operation) => planMemberRedo(activity, target, operation, now));
  if (!plan) return null;
  const { driveId, userId } = 'values' in plan ? plan.values : plan;
  const [drive] = await deps.db.select().from(drives).where(eq(drives.id, driveId)).limit(1);
  if (!drive) return null;
  if (isDriveLead(userId, drive)) return OWNER_MEMBERSHIP_MESSAGE;
  if (plan.op === 'delete') return null;
  if (('values' in plan ? plan.values : plan.set).role === 'OWNER') return OWNER_ROLE_MESSAGE;
  return homeDriveActionError(drive, 'invite');
}

async function blockedPermissionWrite(deps: RollbackDeps, actorId: string, activity: ActivityLogForRollback): Promise<string | null> {
  const plan = planOf(activity, () => planPermissionRollback(activity), (target, operation) => planPermissionRedo(activity, target, operation));
  if (!plan) return null;
  const { pageId, userId } = 'values' in plan ? plan.values : plan;
  if (userId === actorId) return OWN_PERMISSIONS_MESSAGE;
  if (plan.op === 'delete') return null;
  const [drive] = await deps.db.select({ kind: drives.kind }).from(pages).innerJoin(drives, eq(drives.id, pages.driveId)).where(eq(pages.id, pageId)).limit(1);
  return drive ? homeDriveActionError(drive, 'share') : null;
}

/**
 * Older entries only say whether a role had any access to a page: writing that back would leave the role without it. And
 * they don't say what a deleted role allowed on the whole drive. A role in use is not deleted; before a group, a later
 * step may still take it from its holders, so the executor asks.
 */
async function blockedRoleWrite(deps: RollbackDeps, activity: ActivityLogForRollback, options: BlockedWriteOptions): Promise<string | null> {
  const now = deps.clock();
  const plan = planOf(activity, () => planRoleRollback(activity, now), (target, operation) => planRoleRedo(activity, target, operation, now));
  if (!plan) return ROLE_NOT_RECORDED_MESSAGE;
  if (plan.op === 'reorder') return null;
  if (plan.op === 'delete-role') {
    return options.beforeGroup ? null : roleInUseMessage(await countRoleHolders(deps.db, plan.roleId));
  }
  if (plan.op === 'insert-role') {
    const recorded = 'driveWidePermissions' in (activity.previousValues ?? {}) && validateRolePermissions(plan.values.permissions);
    if (!recorded) return ROLE_NOT_RECORDED_MESSAGE;
  } else if ('permissions' in plan.set) {
    const recorded = isRollingBackRollback(activity) ? [plan.set.permissions] : [plan.set.permissions, activity.newValues?.permissions];
    if (!recorded.every(validateRolePermissions)) return ROLE_NOT_RECORDED_MESSAGE;
  }

  const [name, roleId] = plan.op === 'insert-role' ? [plan.values.name, plan.values.id] : [plan.set.name, plan.roleId];
  if (options.beforeGroup || typeof name !== 'string' || !activity.driveId) return null;
  const taken = await deps.db.select({ id: driveRoles.id }).from(driveRoles)
    .where(and(eq(driveRoles.driveId, activity.driveId), eq(driveRoles.name, name), ne(driveRoles.id, roleId))).limit(1);
  return taken.length > 0 ? ROLE_NAME_TAKEN_MESSAGE : null;
}

/** Why this rollback may not be written, or null when nothing stands in its way. */
export async function findBlockedWrite(deps: RollbackDeps, actor: AccessActor, activity: ActivityLogForRollback, options: BlockedWriteOptions = {}): Promise<string | null> {
  switch (activity.resourceType) {
    case 'page':
    case 'agent':
      return blockedPageWrite(deps, actor, activity, options);
    case 'drive':
      return blockedDriveWrite(deps, actor.userId, activity, options);
    case 'member':
      return blockedMemberWrite(deps, activity);
    case 'permission':
      return blockedPermissionWrite(deps, actor.userId, activity);
    case 'role':
      return blockedRoleWrite(deps, activity, options);
    default:
      return null;
  }
}
