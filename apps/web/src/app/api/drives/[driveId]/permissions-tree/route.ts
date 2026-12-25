import { NextResponse } from 'next/server';
import { db } from '@pagespace/db/db'
import { eq, and } from '@pagespace/db/operators';
import { drives, pages } from '@pagespace/db/schema/core'
import { pagePermissions } from '@pagespace/db/schema/members';
import { canAdministerDrive } from '@pagespace/lib/permissions/drive-relationship';
import { loadDriveRelationship } from '@pagespace/lib/permissions/drive-relationship-loader';
import { verifyAuth } from '@/lib/auth';
import { loggers } from '@pagespace/lib/logging/logger-config'
import { auditRequest } from '@pagespace/lib/audit/audit-log';
import { grantRuns } from '@pagespace/lib/permissions/page-grant-end';
import { getGrantedAccessLevel } from '@pagespace/lib/permissions/permissions';
import { actorFromVerifiedUser, deniedResponse } from '@/lib/auth/request-actor';

interface PageNode {
  id: string;
  title: string;
  type: string;
  position: number;
  isPrivate?: boolean;
  children: PageNode[];
  currentPermissions?: {
    canView: boolean;
    canEdit: boolean;
    canShare: boolean;
  };
}


export async function GET(
  request: Request,
  context: { params: Promise<{ driveId: string }> }
) {
  try {
    const { driveId } = await context.params;
    const user = await verifyAuth(request);
    if (!user) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    const { searchParams } = new URL(request.url);
    const targetUserId = searchParams.get('userId');

    // Check if user is drive owner or admin
    const drive = await db.select()
      .from(drives)
      .where(eq(drives.id, driveId))
      .limit(1);

    if (drive.length === 0) {
      return NextResponse.json({ error: 'Drive not found' }, { status: 404 });
    }

    // The drive's lead or an effective ADMIN (the org-aware membership).
    if (!canAdministerDrive(await loadDriveRelationship(actorFromVerifiedUser(user), drive[0]))) {
      return deniedResponse(actorFromVerifiedUser(user), driveId, NextResponse.json({ error: 'Only drive owners and admins can view permission tree' }, { status: 403 }));
    }

    // Get all pages in the drive
    const allPages = await db.select({
      id: pages.id,
      title: pages.title,
      type: pages.type,
      parentId: pages.parentId,
      position: pages.position,
      isTrashed: pages.isTrashed,
      isPrivate: pages.isPrivate,
    })
    .from(pages)
    .where(and(
      eq(pages.driveId, driveId),
      eq(pages.isTrashed, false)
    ));

    // The permissions this person has now, if targetUserId is provided: one that has ended is not among them
    const existingPermissions = new Map<string, { canView: boolean; canEdit: boolean; canShare: boolean }>();
    if (targetUserId) {
      const permissions = await db.select()
        .from(pagePermissions)
        .where(and(eq(pagePermissions.userId, targetUserId), grantRuns()));
      
      permissions.forEach(perm => {
        existingPermissions.set(perm.pageId, {
          canView: perm.canView,
          canEdit: perm.canEdit,
          canShare: perm.canShare,
        });
      });
    }

    // Build tree structure
    const buildTree = (parentId: string | null): PageNode[] => {
      const children = allPages
        .filter(p => p.parentId === parentId)
        .sort((a, b) => a.position - b.position)
        .map(page => ({
          id: page.id,
          title: page.title,
          type: page.type,
          position: page.position,
          isPrivate: page.isPrivate,
          children: buildTree(page.id),
          currentPermissions: existingPermissions.get(page.id) || {
            canView: false,
            canEdit: false,
            canShare: false,
          },
        }));
      
      return children;
    };

    const tree = buildTree(null);

    const driveInfo = {
      id: drive[0].id,
      name: drive[0].name,
      slug: drive[0].slug,
      ownerId: drive[0].ownerId,
    };

    // Drive-as-root-node: prepend a synthetic drive root node so the UI
    // permission matrix can display and edit drive-level access (which gates
    // root-level page creation) using the same code path as page nodes.
    let driveRootPermissions: { canView: boolean; canEdit: boolean; canShare: boolean } | undefined;
    if (targetUserId) {
      // Explicit drive-level entry in the permissions map takes precedence
      // (used by agent custom roles which store the driveId as a key).
      const explicit = existingPermissions.get(driveId);
      if (explicit) {
        driveRootPermissions = explicit;
      } else {
        const access = await getGrantedAccessLevel(targetUserId, driveId);
        driveRootPermissions = access
          ? { canView: access.canView, canEdit: access.canEdit, canShare: access.canShare }
          : { canView: false, canEdit: false, canShare: false };
      }
    }

    const driveRootNode: PageNode = {
      id: driveInfo.id,
      title: driveInfo.name,
      type: 'DRIVE',
      position: -1,
      children: [],
      ...(driveRootPermissions !== undefined ? { currentPermissions: driveRootPermissions } : {}),
    };

    auditRequest(request, { eventType: 'data.read', userId: user.id, resourceType: 'drive_permissions', resourceId: driveId, details: { action: 'view_permissions_tree', pageCount: allPages.length } });

    return NextResponse.json({
      drive: driveInfo,
      pages: [driveRootNode, ...tree],
      totalPages: allPages.length,
    });
  } catch (error) {
    loggers.api.error('Error fetching permission tree:', error as Error);
    return NextResponse.json(
      { error: 'Failed to fetch permission tree' },
      { status: 500 }
    );
  }
}