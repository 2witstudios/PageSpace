import { canPrincipalEditPage, canPrincipalViewPage, isPrincipalDriveOwnerOrAdmin } from '@/lib/auth/principal-permissions';
import { unpublishTrashed } from '@/lib/canvas/find-still-published';
import { trashedSiteFields } from '@/lib/canvas/still-published';
import { NextResponse } from 'next/server';
import { OpenRoleFloorError, guardOpenRoleFloor } from '@pagespace/lib/organizations/open-role-floor';
import { admitReentry } from '@pagespace/lib/permissions/guest-holds';
import { db } from '@pagespace/db/db';
import { eq, inArray } from '@pagespace/db/operators';
import { driveBackups, driveBackupPermissions, driveBackupMembers, driveBackupRoles } from '@pagespace/db/schema/versioning';
import { pagePermissions, driveMembers, driveRoles } from '@pagespace/db/schema/members';
import { authenticateRequestWithOptions, isAuthError } from '@/lib/auth';

import { auditRequest } from '@pagespace/lib/audit/audit-log';
import { createChangeGroupId, inferChangeGroupType } from '@pagespace/lib/monitoring/change-group';
import { loggers } from '@pagespace/lib/logging/logger-config';
import { fetchAndComputeRestoreDiff } from '@/services/api/restore-diff-service';
import { planPageRestoreOps, applyPageRestoreOps } from '@/services/api/restore-pages-service';
import {
  planPermissionRestoreOps,
  planMemberRestoreOps,
  planRoleRestoreOps,
  applyPermRestoreOps,
  type RestoreAdmission,
  revokeAgentGrantsOfRemovedMembers,
} from '@/services/api/restore-permissions-service';
import { closeLostAccessAfterRestore } from '@/services/api/rollback/close-lost-access';
import { RemovedRolesInUseError, findRemovedRolesInUse, namesOf } from '@/services/api/restore-removed-roles';
import { ROLE_IN_USE_CODE } from '@pagespace/lib/permissions/role-holders-core';
import { runPreRestoreSnapshot } from '@/services/api/restore-backup-service';
import { guardDriveAccess, isOrgLapsedError } from '@pagespace/lib/permissions/org-lapse-guard';
import { orgLapsedResponse } from '@/lib/orgs/org-lapsed-response';
import { actorFromAuth, deniedResponse } from '@/lib/auth/request-actor';

const AUTH_OPTIONS = { allow: ['session'] as const, requireCSRF: true };

// ?confirmed=true: the person has seen who holds the roles that are not in the backup. Without it, 409 with the counts.
export async function POST(
  request: Request,
  context: { params: Promise<{ driveId: string; backupId: string }> },
) {
  const { driveId, backupId } = await context.params;
  const auth = await authenticateRequestWithOptions(request, AUTH_OPTIONS);
  if (isAuthError(auth)) {
    return auth.error;
  }

  try {
    // 1. Permission check
    const isAdmin = await isPrincipalDriveOwnerOrAdmin(auth, driveId);
    if (!isAdmin) {
      return deniedResponse(actorFromAuth(auth), driveId, NextResponse.json({ error: 'Access denied' }, { status: 403 }));
    }

    // 2. Load and validate backup
    const backup = await db.query.driveBackups.findFirst({
      where: eq(driveBackups.id, backupId),
    });

    if (!backup || backup.driveId !== driveId) {
      return NextResponse.json({ error: 'Backup not found' }, { status: 400 });
    }

    // 3. Backup must be ready
    if (backup.status !== 'ready') {
      return NextResponse.json({ error: 'Backup is not in a ready state' }, { status: 409 });
    }

    const confirmed = new URL(request.url).searchParams.get('confirmed') === 'true';
    if (!confirmed) {
      const inUse = await findRemovedRolesInUse(db, driveId, backupId);
      if (inUse.length > 0) throw new RemovedRolesInUseError(inUse);
    }

    // 4. Pre-restore snapshot (outside transaction — must survive even if restore rolls back)
    const snapshot = await runPreRestoreSnapshot(driveId, actorFromAuth(auth), backupId);
    if (!snapshot.success) {
      loggers.api.error('Pre-restore snapshot failed', new Error(snapshot.error));
      return NextResponse.json(
        { error: 'Pre-restore snapshot failed before restore could begin' },
        { status: 500 },
      );
    }

    const changeGroupId = createChangeGroupId();
    const changeGroupType = inferChangeGroupType({ isAiGenerated: false });

    // 5. Restore transaction
    let trashedIds: string[] = [];
    let memberIds: string[] = [];
    const counts = await db.transaction(async tx => {
      const diffResult = await fetchAndComputeRestoreDiff(backupId, driveId, tx as never);
      if (!diffResult.ok) throw new Error(`Failed to compute diff: ${diffResult.reason}`);
      const { diff, backupPageMap } = diffResult;
      trashedIds = diff.toOrphan.map(p => p.pageId);

      // Include unchanged pages so their ACLs are also replaced — page hashes
      // don't capture permissions, so a page with unchanged content can still
      // have stale ACLs from after the backup was taken.
      const affectedPageIds = [
        ...diff.toCreate.map(p => p.pageId),
        ...diff.toOverwrite.map(p => p.pageId),
        ...diff.toOrphan.map(p => p.pageId),
        ...diff.unchanged.map(p => p.pageId),
      ];

      // Fetch backup and current perm/member/role data in parallel before applying writes
      const [
        backupPermRows,
        backupMemberRows,
        backupRoleRows,
        currentPermRows,
        currentMemberRows,
        currentRoleRows,
      ] = await Promise.all([
        tx.select({
          pageId: driveBackupPermissions.pageId,
          userId: driveBackupPermissions.userId,
          canView: driveBackupPermissions.canView,
          canEdit: driveBackupPermissions.canEdit,
          canShare: driveBackupPermissions.canShare,
          canDelete: driveBackupPermissions.canDelete,
          grantedBy: driveBackupPermissions.grantedBy,
          note: driveBackupPermissions.note,
          expiresAt: driveBackupPermissions.expiresAt,
        }).from(driveBackupPermissions).where(eq(driveBackupPermissions.backupId, backupId)),
        tx.select({
          userId: driveBackupMembers.userId,
          role: driveBackupMembers.role,
          customRoleId: driveBackupMembers.customRoleId,
          invitedBy: driveBackupMembers.invitedBy,
          invitedAt: driveBackupMembers.invitedAt,
          acceptedAt: driveBackupMembers.acceptedAt,
        }).from(driveBackupMembers).where(eq(driveBackupMembers.backupId, backupId)),
        tx.select({
          roleId: driveBackupRoles.roleId,
          name: driveBackupRoles.name,
          description: driveBackupRoles.description,
          color: driveBackupRoles.color,
          isDefault: driveBackupRoles.isDefault,
          permissions: driveBackupRoles.permissions,
          driveWidePermissions: driveBackupRoles.driveWidePermissions,
          position: driveBackupRoles.position,
        }).from(driveBackupRoles).where(eq(driveBackupRoles.backupId, backupId)),
        affectedPageIds.length > 0
          ? tx.select({ pageId: pagePermissions.pageId, userId: pagePermissions.userId })
              .from(pagePermissions)
              .where(inArray(pagePermissions.pageId, affectedPageIds))
          : Promise.resolve([] as { pageId: string; userId: string }[]),
        tx.select({ userId: driveMembers.userId }).from(driveMembers).where(eq(driveMembers.driveId, driveId)),
        tx.select({ roleId: driveRoles.id }).from(driveRoles).where(eq(driveRoles.driveId, driveId)),
      ]);

      memberIds = currentMemberRows.map(({ userId }) => userId);

      const ops = planPageRestoreOps(diff, backupPageMap);
      await applyPageRestoreOps(ops, driveId, auth.userId, backupId, changeGroupId, changeGroupType, tx as never);

      const permOps = planPermissionRestoreOps(backupPermRows as never[], currentPermRows, affectedPageIds);
      const memberOps = planMemberRestoreOps(backupMemberRows as never[], currentMemberRows);
      const roleOps = planRoleRestoreOps(backupRoleRows as never[], currentRoleRows);

      // POL-6: restoring roles may change an Open org drive's default role; judged against the org's floor, and a
      // refusal rolls the whole restore back.
      // POL-2 (independent review of #2762, P1-3): a backup taken while the org allowed guests must not bring an
      // outsider back once it does not; each person the restore puts back is asked in this transaction.
      const admit: RestoreAdmission = async ({ userId, member, grants }) =>
        (await admitReentry(tx, {
          driveId,
          userId,
          member,
          // Each grant keeps its expiry, so a queued one never outlives it and an expired one is never queued.
          grants: grants.map((g) => ({ ...g, expiresAt: g.expiresAt instanceof Date || typeof g.expiresAt === 'string' ? g.expiresAt : null })),
          requestedBy: auth.userId,
        })).outcome;
      // [D-OW-33] while the drive's org is lapsed a restore may only restrict: if putting the backup's members, grants
      // and roles back gives anyone more than they hold now, guardDriveAccess refuses (OrgLapsedError) and the whole
      // restore rolls back (402).
      const { removedRoles, skippedMembers, skippedPermissions, refusedByGuestPolicy, queuedForApproval, notPutBack } = await guardDriveAccess(tx, driveId, {}, (sp) =>
        guardOpenRoleFloor(sp, driveId, async () => {
          const held = await findRemovedRolesInUse(sp, driveId, backupId, { lock: true });
          if (held.length > 0 && !confirmed) throw new RemovedRolesInUseError(held);
          return { removedRoles: held, ...(await applyPermRestoreOps(permOps, memberOps, roleOps, driveId, sp as never, admit)) };
        }));
      await revokeAgentGrantsOfRemovedMembers(tx, driveId, memberOps, skippedMembers, notPutBack);

      return {
        pagesCreated: diff.toCreate.length,
        pagesOverwritten: diff.toOverwrite.length,
        pagesOrphaned: diff.toOrphan.length,
        skippedMembers,
        skippedPermissions,
        refusedByGuestPolicy,
        queuedForApproval,
        removedRoles,
        notPutBack,
      };
    });

    await closeLostAccessAfterRestore(driveId, memberIds);

    // Pages the backup doesn't have went to the trash: off the public site with them, as with any move to the trash.
    const site = await unpublishTrashed(trashedIds, {
      below: false,
      canView: (id) => canPrincipalViewPage(auth, id),
      canEdit: (id) => canPrincipalEditPage(auth, id),
    });

    // 6. Audit
    auditRequest(request, {
      eventType: 'data.write',
      userId: auth.userId,
      resourceType: 'drive',
      resourceId: driveId,
      details: { operation: 'restore_backup', backupId, removedRoles: counts.removedRoles, notPutBack: counts.notPutBack },
    });

    // The restore is done by now: names that can't be read must not make it look failed.
    const notPutBackNames = await namesOf(counts.notPutBack).catch((error: unknown) => {
      loggers.api.error('Could not read who a restore did not put back', error as Error);
      return [];
    });

    return NextResponse.json({
      preRestoreBackupId: snapshot.preRestoreBackupId,
      counts,
      notPutBackNames,
      ...trashedSiteFields(site),
    });
  } catch (error) {
    if (error instanceof RemovedRolesInUseError) {
      return NextResponse.json({ error: error.message, code: ROLE_IN_USE_CODE, roles: error.roles }, { status: 409 });
    }
    if (isOrgLapsedError(error)) return orgLapsedResponse();
    if (error instanceof OpenRoleFloorError) {
      return NextResponse.json({ error: error.message, code: error.code, policy: error.policy }, { status: error.status });
    }
    loggers.api.error('Restore failed', error as Error);
    return NextResponse.json({ error: 'Restore failed — drive is unchanged' }, { status: 500 });
  }
}
