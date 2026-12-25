import { NextResponse } from 'next/server';
import { authenticateRequestWithOptions, isAuthError } from '@/lib/auth';
import { checkDriveAccess } from '@pagespace/lib/services/drive-member-service';
import { db } from '@pagespace/db/db';
import { eq } from '@pagespace/db/operators';
import { driveAgentMembers, driveRoles } from '@pagespace/db/schema/members';
import { pages } from '@pagespace/db/schema/core';
import { actorFromAuth, deniedResponse } from '@/lib/auth/request-actor';
import { viewableByPrincipal } from '@/lib/auth/viewable-pages';

/**
 * GET /api/drives/{driveId}/agents/members
 * List agent drive members with their role and page title. Owners and admins manage the list, so they get every row.
 * Other members get the drive's own agents they can view, and the guest agents (homed in another drive) added for
 * them to talk to, as in the @-mention picker (guest-agent-members.ts). Agents in trash are listed to managers only.
 * Static segment "members" takes Next.js priority over [agentPageId].
 */
export async function GET(
  request: Request,
  context: { params: Promise<{ driveId: string }> },
) {
  try {
    const auth = await authenticateRequestWithOptions(request, { allow: ['session'] as const, requireCSRF: false });
    if (isAuthError(auth)) return auth.error;

    const { driveId } = await context.params;

    const access = await checkDriveAccess(driveId, actorFromAuth(auth));
    if (!access.drive) {
      return deniedResponse(actorFromAuth(auth), driveId, NextResponse.json({ error: 'Drive not found' }, { status: 404 }));
    }
    if (!access.isOwner && !access.isMember) {
      return deniedResponse(actorFromAuth(auth), driveId, NextResponse.json({ error: 'You must be a drive member to view agent members' }, { status: 403 }));
    }

    const rows = await db
      .select({
        id: driveAgentMembers.id,
        agentPageId: driveAgentMembers.agentPageId,
        role: driveAgentMembers.role,
        addedAt: driveAgentMembers.addedAt,
        customRoleId: driveAgentMembers.customRoleId,
        includeContext: driveAgentMembers.includeContext,
        title: pages.title,
        homeDriveId: pages.driveId,
        isTrashed: pages.isTrashed,
        customRoleName: driveRoles.name,
        customRoleColor: driveRoles.color,
      })
      .from(driveAgentMembers)
      .leftJoin(pages, eq(driveAgentMembers.agentPageId, pages.id))
      .leftJoin(driveRoles, eq(driveAgentMembers.customRoleId, driveRoles.id))
      .where(eq(driveAgentMembers.driveId, driveId));

    const canManage = access.isOwner || access.isAdmin;
    const viewable = canManage
      ? new Set<string>()
      : await viewableByPrincipal(auth)(rows.filter((row) => row.homeDriveId === driveId).map((row) => row.agentPageId));
    const listed = canManage
      ? rows
      : rows.filter((row) => row.isTrashed === false && (row.homeDriveId !== driveId || viewable.has(row.agentPageId)));

    const agentMembers = listed.map((row) => ({
      id: row.id,
      agentPageId: row.agentPageId,
      role: row.role,
      addedAt: row.addedAt,
      title: row.title,
      includeContext: row.includeContext,
      customRole: row.customRoleId
        ? { id: row.customRoleId, name: row.customRoleName ?? row.customRoleId, color: row.customRoleColor ?? null }
        : null,
    }));

    return NextResponse.json({
      agentMembers,
      currentUserRole: access.isOwner ? 'OWNER' : access.isAdmin ? 'ADMIN' : 'MEMBER',
    });
  } catch {
    return NextResponse.json({ error: 'Failed to fetch agent members' }, { status: 500 });
  }
}
