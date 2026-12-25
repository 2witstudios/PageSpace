/**
 * Account Repository - Clean seam for account operations
 *
 * Provides testable boundary for account-related database operations.
 * Tests should mock this repository, not the ORM chains.
 */

import { db } from '@pagespace/db/db';
import { and, eq, isNull, sql } from '@pagespace/db/operators';
import { users } from '@pagespace/db/schema/auth';
import { drives } from '@pagespace/db/schema/core';
import { driveMembers } from '@pagespace/db/schema/members';
import { organizations } from '@pagespace/db/schema/organizations';
import { lockUnpublishedDrives } from './still-published';
import { deleteConversationsForDrive } from './conversation-cleanup';
import { decryptUserRow } from '../auth/user-repository';
import { LeaveOrganizationRefusedError, computeReattributionAuditEvents, leaveAllOrganizations, reassignLedOrgDrives, type ComputeReattribution } from '../organizations/leave';
import { leaveAuditEvents } from '../organizations/org-events';
import { ownerLeftAutomationAuditEvents, prepareAutomationsForAccountDeletion, type OwnerLeftAutomation } from '../organizations/automation-ownership';
import { transactionWithOrgAudit } from '../audit/org-audit';
import { recordDepartureSuppressions } from '../organizations/departure-suppression';
import { createAnonymizedActorEmail } from '../compliance/anonymize';

export interface UserAccount {
  id: string;
  email: string;
  image: string | null;
  stripeCustomerId: string | null;
  /** Set when the account has ever signed in with Apple. */
  appleId: string | null;
}

export interface OwnedDrive {
  id: string;
  name: string;
}

export interface DriveMemberCount {
  driveId: string;
  memberCount: number;
}

export const accountRepository = {
  /**
   * Find user by ID with fields needed for account deletion
   */
  findById: async (userId: string): Promise<UserAccount | null> => {
    const user = await db.query.users.findFirst({
      where: eq(users.id, userId),
      columns: {
        id: true,
        email: true,
        image: true,
        stripeCustomerId: true,
        appleId: true,
      },
    });

    // Decrypt PII at the edge so the email confirmation + erasure payload use plaintext.
    return user ? decryptUserRow(user) : null;
  },

  /**
   * Get the personal drives owned by a user. Org drives the user leads are not theirs to
   * dispose of: deleteUser reassigns them to the org Owner (Spec O-7).
   */
  getOwnedDrives: async (userId: string): Promise<OwnedDrive[]> => {
    return db.query.drives.findMany({
      where: and(eq(drives.ownerId, userId), isNull(drives.orgId)),
      columns: {
        id: true,
        name: true,
      },
    });
  },

  /** Refuse erasure while the subject owns an organization; caller holds the subject's user-row lock. */
  assertMayLodgeErasure: async (userId: string, executor: Pick<typeof db, 'select'>): Promise<void> => {
    const [owned] = await executor.select({ id: organizations.id }).from(organizations).where(eq(organizations.ownerId, userId)).limit(1);
    if (owned) throw new LeaveOrganizationRefusedError(owned.id, 'OWNER_MUST_TRANSFER');
  },

  /**
   * Names of the organizations the user owns. An org Owner cannot delete their account (ORG-6):
   * every erasure entry point refuses on a non-empty list BEFORE destroying anything, since
   * deleteUser would otherwise refuse only at the very end, after the rest was erased.
   */
  getOwnedOrganizationNames: async (userId: string): Promise<string[]> => {
    const rows = await db
      .select({ name: organizations.name })
      .from(organizations)
      .where(eq(organizations.ownerId, userId));
    return rows.map((r) => r.name);
  },

  /**
   * Get member count for a drive. GUEST rows (redeemed page share links) are
   * not members, so a drive shared only with guests counts as solo.
   */
  getDriveMemberCount: async (driveId: string): Promise<number> => {
    const result = await db
      .select({ count: sql<number>`count(*) filter (where ${driveMembers.role} <> 'GUEST')` })
      .from(driveMembers)
      .where(eq(driveMembers.driveId, driveId));

    return Number(result[0]?.count || 0);
  },

  /**
   * Delete a drive by ID. Refused with DriveStillPublishedError while the drive has published pages.
   *
   * Takes the drive's chat history with it, explicitly and first: the drive
   * cascade reaches `pages` and `drive_members` but NOT `conversations`, whose
   * `contextId` has never been a foreign key. The `chat_messages.pageId`
   * cascade that used to make this automatic went with the table in 0253.
   */
  deleteDrive: async (driveId: string): Promise<void> => {
    await db.transaction(async (tx) => {
      await lockUnpublishedDrives(tx, [driveId]);
      await deleteConversationsForDrive(tx, driveId);
      await tx.delete(drives).where(eq(drives.id, driveId));
    });
  },

  /**
   * Delete a user by ID.
   *
   * drives.ownerId cascades, so the user first leaves every org and any org drive they still
   * lead is reassigned to its org Owner, in the same transaction as the delete (Spec O-7, O-8).
   * An org Owner is refused (LeaveOrganizationRefusedError) and nothing changes: ownership
   * transfers first (ORG-6). The audit actor is the anonymized address, since this runs after
   * the erasure has anonymized the user's activity.
   *
   * Refused with DriveStillPublishedError while a drive that would go along has published pages.
   */
  deleteUser: async (userId: string): Promise<void> => {
    await transactionWithOrgAudit(async (tx, audit) => {
      // [D-OW-28] The departing member's environments and apps go to each drive's lead, and [D-OW-36] their
      // org-drive automations are disabled and flagged, never deleted: all audited with the deletion.
      const reattributed: ComputeReattribution[] = [];
      const ownerLeft: OwnerLeftAutomation[] = [];
      const options = {
        reason: 'account_deleted' as const,
        actor: { actorEmail: createAnonymizedActorEmail(userId), actorDisplayName: 'Deleted User' },
        collectReattributed: reattributed,
        collectOwnerLeft: ownerLeft,
      };
      const orgsLeft = await leaveAllOrganizations(userId, tx, options);
      await lockUnpublishedDrives(tx, await personalDriveIds(tx, userId));
      // A lead who is somehow no longer a member of the drive's org still must not take it.
      await reassignLedOrgDrives(userId, tx, options);
      // [D-OW-36] Every org drive's automation they made (in orgs they had already left, or as a guest
      // creator, too) is flagged, the trigger anchors they created are handed to the drive's lead, and a
      // personal drive's automations go with the account as before. The users delete then clears the
      // creator columns (SET NULL): an owner-left automation keeps nothing of theirs.
      ownerLeft.push(...await prepareAutomationsForAccountDeletion(tx, userId));
      // [D-OW-27] Their departure records go with the user row; each org they left keeps only a keyed
      // hash of the address, so a new account with it is not auto-joined back (SEC-1).
      await recordDepartureSuppressions(tx, userId);
      await tx.delete(users).where(eq(users.id, userId));
      // AUD-1, committed with the deletion. No actor: the account no longer exists to be named (the audit row's user
      // reference would point at a deleted user); the person is the event's resource.
      await audit(
        ...orgsLeft.flatMap(({ orgId, reassigned }) => leaveAuditEvents({ orgId, userId, eventType: 'org.member.left', reason: 'account_deleted', reassigned })),
        ...computeReattributionAuditEvents(reattributed),
        ...ownerLeftAutomationAuditEvents(ownerLeft),
      );
    });
  },

  /**
   * Delete the solo drives the user owns, or none of them: with a multi-member drive among them nothing is deleted
   * and its name is returned (caller should abort).
   *
   * `removeSites` removes one drive's public files. That can take long, so it runs outside the transaction, once all
   * drives may be deleted. The members are counted again under lock before anything is deleted, so a drive someone
   * joined meanwhile stays. When `removeSites` throws, no drive is deleted.
   */
  checkAndDeleteSoloDrives: async (
    userId: string,
    removeSites: (driveId: string) => Promise<void>,
  ): Promise<{ multiMemberDriveNames: string[] }> => {
    const before = await splitOwnedDrives(db, userId);
    if (before.multiMemberDriveNames.length > 0) return { multiMemberDriveNames: before.multiMemberDriveNames };
    for (const driveId of before.soloDriveIds) await removeSites(driveId);

    return db.transaction(async (tx) => {
      await lockUnpublishedDrives(tx, await personalDriveIds(tx, userId));
      const { multiMemberDriveNames, soloDriveIds } = await splitOwnedDrives(tx, userId);
      if (multiMemberDriveNames.length > 0) return { multiMemberDriveNames };

      // Chat history first, while the drive's pages still exist to trace the page-scoped threads through (the drive
      // cascade does not reach `conversations`).
      for (const driveId of soloDriveIds) {
        await deleteConversationsForDrive(tx, driveId);
        await tx.delete(drives).where(eq(drives.id, driveId));
      }
      return { multiMemberDriveNames: [] };
    });
  },
};

async function personalDriveIds(executor: Pick<typeof db, 'select'>, userId: string): Promise<string[]> {
  const rows = await executor.select({ id: drives.id }).from(drives).where(and(eq(drives.ownerId, userId), isNull(drives.orgId)));
  return rows.map((row) => row.id);
}

/** The user's personal drives, split by whether anyone else is a member. GUEST rows are not (see getDriveMemberCount). */
async function splitOwnedDrives(executor: Pick<typeof db, 'select'>, userId: string): Promise<{ multiMemberDriveNames: string[]; soloDriveIds: string[] }> {
  const rows = await executor
    .select({ id: drives.id, name: drives.name, members: sql<number>`count(${driveMembers.id}) filter (where ${driveMembers.role} <> 'GUEST')` })
    .from(drives)
    .leftJoin(driveMembers, eq(driveMembers.driveId, drives.id))
    .where(and(eq(drives.ownerId, userId), isNull(drives.orgId)))
    .groupBy(drives.id);
  const shared = (row: { members: number }) => Number(row.members) > 1;
  return {
    multiMemberDriveNames: rows.filter(shared).map((row) => row.name),
    soloDriveIds: rows.filter((row) => !shared(row)).map((row) => row.id),
  };
}

export type AccountRepository = typeof accountRepository;
