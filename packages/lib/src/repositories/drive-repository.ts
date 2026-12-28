/**
 * Drive Repository - Clean seam for drive operations
 *
 * Provides testable boundary for drive-related database operations.
 * Tests should mock this repository, not the ORM chains.
 */

import { db } from '@pagespace/db/db';
import { eq, and } from '@pagespace/db/operators';
import { drives, type OrgDriveVisibility } from '@pagespace/db/schema/core';
import { loadDriveLeadAuthority, type DriveLeadAction } from '../permissions/drive-relationship-loader';
import type { AccessActor } from '../permissions/access-actor';
import { passOverRunsMissedInTrash } from '../services/trashed-drive-workflows';
import { disableTriggersOfTrashedDrive } from '../services/trashed-task-triggers';

// Types for repository operations
export interface DriveRecord {
  id: string;
  name: string;
  slug: string;
  ownerId: string;
  kind: 'STANDARD' | 'HOME';
  isTrashed: boolean;
  trashedAt: Date | null;
  orgId: string | null;
  orgVisibility: OrgDriveVisibility;
}

export interface DriveBasic {
  id: string;
  ownerId: string;
}

export const driveRepository = {
  /**
   * Find a drive by ID
   */
  findById: async (driveId: string): Promise<DriveRecord | null> => {
    const drive = await db.query.drives.findFirst({
      where: eq(drives.id, driveId),
    });

    return drive as DriveRecord | null;
  },

  /**
   * Find a drive by ID with basic info (for permission checks)
   */
  findByIdBasic: async (driveId: string): Promise<DriveBasic | null> => {
    const [drive] = await db
      .select({ id: drives.id, ownerId: drives.ownerId })
      .from(drives)
      .where(eq(drives.id, driveId));

    return drive ?? null;
  },

  /**
   * Find a drive a user may take a lead-only action on (loadDriveLeadAuthority): its lead, or, on an
   * org-owned drive, an org Owner or Admin (audited). Null otherwise.
   */
  findByIdForLeadAction: async (
    driveId: string,
    actor: AccessActor,
    action: DriveLeadAction
  ): Promise<DriveRecord | null> => {
    const drive = await db.query.drives.findFirst({
      where: eq(drives.id, driveId),
    });
    if (!drive) return null;

    const authority = await loadDriveLeadAuthority(actor, drive, action);
    return authority.allowed ? (drive as DriveRecord) : null;
  },

  /**
   * Trash a drive (soft delete), and switch off the triggers of the tasks in it
   */
  trash: async (driveId: string): Promise<void> => {
    await db.transaction(async (tx) => {
      await tx
        .update(drives)
        .set({
          isTrashed: true,
          trashedAt: new Date(),
          updatedAt: new Date(),
        })
        .where(eq(drives.id, driveId));
      await disableTriggersOfTrashedDrive(tx, driveId);
    });
  },

  /**
   * Restore a drive from trash. Its schedules go on from now
   */
  restore: async (
    driveId: string
  ): Promise<{ id: string; name: string; slug: string }> => {
    return db.transaction(async (tx) => {
      const [restoredDrive] = await tx
        .update(drives)
        .set({
          isTrashed: false,
          trashedAt: null,
          updatedAt: new Date(),
        })
        .where(eq(drives.id, driveId))
        .returning({ id: drives.id, name: drives.name, slug: drives.slug });
      await passOverRunsMissedInTrash(tx, driveId);

      return restoredDrive;
    });
  },
};

export type DriveRepository = typeof driveRepository;
