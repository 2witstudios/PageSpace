import { db } from '@pagespace/db/db'
import { eq, and, inArray, desc, sql } from '@pagespace/db/operators'
import { drives, pages } from '@pagespace/db/schema/core'
import { isSheetType } from '@pagespace/lib/sheets/sheet';
import { readSheetDocument } from '@pagespace/lib/sheets/store';
import { PageType } from '@pagespace/lib/utils/enums';
import { pagePermissions, driveMembers, driveRoles } from '@pagespace/db/schema/members'
import { files } from '@pagespace/db/schema/storage'
import { driveBackups, driveBackupPages, driveBackupPermissions, driveBackupMembers, driveBackupRoles, driveBackupFiles } from '@pagespace/db/schema/versioning';
import { isDriveOwnerOrAdmin } from '@pagespace/lib/permissions/permissions';
import { getAdministeredDriveIds } from '@pagespace/lib/permissions/member-drives';
import { createChangeGroupId, inferChangeGroupType } from '@pagespace/lib/monitoring/change-group';
import { computePageStateHash, createPageVersion } from '@pagespace/lib/services/page-version-service'
import { hashWithPrefix } from '@pagespace/lib/utils/hash-utils';
import { detectPageContentFormat } from '@pagespace/lib/content/page-content-format';
import type { AccessActor } from '@pagespace/lib/permissions/access-actor';
import { BACKUP_WITHHELD_METADATA_KEY, withheldBackupPages, type BackupWithheld } from './backup-sign-in-gate';

export type DriveBackupSource = 'manual' | 'scheduled' | 'pre_restore' | 'system';

type DriveBackupPageInsert = typeof driveBackupPages.$inferInsert;

export interface CreateDriveBackupInput {
  label?: string;
  reason?: string;
  source?: DriveBackupSource;
  includeTrashed?: boolean;
  metadata?: Record<string, unknown>;
}

export interface DriveBackupSummary {
  id: string;
  driveId: string;
  createdAt: Date;
  createdBy: string | null;
  source: DriveBackupSource;
  status: 'pending' | 'ready' | 'failed';
  label: string | null;
  reason: string | null;
  completedAt: Date | null;
  failedAt: Date | null;
  failureReason: string | null;
}

export interface CreateDriveBackupResult {
  success: boolean;
  backupId?: string;
  status?: 'ready' | 'failed';
  error?: string;
  counts?: {
    pages: number;
    permissions: number;
    members: number;
    roles: number;
    files: number;
  };
  /** Pages the org sign-in policy withheld from the credential that took the backup (D-OW-62), by code. */
  withheld?: BackupWithheld[];
}

export type DriveBackupWithDriveName = DriveBackupSummary & { driveName: string | null; driveSlug: string | null };

export interface DriveBackupPage {
  pageId: string;
  title: string | null;
  type: string | null;
  parentId: string | null;
  position: number | null;
  isTrashed: boolean;
}

export interface DriveBackupDetail extends DriveBackupSummary {
  driveName: string | null;
  driveSlug: string | null;
  pages: DriveBackupPage[];
  members: { userId: string; role: string | null }[];
  roles: { roleId: string; name: string | null }[];
  files: { fileId: string; mimeType: string | null; sizeBytes: number | null }[];
}


export async function listAllUserBackups(
  actor: AccessActor,
  options?: { limit?: number; offset?: number }
): Promise<{ success: boolean; backups: DriveBackupWithDriveName[]; total: number; error?: string }> {
  // Drives the user leads or administers (org-aware: an org Owner/Admin administers every drive of
  // the org, joined or not), not trashed.
  const driveIds = await getAdministeredDriveIds(actor, { includeTrashed: false });

  if (driveIds.length === 0) {
    return { success: true, backups: [], total: 0 };
  }

  const limit = options?.limit ?? 50;
  const offset = options?.offset ?? 0;

  const [rows, countRows] = await Promise.all([
    db
      .select({ backup: driveBackups, driveName: drives.name, driveSlug: drives.slug })
      .from(driveBackups)
      .innerJoin(drives, eq(driveBackups.driveId, drives.id))
      .where(inArray(driveBackups.driveId, driveIds))
      .orderBy(desc(driveBackups.createdAt))
      .limit(limit)
      .offset(offset),
    db
      .select({ count: sql<number>`count(*)::int` })
      .from(driveBackups)
      .where(inArray(driveBackups.driveId, driveIds)),
  ]);

  return {
    success: true,
    total: countRows[0]?.count ?? 0,
    backups: rows.map((r) => ({
      id: r.backup.id,
      driveId: r.backup.driveId,
      createdAt: r.backup.createdAt,
      createdBy: r.backup.createdBy,
      source: r.backup.source as DriveBackupSource,
      status: r.backup.status as DriveBackupSummary['status'],
      label: r.backup.label,
      reason: r.backup.reason,
      completedAt: r.backup.completedAt,
      failedAt: r.backup.failedAt,
      failureReason: r.backup.failureReason,
      driveName: r.driveName,
      driveSlug: r.driveSlug,
    })),
  };
}

export async function listDriveBackups(
  driveId: string,
  actor: AccessActor,
  options?: { limit?: number; offset?: number }
): Promise<{ success: boolean; backups: DriveBackupSummary[]; error?: string; status?: number }> {
  const canManage = await isDriveOwnerOrAdmin(actor, driveId);
  if (!canManage) {
    return { success: false, backups: [], error: 'Only drive owners and admins can view backups', status: 403 };
  }

  const limit = options?.limit ?? 50;
  const offset = options?.offset ?? 0;

  const backups = await db
    .select()
    .from(driveBackups)
    .where(eq(driveBackups.driveId, driveId))
    .orderBy(desc(driveBackups.createdAt))
    .limit(limit)
    .offset(offset);

  return {
    success: true,
    backups: backups.map((backup) => ({
      id: backup.id,
      driveId: backup.driveId,
      createdAt: backup.createdAt,
      createdBy: backup.createdBy,
      source: backup.source as DriveBackupSource,
      status: backup.status,
      label: backup.label,
      reason: backup.reason,
      completedAt: backup.completedAt,
      failedAt: backup.failedAt,
      failureReason: backup.failureReason,
    })),
  };
}

export async function createDriveBackup(
  driveId: string,
  actor: AccessActor,
  input: CreateDriveBackupInput = {}
): Promise<CreateDriveBackupResult> {
  const userId = actor.userId;
  const canManage = await isDriveOwnerOrAdmin(actor, driveId);
  if (!canManage) {
    return { success: false, error: 'Only drive owners and admins can create backups' };
  }

  const includeTrashed = input.includeTrashed ?? true;
  const changeGroupId = createChangeGroupId();
  const changeGroupType = inferChangeGroupType({ isAiGenerated: false });

  return db.transaction(async (tx) => {
    // [Spec X-3] The drive's org context at snapshot time: a backup says where
    // the drive stood when it was taken. Snapshot values only — the restore
    // never writes them back (a drive that moved orgs since the backup must
    // not be pulled back by restoring).
    const [drive] = await tx
      .select({ orgId: drives.orgId, orgVisibility: drives.orgVisibility })
      .from(drives)
      .where(eq(drives.id, driveId));

    // Create backup record first to get the ID
    const [backup] = await tx
      .insert(driveBackups)
      .values({
        driveId,
        orgId: drive?.orgId ?? null,
        orgVisibility: drive?.orgVisibility ?? null,
        createdBy: userId,
        source: input.source ?? 'manual',
        status: 'pending',
        label: input.label,
        reason: input.reason,
        changeGroupId,
        changeGroupType,
        metadata: input.metadata,
      })
      .returning({ id: driveBackups.id });

    try {
      const drivePages = await tx
      .select()
      .from(pages)
      .where(eq(pages.driveId, driveId));

    const listedPages = includeTrashed
      ? drivePages
      : drivePages.filter((page) => !page.isTrashed);

    // SEC-2/3 (D-OW-62): a page restating org-derived content (a memory page) that a contributing org's sign-in
    // policy withholds from this credential is left out of the snapshot, and the backup records which pages and why,
    // so its export says so and a restore of it leaves those pages alone rather than trashing them.
    const withheld = await withheldBackupPages(actor, listedPages.map((page) => page.id));
    const pagesToBackup = listedPages.filter((page) => !withheld.pageIds.has(page.id));

    // A sheet's content is its rows.
    //
    // `pages.content` is empty for a materialised sheet, so snapshotting the
    // column stored a zero-byte version for every spreadsheet — a backup that
    // silently contained none of them, and a restore that brought them back
    // empty.
    const sheetDocuments = new Map<string, string>();
    for (const page of pagesToBackup) {
      if (!isSheetType(page.type as PageType)) continue;
      // Through `tx`: the projection issues its own queries, so running it on
      // the pool would read outside the backup's snapshot and a concurrent cell
      // write could tear a sheet across the document it produces.
      const projected = await readSheetDocument(page.id, tx as never);
      if (projected !== null) sheetDocuments.set(page.id, projected);
    }

    // Prepare page data for version creation
    const pageVersionData = pagesToBackup.map((page) => {
      const content = sheetDocuments.get(page.id) ?? page.content ?? '';
      const contentFormat = detectPageContentFormat(content);
      const contentRef = hashWithPrefix(contentFormat, content);
      const stateHash = page.stateHash ?? computePageStateHash({
        title: page.title,
        contentRef,
        parentId: page.parentId,
        position: page.position,
        isTrashed: page.isTrashed,
        type: page.type,
        driveId: page.driveId,
        aiProvider: page.aiProvider,
        aiModel: page.aiModel,
        systemPrompt: page.systemPrompt,
        enabledTools: page.enabledTools,
        isPaginated: page.isPaginated,
        includeDrivePrompt: page.includeDrivePrompt,
        agentDefinition: page.agentDefinition,
        visibleToGlobalAssistant: page.visibleToGlobalAssistant,
        includePageTree: page.includePageTree,
        pageTreeScope: page.pageTreeScope,
      });
      return { page, content, contentFormat, stateHash };
    });

    // Create page versions in batches for better performance
    const versionBatchSize = 50;
    const backupPageRows: DriveBackupPageInsert[] = [];

    for (let i = 0; i < pageVersionData.length; i += versionBatchSize) {
      const batch = pageVersionData.slice(i, i + versionBatchSize);
      const versionPromises = batch.map(({ page, content, contentFormat, stateHash }) =>
        createPageVersion({
          pageId: page.id,
          driveId: page.driveId,
          createdBy: userId,
          source: 'system',
          content,
          contentFormat,
          pageRevision: page.revision,
          stateHash,
          changeGroupId,
          changeGroupType,
          metadata: { backupId: backup.id },
        }, { tx })
      );

      const versions = await Promise.all(versionPromises);

      versions.forEach((version, idx) => {
        const { page } = batch[idx];
        backupPageRows.push({
          backupId: backup.id,
          pageId: page.id,
          pageVersionId: version.id,
          title: page.title,
          type: page.type,
          parentId: page.parentId,
          originalParentId: page.originalParentId,
          position: page.position,
          isTrashed: page.isTrashed,
          trashedAt: page.trashedAt,
          isPrivate: page.isPrivate,
        });
      });
    }

    const backupPageBatchSize = 250;
    for (let i = 0; i < backupPageRows.length; i += backupPageBatchSize) {
      await tx.insert(driveBackupPages).values(
        backupPageRows.slice(i, i + backupPageBatchSize)
      );
    }

    const pageIds = pagesToBackup.map((page) => page.id);
    let permissionCount = 0;
    if (pageIds.length > 0) {
      const permissions = await tx
        .select()
        .from(pagePermissions)
        .where(inArray(pagePermissions.pageId, pageIds));

      permissionCount = permissions.length;
      if (permissions.length > 0) {
        await tx.insert(driveBackupPermissions).values(
          permissions.map((permission) => ({
            backupId: backup.id,
            pageId: permission.pageId,
            userId: permission.userId,
            canView: permission.canView,
            canEdit: permission.canEdit,
            canShare: permission.canShare,
            canDelete: permission.canDelete,
            grantedBy: permission.grantedBy,
            note: permission.note,
            expiresAt: permission.expiresAt,
          }))
        );
      }
    }

    const members = await tx
      .select()
      .from(driveMembers)
      .where(eq(driveMembers.driveId, driveId));

    if (members.length > 0) {
      await tx.insert(driveBackupMembers).values(
        members.map((member) => ({
          backupId: backup.id,
          userId: member.userId,
          role: member.role,
          customRoleId: member.customRoleId,
          invitedBy: member.invitedBy,
          invitedAt: member.invitedAt,
          acceptedAt: member.acceptedAt,
        }))
      );
    }

    const roles = await tx
      .select()
      .from(driveRoles)
      .where(eq(driveRoles.driveId, driveId));

    if (roles.length > 0) {
      await tx.insert(driveBackupRoles).values(
        roles.map((role) => ({
          backupId: backup.id,
          roleId: role.id,
          name: role.name,
          description: role.description,
          color: role.color,
          isDefault: role.isDefault,
          permissions: role.permissions,
          driveWidePermissions: role.driveWidePermissions,
          position: role.position,
        }))
      );
    }

    const driveFiles = await tx
      .select()
      .from(files)
      .where(eq(files.driveId, driveId));

    if (driveFiles.length > 0) {
      const backupFileRows = driveFiles.map((file) => ({
          backupId: backup.id,
          fileId: file.id,
          storagePath: file.storagePath,
          // sizeBytes is already numeric due to bigint mode mapping.
          sizeBytes: file.sizeBytes,
          mimeType: file.mimeType,
          checksumVersion: file.checksumVersion,
        }));
      const backupFileBatchSize = 250;
      for (let i = 0; i < backupFileRows.length; i += backupFileBatchSize) {
        await tx.insert(driveBackupFiles).values(
          backupFileRows.slice(i, i + backupFileBatchSize)
        );
      }
    }

    await tx
      .update(driveBackups)
      .set({
        status: 'ready',
        completedAt: new Date(),
        ...(withheld.pageIds.size > 0
          ? {
              metadata: {
                ...(input.metadata ?? {}),
                [BACKUP_WITHHELD_METADATA_KEY]: { pageIds: [...withheld.pageIds].sort(), entries: withheld.entries },
              },
            }
          : {}),
      })
      .where(eq(driveBackups.id, backup.id));

      return {
        success: true,
        backupId: backup.id,
        status: 'ready' as const,
        counts: {
          pages: pagesToBackup.length,
          permissions: permissionCount,
          members: members.length,
          roles: roles.length,
          files: driveFiles.length,
        },
        withheld: withheld.entries,
      };
    } catch (error) {
      // Mark backup as failed and return error result (don't throw - that would rollback the transaction)
      const failureReason = error instanceof Error ? error.message : 'Unknown error';
      await tx
        .update(driveBackups)
        .set({
          status: 'failed',
          failedAt: new Date(),
          failureReason,
        })
        .where(eq(driveBackups.id, backup.id));

      return {
        success: false,
        backupId: backup.id,
        status: 'failed' as const,
        error: failureReason,
      };
    }
  });
}

export async function getDriveBackupDetail(
  backupId: string,
  driveId: string,
  actor: AccessActor,
): Promise<{ success: boolean; detail?: DriveBackupDetail; error?: string; status?: number }> {
  const canManage = await isDriveOwnerOrAdmin(actor, driveId);
  if (!canManage) {
    return { success: false, error: 'Only drive owners and admins can view backups', status: 403 };
  }

  const [backup] = await db
    .select({ backup: driveBackups, driveName: drives.name, driveSlug: drives.slug })
    .from(driveBackups)
    .innerJoin(drives, eq(driveBackups.driveId, drives.id))
    .where(and(eq(driveBackups.id, backupId), eq(driveBackups.driveId, driveId)));

  if (!backup) {
    return { success: false, error: 'Backup not found', status: 404 };
  }

  const [bPages, bMembers, bRoles, bFiles] = await Promise.all([
    db.select().from(driveBackupPages).where(eq(driveBackupPages.backupId, backupId)),
    db.select().from(driveBackupMembers).where(eq(driveBackupMembers.backupId, backupId)),
    db.select().from(driveBackupRoles).where(eq(driveBackupRoles.backupId, backupId)),
    db.select().from(driveBackupFiles).where(eq(driveBackupFiles.backupId, backupId)),
  ]);

  return {
    success: true,
    detail: {
      id: backup.backup.id,
      driveId: backup.backup.driveId,
      createdAt: backup.backup.createdAt,
      createdBy: backup.backup.createdBy,
      source: backup.backup.source as DriveBackupSource,
      status: backup.backup.status as DriveBackupSummary['status'],
      label: backup.backup.label,
      reason: backup.backup.reason,
      completedAt: backup.backup.completedAt,
      failedAt: backup.backup.failedAt,
      failureReason: backup.backup.failureReason,
      driveName: backup.driveName,
      driveSlug: backup.driveSlug,
      pages: bPages.map((p) => ({
        pageId: p.pageId,
        title: p.title,
        type: p.type,
        parentId: p.parentId,
        position: p.position,
        isTrashed: p.isTrashed,
      })),
      members: bMembers.map((m) => ({ userId: m.userId, role: m.role })),
      roles: bRoles.map((r) => ({ roleId: r.roleId, name: r.name })),
      files: bFiles.map((f) => ({ fileId: f.fileId, mimeType: f.mimeType, sizeBytes: f.sizeBytes })),
    },
  };
}

