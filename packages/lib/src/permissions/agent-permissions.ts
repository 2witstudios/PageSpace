import { db } from '@pagespace/db/db';
import { eq, and, inArray } from '@pagespace/db/operators';
import { pages } from '@pagespace/db/schema/core';
import { driveAgentMembers } from '@pagespace/db/schema/members';
import { resolveRolePermissions } from './resolve-role-permissions';
import { fetchCustomRolePermissions, resolveCustomRolePermissions, type CustomRolePerms, type PagePerm } from './membership-queries';
import type { PermissionLevel, PageWithPermissions } from './permissions';
import { getDrivePolicies, getPoliciesOfDrives } from '../organizations/policy-reader';
import { crossDriveAgentsDecision } from '../organizations/org-action-decisions';

/**
 * The agent's membership in a drive, or null. POL-9: a membership held by an agent whose home is
 * ANOTHER drive is read against the drive's LIVE org policy here, where every agent access decision
 * starts, so turning cross-drive agents off stops agents already attached (no row is deleted; turning
 * it back on restores them). An agent in its own home drive is never affected.
 */
async function fetchAgentMembership(agentPageId: string, driveId: string) {
  const rows = await db
    .select({ membership: driveAgentMembers, homeDriveId: pages.driveId })
    .from(driveAgentMembers)
    .innerJoin(pages, eq(pages.id, driveAgentMembers.agentPageId))
    .where(and(eq(driveAgentMembers.agentPageId, agentPageId), eq(driveAgentMembers.driveId, driveId)))
    .limit(1);
  const row = rows[0];
  if (!row) return null;
  if (row.homeDriveId !== driveId) {
    const drivePolicies = await getDrivePolicies(driveId);
    if (!crossDriveAgentsDecision(drivePolicies?.policies ?? null).ok) return null;
  }
  return row.membership;
}

async function fetchPageDriveAndPrivacy(
  targetPageId: string,
): Promise<{ driveId: string; isPrivate: boolean; type: string | null }> {
  const rows = await db
    .select({ driveId: pages.driveId, isPrivate: pages.isPrivate, type: pages.type })
    .from(pages)
    .where(eq(pages.id, targetPageId))
    .limit(1);
  // No page row ⇒ treat targetPageId as a drive id (drive-as-root-node pattern).
  return rows[0] ?? { driveId: targetPageId, isPrivate: false, type: null };
}

export async function getAgentAccessLevel(
  agentPageId: string,
  targetPageId: string,
): Promise<PermissionLevel | null> {
  const { driveId, isPrivate, type } = await fetchPageDriveAndPrivacy(targetPageId);
  const access = await fetchAgentDriveAccess(agentPageId, driveId);
  return access && decideAgentAccess(access, { id: targetPageId, isPrivate, type });
}

/** getAgentAccessLevel for many pages at once, the trash included. A page it leaves out gets no access. */
export async function getAgentBatchPagePermissions(
  agentPageId: string,
  pageIds: string[],
): Promise<Map<string, PermissionLevel>> {
  const results = new Map<string, PermissionLevel>();
  if (pageIds.length === 0) return results;
  const targets = await db
    .select({ id: pages.id, driveId: pages.driveId, isPrivate: pages.isPrivate, type: pages.type })
    .from(pages)
    .where(inArray(pages.id, pageIds));
  const driveIds = [...new Set(targets.map(({ driveId }) => driveId))];
  const accessByDrive = new Map(
    await Promise.all(driveIds.map(async (driveId) => [driveId, await fetchAgentDriveAccess(agentPageId, driveId)] as const)),
  );
  for (const target of targets) {
    const access = accessByDrive.get(target.driveId);
    const level = access ? decideAgentAccess(access, target) : null;
    if (level) results.set(target.id, level);
  }
  return results;
}

interface AgentDriveAccess {
  membership: Pick<typeof driveAgentMembers.$inferSelect, 'role'>;
  role: { permissions: CustomRolePerms; driveWidePermissions: PagePerm | null } | null;
}

async function fetchAgentDriveAccess(agentPageId: string, driveId: string): Promise<AgentDriveAccess | null> {
  const membership = await fetchAgentMembership(agentPageId, driveId);
  if (!membership) return null;
  const role = membership.customRoleId ? await fetchCustomRolePermissions(membership.customRoleId, driveId) : null;
  return { membership, role };
}

function decideAgentAccess(
  { membership, role }: AgentDriveAccess,
  { id: targetPageId, isPrivate, type: pageType }: { id: string; isPrivate: boolean; type: string | null },
): PermissionLevel | null {
  // Mirror user-side membership semantics: a plain MEMBER (no resolvable custom
  // role) sees only non-private pages, so an agent never out-reads the member who
  // granted it. ADMIN/OWNER and explicit custom-role grants keep the same parity
  // they already have with the user-side paths.
  if (!role && membership.role !== 'ADMIN' && membership.role !== 'OWNER' && isPrivate) {
    return null;
  }

  if (role && membership.role !== 'ADMIN' && membership.role !== 'OWNER') {
    const resolved = resolveCustomRolePermissions(role, targetPageId);
    if (resolved !== null) {
      // driveWidePermissions fallback must not grant access to private pages
      if (isPrivate && role.permissions[targetPageId] === undefined) return null;
      return resolved.canView ? { ...resolved, canDelete: false } : null;
    }
    // No per-page or drive-wide grant — custom roles limit access to explicitly listed pages
    return { canView: false, canEdit: false, canShare: false, canDelete: false };
  }

  return resolveRolePermissions(membership.role, role?.permissions ?? null, targetPageId, pageType);
}

export async function hasAgentDriveMembership(agentPageId: string, driveId: string): Promise<boolean> {
  return (await fetchAgentMembership(agentPageId, driveId)) !== null;
}

/** Whether an agent page is in a drive now: the page lives there, or the agent has a membership there that counts. */
export async function isAgentInDrive(agentPageId: string, driveId: string): Promise<boolean> {
  return (await agentsInDrive([agentPageId], driveId)).has(agentPageId);
}

/** isAgentInDrive for many agents at once: those of `agentPageIds` that are in the drive now. */
export async function agentsInDrive(agentPageIds: readonly string[], driveId: string): Promise<Set<string>> {
  if (agentPageIds.length === 0) return new Set();
  const rows = await db
    .select({ id: pages.id, homeDriveId: pages.driveId, membershipId: driveAgentMembers.id })
    .from(pages)
    .leftJoin(driveAgentMembers, and(eq(driveAgentMembers.agentPageId, pages.id), eq(driveAgentMembers.driveId, driveId)))
    .where(inArray(pages.id, [...agentPageIds]));
  const visitors = rows.filter((row) => row.homeDriveId !== driveId && row.membershipId !== null);
  const visitorsCount = visitors.length > 0 && crossDriveAgentsDecision((await getDrivePolicies(driveId))?.policies ?? null).ok;
  return new Set([...rows.filter((row) => row.homeDriveId === driveId), ...(visitorsCount ? visitors : [])].map((row) => row.id));
}

/**
 * The drives among `driveIds` the agent belongs to now: its home drive, and any other its membership still opens under
 * the drive's org policy (POL-9). The home drive counts without a membership row, as in listAgentDrives.
 */
export async function filterAgentDriveIds(agentPageId: string, driveIds: string[]): Promise<string[]> {
  if (driveIds.length === 0) return [];
  const [agent] = await db.select({ driveId: pages.driveId }).from(pages).where(eq(pages.id, agentPageId)).limit(1);
  if (!agent) return [];
  const others = driveIds.filter((id) => id !== agent.driveId);
  const memberships = others.length === 0 ? [] : await db
    .select({ driveId: driveAgentMembers.driveId })
    .from(driveAgentMembers)
    .where(and(eq(driveAgentMembers.agentPageId, agentPageId), inArray(driveAgentMembers.driveId, others)));
  const policies = memberships.length === 0 ? null : await getPoliciesOfDrives(memberships.map(({ driveId }) => driveId));
  const open = new Set(memberships.flatMap(({ driveId }) => (crossDriveAgentsDecision(policies?.get(driveId) ?? null).ok ? [driveId] : [])));
  return driveIds.filter((id) => id === agent.driveId || open.has(id));
}

/**
 * Whether an agent's membership in a drive carries an ADMINISTRATIVE role.
 *
 * Distinct from `hasAgentDriveMembership`, which answers only "is there a row"
 * and ignores `role` entirely. Callers that gate a drive-level administrative
 * action (e.g. accepting pages INTO a drive on a cross-drive move, where the
 * REST equivalent demands OWNER/ADMIN) must use this instead, or a plain MEMBER
 * agent clears a bar the same operation denies to a human.
 */
export async function hasAgentDriveAdminRole(agentPageId: string, driveId: string): Promise<boolean> {
  const membership = await fetchAgentMembership(agentPageId, driveId);
  return membership?.role === 'OWNER' || membership?.role === 'ADMIN';
}

export async function getAgentAccessiblePagesInDrive(
  agentPageId: string,
  driveId: string,
): Promise<PageWithPermissions[]> {
  const membership = await fetchAgentMembership(agentPageId, driveId);
  if (!membership) return [];

  const { role, customRoleId } = membership;

  if (role === 'ADMIN' || role === 'OWNER') {
    const allPages = await db
      .select({
        id: pages.id,
        title: pages.title,
        type: pages.type,
        parentId: pages.parentId,
        position: pages.position,
        isTrashed: pages.isTrashed,
      })
      .from(pages)
      .where(and(eq(pages.driveId, driveId), eq(pages.isTrashed, false)));

    return allPages.map((p) => ({
      ...p,
      permissions: { canView: true, canEdit: true, canShare: true, canDelete: true },
    }));
  }

  if (customRoleId) {
    const customRole = await fetchCustomRolePermissions(customRoleId, driveId);
    if (customRole) {
      const { permissions: rolePerms, driveWidePermissions } = customRole;

      if (driveWidePermissions?.canView) {
        // Drive-wide view access: start with all non-private pages at the drive-wide level
        const nonPrivatePages = await db
          .select({
            id: pages.id,
            title: pages.title,
            type: pages.type,
            parentId: pages.parentId,
            position: pages.position,
            isTrashed: pages.isTrashed,
          })
          .from(pages)
          .where(and(eq(pages.driveId, driveId), eq(pages.isTrashed, false), eq(pages.isPrivate, false)));

        const pageMap = new Map<string, PageWithPermissions>();
        for (const p of nonPrivatePages) {
          pageMap.set(p.id, { ...p, permissions: { ...driveWidePermissions, canDelete: false } });
        }

        // Per-page explicit entries add private pages and override drive-wide perms
        const explicitIds = Object.entries(rolePerms).filter(([, p]) => p.canView).map(([id]) => id);
        if (explicitIds.length > 0) {
          const explicitPages = await db
            .select({
              id: pages.id,
              title: pages.title,
              type: pages.type,
              parentId: pages.parentId,
              position: pages.position,
              isTrashed: pages.isTrashed,
            })
            .from(pages)
            .where(and(inArray(pages.id, explicitIds), eq(pages.driveId, driveId), eq(pages.isTrashed, false)));
          for (const p of explicitPages) {
            pageMap.set(p.id, { ...p, permissions: { ...rolePerms[p.id]!, canDelete: false } });
          }
        }
        // Explicit denials remove pages even if covered by drive-wide
        for (const [id, p] of Object.entries(rolePerms)) {
          if (!p.canView) pageMap.delete(id);
        }

        return Array.from(pageMap.values());
      }

      // No drive-wide view: only per-page explicit entries
      const visiblePageIds = Object.entries(rolePerms)
        .filter(([, p]) => p.canView)
        .map(([id]) => id);

      if (visiblePageIds.length === 0) return [];

      const visiblePages = await db
        .select({
          id: pages.id,
          title: pages.title,
          type: pages.type,
          parentId: pages.parentId,
          position: pages.position,
          isTrashed: pages.isTrashed,
        })
        .from(pages)
        .where(and(inArray(pages.id, visiblePageIds), eq(pages.driveId, driveId), eq(pages.isTrashed, false)));

      return visiblePages.map((p) => ({
        ...p,
        permissions: { ...rolePerms[p.id]!, canDelete: false },
      }));
    }
    // Custom role with no resolvable permissions ⇒ no access.
    return [];
  }

  // Plain MEMBER (no custom role): view-only over the drive's non-private pages
  // (channels editable, so the agent can post) — the same set a plain MEMBER
  // *user* sees, consistent with getAgentAccessLevel denying a plain member
  // access to private pages.
  const memberPages = await db
    .select({
      id: pages.id,
      title: pages.title,
      type: pages.type,
      parentId: pages.parentId,
      position: pages.position,
      isTrashed: pages.isTrashed,
    })
    .from(pages)
    .where(and(eq(pages.driveId, driveId), eq(pages.isTrashed, false), eq(pages.isPrivate, false)));

  return memberPages.map((p) => ({
    ...p,
    permissions: resolveRolePermissions('MEMBER', null, p.id, p.type),
  }));
}
