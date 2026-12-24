import { db } from '@pagespace/db/db'
import { and, eq, isNotNull } from '@pagespace/db/operators'
import { users } from '@pagespace/db/schema/auth'
import { driveMembers } from '@pagespace/db/schema/members'
import { decryptField } from '../encryption/field-crypto'
import { isGuestRole } from '../permissions/guest-role'

export interface DriveInvitation {
  /** Who added them; null when that person's account is gone. */
  invitedBy: string | null
}

/**
 * How the person came to be in this drive, when somebody else added them and they accepted; else null.
 * Someone only shared a page of it is a guest, not a member, so they were not added to it.
 */
export async function getDriveInvitation(userId: string, driveId: string): Promise<DriveInvitation | null> {
  const [row] = await db
    .select({ role: driveMembers.role, invitedBy: driveMembers.invitedBy, name: users.name })
    .from(driveMembers)
    .leftJoin(users, eq(users.id, driveMembers.invitedBy))
    .where(and(eq(driveMembers.driveId, driveId), eq(driveMembers.userId, userId), isNotNull(driveMembers.acceptedAt)))
    .limit(1)
  if (!row || isGuestRole(row.role) || row.invitedBy === userId) return null
  return { invitedBy: row.name === null ? null : await decryptField(row.name) }
}
