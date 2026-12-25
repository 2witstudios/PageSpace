import { z } from 'zod';
import { db } from '@pagespace/db/db'
import { eq } from '@pagespace/db/operators'
import { drives } from '@pagespace/db/schema/core'
import { isDriveLead, mayReceivePersonalDrive } from '@pagespace/lib/permissions/drive-relationship';
import { loadUserDriveRelationships } from '@pagespace/lib/permissions/drive-relationship-loader';
import { isHomeDrive, homeDriveActionError } from '@pagespace/lib/services/drive-guards';
import { loggers } from '@pagespace/lib/logging/logger-config';
import { auditRequest } from '@pagespace/lib/audit/audit-log';
import { authenticateRequestWithOptions, isAuthError } from '@/lib/auth';
import { getActorInfo, logDriveActivity } from '@pagespace/lib/monitoring/activity-logger';
import { deleteConversationsForDrive } from '@pagespace/lib/repositories/conversation-cleanup';
import { transferPersonalDriveInTx } from '@pagespace/lib/services/personal-drive-transfer';
import { actorFromAuth } from '@/lib/auth/request-actor';
import { callDriveAvatarStorage, mintDriveAvatarToken } from '@/lib/drives/drive-avatar-storage';
import { DriveStillPublishedError, lockUnpublishedDrives } from '@pagespace/lib/repositories/still-published';
import { purgeDriveSites } from '@/lib/drives/drive-trash-sites';

const handleDriveBodySchema = z.object({
  driveId: z.string().optional(),
  action: z.string().optional(),
  newOwnerId: z.string().optional(),
});

const AUTH_OPTIONS = { allow: ['session'] as const, requireCSRF: true };

export async function POST(req: Request) {
  const auth = await authenticateRequestWithOptions(req, AUTH_OPTIONS);
  if (isAuthError(auth)) {
    return auth.error;
  }
  const userId = auth.userId;

  try {
    // Typed at the boundary: `newOwnerId` reaches a membership lookup, so an untyped body never does (D-OW-45).
    const parsed = handleDriveBodySchema.safeParse(await req.json().catch(() => null));
    if (!parsed.success) {
      return Response.json({ error: 'Drive ID and action are required' }, { status: 400 });
    }
    const { driveId, action, newOwnerId } = parsed.data;

    // Validate inputs
    if (!driveId || !action) {
      return Response.json({ error: 'Drive ID and action are required' }, { status: 400 });
    }

    if (!['delete', 'transfer'].includes(action)) {
      return Response.json({ error: 'Invalid action. Must be "delete" or "transfer"' }, { status: 400 });
    }

    if (action === 'transfer' && !newOwnerId) {
      return Response.json({ error: 'New owner ID is required for transfer action' }, { status: 400 });
    }

    // Verify the drive exists and user is the owner
    const drive = await db.query.drives.findFirst({
      where: eq(drives.id, driveId),
      columns: {
        id: true,
        ownerId: true,
        name: true,
        kind: true,
        orgId: true,
        orgVisibility: true,
      },
    });

    if (!drive) {
      return Response.json({ error: 'Drive not found' }, { status: 404 });
    }

    if (!isDriveLead(userId, drive)) {
      return Response.json({ error: 'You are not the owner of this drive' }, { status: 403 });
    }

    // An org drive is the org's, not the lead's: it is neither deleted nor handed to a drive
    // admin here. Account deletion reassigns its lead to the org Owner (Spec O-7).
    if (drive.orgId) {
      return Response.json(
        { error: 'This drive belongs to an organization. When you delete your account, the organization Owner becomes its lead.' },
        { status: 409 }
      );
    }

    // Home stays bound to its owner. Deleting it here is allowed: this route is
    // account-deletion prep, where the FK cascade would remove Home anyway.
    if (action === 'transfer' && isHomeDrive(drive)) {
      return Response.json({ error: homeDriveActionError(drive, 'transfer') }, { status: 403 });
    }

    if (action === 'transfer' && newOwnerId) {
      // Verify the new owner is an *accepted* admin in the drive. A pending
      // admin (acceptedAt IS NULL) must not receive ownership — they have
      // never authenticated to the drive and cannot consent. Closes Review C2.
      // The org-aware membership reads ACCEPTED rows only; only an effective ADMIN qualifies.
      // A THIRD-PARTY membership fact (the new owner is not the caller): no credential of theirs is involved.
      const newOwner = (await loadUserDriveRelationships(newOwnerId, [drive])).get(drive.id);

      if (!mayReceivePersonalDrive(newOwner)) {
        return Response.json(
          { error: 'The new owner must be an admin of the drive' },
          { status: 400 }
        );
      }

      // transferPersonalDriveInTx decides again on the locked drive row, and moves the stored bytes with the owner.
      // Imago needs nothing here (IMG-10.10).
      const transfer = await db.transaction((tx) => transferPersonalDriveInTx(tx, { driveId, fromUserId: userId, toUserId: newOwnerId }));
      if (!transfer.ok) {
        return Response.json({ error: 'This drive changed while the transfer was being made. Reload and try again.' }, { status: 409 });
      }

      // Log activity for audit trail
      const actorInfo = await getActorInfo(userId);
      logDriveActivity(userId, 'ownership_transfer', {
        id: driveId,
        name: drive.name,
      }, {
        ...actorInfo,
        previousValues: { ownerId: userId },
        newValues: { ownerId: newOwnerId },
      });

      loggers.auth.info(`Drive ownership transferred: ${driveId} from ${userId} to ${newOwnerId}`);

      auditRequest(req, { eventType: 'data.write', userId, resourceType: 'drive', resourceId: driveId, details: { operation: 'ownership_transfer', newOwnerId } });

      return Response.json({
        success: true,
        message: 'Drive ownership transferred successfully',
        action: 'transfer',
      });
    }

    if (action === 'delete') {
      // Delete the drive (CASCADE will handle members and pages). Chat history
      // is NOT part of that cascade — `conversations.contextId` is not a
      // foreign key — so it goes first, explicitly, while the drive's pages
      // still exist to be traced through. This route is account-deletion prep,
      // which makes it an Article 17 path: leaving conversations behind would
      // strand their messages and `ai_stream_sessions.parts` content.
      // Minted while the drive still exists, so its image folder can be emptied once it is gone.
      const avatarToken = await mintDriveAvatarToken(driveId, actorFromAuth(auth)).catch(() => null);
      // Its public files first, while its rows still say where they are. A failure keeps the drive, to try again.
      try {
        await purgeDriveSites(driveId);
      } catch (error) {
        loggers.auth.error('Drive not deleted: its published site could not be removed', error as Error, { driveId });
        return Response.json({ error: "The drive's published site couldn't be removed, so the drive was not deleted. Try again in a moment." }, { status: 503 });
      }
      await db.transaction(async (tx) => {
        await lockUnpublishedDrives(tx, [driveId]);
        await deleteConversationsForDrive(tx, driveId);
        await tx.delete(drives).where(eq(drives.id, driveId));
      });
      if (avatarToken) {
        // Best effort: the drive is already gone; a leftover file is logged, never a failed delete.
        const removed = await callDriveAvatarStorage(driveId, avatarToken, { method: 'DELETE' }).catch((error: unknown) => error);
        if (!(removed instanceof Response) || !removed.ok) loggers.auth.warn('Drive avatar folder was not removed', { driveId });
      }

      loggers.auth.info(`Drive deleted during account deletion preparation: ${driveId} by ${userId}`);

      auditRequest(req, { eventType: 'data.delete', userId, resourceType: 'drive', resourceId: driveId, details: { operation: 'drive_delete' } });

      return Response.json({
        success: true,
        message: 'Drive deleted successfully',
        action: 'delete',
      });
    }

    return Response.json({ error: 'Invalid action' }, { status: 400 });
  } catch (error) {
    if (error instanceof DriveStillPublishedError) {
      return Response.json({ error: 'A page was published in this drive just now, so the drive was not deleted. Try again.' }, { status: 409 });
    }
    loggers.auth.error('Error handling drive:', error as Error);
    return Response.json({ error: 'Failed to handle drive' }, { status: 500 });
  }
}
