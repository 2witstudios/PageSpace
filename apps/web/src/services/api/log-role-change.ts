/**
 * The log entry of a change to one role, the same wherever it is made. Undoing the change writes the recorded values
 * back, so an entry holds what the change set and nothing else.
 */
import { logRoleActivity } from '@pagespace/lib/monitoring/activity-logger';
import type { createDriveRole, DriveRole, updateDriveRole, UpdateRoleInput } from '@pagespace/lib/services/drive-role-service';

type Actor = Parameters<typeof logRoleActivity>[3];
const fieldsOf = ({ name, description, color, isDefault, position }: DriveRole) => ({ name, description, color, isDefault, position });

export function logRoleCreated(userId: string, { role, replacedDefaultRoleId }: Awaited<ReturnType<typeof createDriveRole>>, actor: Actor): void {
  logRoleActivity(userId, 'create', {
    roleId: role.id,
    roleName: role.name,
    driveId: role.driveId,
    replacedDefaultRoleId,
    fields: fieldsOf(role),
    permissions: role.permissions,
    driveWidePermissions: role.driveWidePermissions ?? null,
  }, actor);
}

export function logRoleUpdated(
  userId: string,
  input: UpdateRoleInput,
  { role, previousRole, replacedDefaultRoleId }: Awaited<ReturnType<typeof updateDriveRole>>,
  actor: Actor,
): void {
  const pickSet = (from: DriveRole) => ({
    ...(input.name !== undefined && { name: from.name }),
    ...(input.description !== undefined && { description: from.description }),
    ...(input.color !== undefined && { color: from.color }),
    ...(input.isDefault !== undefined && { isDefault: from.isDefault }),
  });
  logRoleActivity(userId, 'update', {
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
}

export function logRoleDeleted(userId: string, role: DriveRole, actor: Actor): void {
  logRoleActivity(userId, 'delete', {
    roleId: role.id,
    roleName: role.name,
    driveId: role.driveId,
    previousFields: fieldsOf(role),
    previousPermissions: role.permissions,
    previousDriveWidePermissions: role.driveWidePermissions ?? null,
  }, actor);
}
