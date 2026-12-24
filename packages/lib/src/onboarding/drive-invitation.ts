import { db } from '@pagespace/db/db'
import { eq } from '@pagespace/db/operators'
import { users } from '@pagespace/db/schema/auth'
import { decryptField } from '../encryption/field-crypto'
import { acceptedInvitationTo } from '../permissions/membership-queries'

export interface DriveInvitation {
  /** Who added them; null when that person's account is gone. */
  invitedBy: string | null
}

/** How the person came to be in this drive, when somebody else added them and they accepted; else null. */
export async function getDriveInvitation(userId: string, driveId: string): Promise<DriveInvitation | null> {
  const invitation = await acceptedInvitationTo(driveId, userId)
  if (!invitation || invitation.invitedBy === userId) return null
  if (invitation.invitedBy === null) return { invitedBy: null }
  const [inviter] = await db.select({ name: users.name }).from(users).where(eq(users.id, invitation.invitedBy)).limit(1)
  return { invitedBy: inviter?.name ? await decryptField(inviter.name) : null }
}
