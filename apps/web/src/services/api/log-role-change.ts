/**
 * The log entry of a change to one role, the same wherever it is made. Undoing the change writes the recorded values
 * back, so an entry holds what the change set and nothing else.
 * Each is handed to the write, which logs it in its own transaction: look the actor up before.
 */
import { logRoleActivityWithTx } from '@pagespace/lib/monitoring/activity-logger';
import type { createDriveRole, deleteDriveRole, DriveRole, updateDriveRole, UpdateRoleInput } from '@pagespace/lib/services/drive-role-service';

type Actor = Parameters<typeof logRoleActivityWithTx>[4];
type CreatedLog = NonNullable<Parameters<typeof createDriveRole>[2]>;
type UpdatedLog = NonNullable<Parameters<typeof updateDriveRole>[3]>;
type DeletedLog = NonNullable<NonNullable<Parameters<typeof deleteDriveRole>[2]>['log']>;
const fieldsOf = ({ name, description, color, isDefault, position }: DriveRole) => ({ name, description, color, isDefault, position });

export const logRoleCreated = (userId: string, actor: Actor): CreatedLog => (tx, { role, replacedDefaultRoleId }) =>
  logRoleActivityWithTx(tx, userId, 'create', {
    roleId: role.id,
    roleName: role.name,
    driveId: role.driveId,
    replacedDefaultRoleId,
    fields: fieldsOf(role),
    permissions: role.permissions,
    driveWidePermissions: role.driveWidePermissions ?? null,
  }, actor);

export const logRoleUpdated = (userId: string, input: UpdateRoleInput, actor: Actor): UpdatedLog => (tx, { role, previousRole, replacedDefaultRoleId }) => {
  const pickSet = (from: DriveRole) => ({
    ...(input.name !== undefined && { name: from.name }),
    ...(input.description !== undefined && { description: from.description }),
    ...(input.color !== undefined && { color: from.color }),
    ...(input.isDefault !== undefined && { isDefault: from.isDefault }),
  });
  return logRoleActivityWithTx(tx, userId, 'update', {
    roleId: role.id,
    roleName: role.name,
    driveId: role.driveId,
    replacedDefaultRoleId,
    fields: pickSet(role),
    previousFields: pickSet(previousRole),
    ...((input.permissions !== undefined || input.permissionsPatch !== undefined) && {
      permissions: role.permissions,
      previousPermissions: previousRole.permissions,
    }),
    ...(input.driveWidePermissions !== undefined && {
      driveWidePermissions: role.driveWidePermissions ?? null,
      previousDriveWidePermissions: previousRole.driveWidePermissions ?? null,
    }),
  }, actor);
};

export const logRoleDeleted = (userId: string, actor: Actor): DeletedLog => (tx, role) =>
  logRoleActivityWithTx(tx, userId, 'delete', {
    roleId: role.id,
    roleName: role.name,
    driveId: role.driveId,
    previousFields: fieldsOf(role),
    previousPermissions: role.permissions,
    previousDriveWidePermissions: role.driveWidePermissions ?? null,
  }, actor);
