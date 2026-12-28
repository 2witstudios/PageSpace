import { NextResponse } from 'next/server';
import { authenticateRequestWithOptions, isAuthError, getPrincipalDriveIds, getPrincipalBatchPagePermissions } from '@/lib/auth';

const AUTH_OPTIONS = { allow: ['session', 'mcp'] as const };
import { db } from '@pagespace/db/db'
import { eq, and, inArray } from '@pagespace/db/operators'
import { pages, drives } from '@pagespace/db/schema/core';
import { users } from '@pagespace/db/schema/auth';
import { driveRoles } from '@pagespace/db/schema/members';
import { isCodeExecutionEnabled } from '@pagespace/lib/services/sandbox/can-run-code';
import { isLocalEnvsEnabled } from '@pagespace/lib/services/drive-envs/local-envs-enabled';
import { loggers } from '@pagespace/lib/logging/logger-config';
import { auditRequest } from '@pagespace/lib/audit/audit-log';
import { computeSandboxEligibilityByDrive, findDrivesWithoutEnvironmentPlan, membershipRowsOf, resolveEditableDriveIds } from './sandbox-eligibility-by-drive';
import { canAdministerDrive } from '@pagespace/lib/permissions/drive-relationship';
import { loadDriveRelationships } from '@pagespace/lib/permissions/drive-relationship-loader';
import { isOrgActive } from '@pagespace/lib/organizations/status';
import { actorFromAuth } from '@/lib/auth/request-actor';

interface AgentSummary {
  id: string;
  title: string | null;
  /** Open only to those it is shared with: a session started with it in a shared drive is not named after it. */
  isPrivate: boolean;
  parentId: string;
  position: number;
  aiProvider: string;
  aiModel: string;
  hasWelcomeMessage: boolean;
  createdAt: Date;
  updatedAt: Date;
  driveId: string;
  driveName: string;
  driveSlug: string;
  systemPrompt?: string;
  systemPromptPreview?: string;
  enabledTools?: string[];
  enabledToolsCount?: number;
  hasSystemPrompt: boolean;
  defaultEnvId?: string | null;
  /** The agent's sandbox switch: an agent without it has no tools to run in an environment, so the spawn palette does not offer it for one. */
  sandboxEnabled: boolean;
}

/**
 * GET /api/ai/page-agents/multi-drive
 * List all AI agents across all accessible drives
 */
export async function GET(request: Request) {
  try {
    const auth = await authenticateRequestWithOptions(request, AUTH_OPTIONS);
    if (isAuthError(auth)) {
      auditRequest(request, { eventType: 'authz.access.denied', resourceType: 'page_agent', resourceId: 'multi_drive_list', details: { reason: 'auth_failed', method: 'GET', authFailureReason: auth.authFailureReason }, riskScore: 0.5 });
      return auth.error;
    }
    const { userId } = auth;

    const { searchParams } = new URL(request.url);

    const includeSystemPrompt = searchParams.get('includeSystemPrompt') === 'true';
    const includeTools = searchParams.get('includeTools') !== 'false'; // Default true
    const groupByDrive = searchParams.get('groupByDrive') !== 'false'; // Default true

    const driveIds = await getPrincipalDriveIds(auth, { includeUnlisted: true });
    const accessibleDrives = driveIds.length
      ? await db
          .select({ id: drives.id, name: drives.name, slug: drives.slug, ownerId: drives.ownerId, orgId: drives.orgId, orgVisibility: drives.orgVisibility, kind: drives.kind })
          .from(drives)
          .where(and(inArray(drives.id, driveIds), eq(drives.isTrashed, false)))
      : [];

    // Batch-fetch each accessible drive's OWNER tier, once for the whole
    // request — a drive's sandbox eligibility is the PAYER's tier (the
    // owner), not the requester's, same rule agent-sessions billing/quota
    // already apply. Several drives commonly share one owner, so this is
    // deduped by ownerId, not one query per drive.
    const ownerIds = Array.from(new Set(accessibleDrives.map((d) => d.ownerId)));
    const ownerRows = ownerIds.length
      ? await db.select({ id: users.id, subscriptionTier: users.subscriptionTier }).from(users).where(inArray(users.id, ownerIds))
      : [];
    // The requester's edit-capable memberships, batched — the flag is "can
    // THIS requester use the sandbox there" (payer tier AND actor edit access
    // AND the kill switch), not payer tier alone (review #2326): a
    // viewer-role member would otherwise be offered shell affordances every
    // enforcement point then 403s. Custom roles bound a MEMBER's drive-wide
    // edit exactly as `getUserDrivePermissions` does (codex round 13): the
    // role's driveWidePermissions must grant canEdit explicitly, an
    // unresolvable role fails closed, and ADMINs bypass custom roles —
    // otherwise a view-only custom-role member sees an enabled Shell item
    // that provisioning then rejects with insufficient_role.
    // The org-aware memberships, batched (one rows query plus the shared resolver's org queries).
    const relationships = await loadDriveRelationships(actorFromAuth(auth), accessibleDrives);
    const membershipRows = membershipRowsOf(relationships);
    const customRoleIds = Array.from(
      new Set(membershipRows.filter((row) => row.role !== 'ADMIN' && row.customRoleId).map((row) => row.customRoleId as string)),
    );
    const customRoleRows = customRoleIds.length
      ? await db
          .select({ id: driveRoles.id, driveId: driveRoles.driveId, driveWidePermissions: driveRoles.driveWidePermissions })
          .from(driveRoles)
          .where(inArray(driveRoles.id, customRoleIds))
      : [];
    const editableDriveIds = resolveEditableDriveIds(
      membershipRows,
      customRoleRows.map((row) => ({
        ...row,
        driveWidePermissions: row.driveWidePermissions as { canEdit?: boolean } | null,
      })),
    );
    // SEAT-9 / WAL-8: a lapsed org's drives advertise no sandbox — one status read per distinct org.
    const driveOrgIds = [...new Set(accessibleDrives.map((drive) => drive.orgId).filter((orgId): orgId is string => orgId !== null))];
    const lapsedOrgIds = new Set(
      (await Promise.all(driveOrgIds.map(async (orgId) => ((await isOrgActive(orgId)) ? null : orgId)))).filter((orgId): orgId is string => orgId !== null),
    );
    const sandboxEligibleByDrive = computeSandboxEligibilityByDrive(
      accessibleDrives,
      ownerRows,
      { userId, editableDriveIds, codeExecutionEnabled: isCodeExecutionEnabled() },
      lapsedOrgIds,
    );
    const drivesWithoutEnvironmentPlan = await findDrivesWithoutEnvironmentPlan(accessibleDrives, ownerRows, lapsedOrgIds);

    let totalAgentCount = 0;
    const agentsByDrive: {
      driveId: string;
      driveName: string;
      driveSlug: string;
      agentCount: number;
      agents: AgentSummary[];
      /** Whether THIS REQUESTER can use the sandbox in this drive (payer tier + actor edit access + kill switch). */
      sandboxEligible: boolean;
      /** The payer's plan covers only the Home env here: no ephemeral sandbox and no other environment. */
      sandboxHomeOnly?: boolean;
      canCreateEnvironment?: boolean;
      /** The payer's plan allows no environment to be created here, cloud or a connected computer. */
      environmentsNeedPro?: boolean;
      /** Kept for clients that read this flag from the agent directory. */
      localEnvsEnabled: boolean;
    }[] = [];
    const localEnvsEnabled = isLocalEnvsEnabled();
    const allAccessibleAgents: AgentSummary[] = [];

    // Fetch the directory and resolve view permissions in batches so opening
    // the picker does not wait for serial queries across drives and agents.
    const agents = accessibleDrives.length
      ? await db
          .select({
            id: pages.id,
            driveId: pages.driveId,
            title: pages.title,
            isPrivate: pages.isPrivate,
            parentId: pages.parentId,
            position: pages.position,
            systemPrompt: pages.systemPrompt,
            enabledTools: pages.enabledTools,
            aiProvider: pages.aiProvider,
            aiModel: pages.aiModel,
            content: pages.content,
            createdAt: pages.createdAt,
            updatedAt: pages.updatedAt,
            defaultEnvId: pages.defaultEnvId,
            sandboxEnabled: pages.sandboxEnabled,
          })
          .from(pages)
          .where(and(
            inArray(pages.driveId, accessibleDrives.map((drive) => drive.id)),
            eq(pages.type, 'AI_CHAT'),
            eq(pages.isTrashed, false),
          ))
          .orderBy(pages.position)
      : [];
    const permissions = await getPrincipalBatchPagePermissions(auth, agents.map((agent) => agent.id));
    const agentsByDriveId = new Map<string, typeof agents>();
    for (const agent of agents) {
      if (!permissions.get(agent.id)?.canView) continue;
      const driveAgents = agentsByDriveId.get(agent.driveId);
      if (driveAgents) driveAgents.push(agent);
      else agentsByDriveId.set(agent.driveId, [agent]);
    }

    for (const drive of accessibleDrives) {
      const accessibleAgentsInDrive: AgentSummary[] = [];
      for (const agent of agentsByDriveId.get(drive.id) ?? []) {
        // Build agent info object
        const agentInfo: AgentSummary = {
          id: agent.id,
          title: agent.title,
          isPrivate: agent.isPrivate,
          parentId: agent.parentId || 'root',
          position: agent.position,
          aiProvider: agent.aiProvider || 'default',
          aiModel: agent.aiModel || 'default',
          hasWelcomeMessage: !!agent.content,
          createdAt: agent.createdAt,
          updatedAt: agent.updatedAt,
          driveId: drive.id,
          driveName: drive.name,
          driveSlug: drive.slug,
          hasSystemPrompt: !!agent.systemPrompt,
          defaultEnvId: agent.defaultEnvId,
          sandboxEnabled: agent.sandboxEnabled,
        };

        // Add system prompt if requested
        if (includeSystemPrompt && agent.systemPrompt) {
          agentInfo.systemPrompt = agent.systemPrompt;
        } else if (agent.systemPrompt) {
          agentInfo.systemPromptPreview = agent.systemPrompt.substring(0, 100) +
            (agent.systemPrompt.length > 100 ? '...' : '');
        }

        // Add tools information if requested
        if (includeTools) {
          agentInfo.enabledTools = Array.isArray(agent.enabledTools) ? agent.enabledTools : [];
          agentInfo.enabledToolsCount = Array.isArray(agent.enabledTools) ? agent.enabledTools.length : 0;
        }

        accessibleAgentsInDrive.push(agentInfo);
        allAccessibleAgents.push(agentInfo);
      }

      totalAgentCount += accessibleAgentsInDrive.length;

      // Add drive entry if groupByDrive is enabled
      if (groupByDrive) {
        const relationship = relationships.get(drive.id);
        agentsByDrive.push({
          driveId: drive.id,
          driveName: drive.name,
          driveSlug: drive.slug,
          agentCount: accessibleAgentsInDrive.length,
          agents: accessibleAgentsInDrive,
          sandboxEligible: Boolean(sandboxEligibleByDrive.get(drive.id)),
          ...(sandboxEligibleByDrive.get(drive.id) === 'home' && { sandboxHomeOnly: true }),
          ...(drivesWithoutEnvironmentPlan.has(drive.id) && { environmentsNeedPro: true }),
          ...(auth.tokenType === 'session' && {
            canCreateEnvironment: relationship ? canAdministerDrive(relationship) : false,
          }),
          localEnvsEnabled,
        });
      }
    }

    loggers.api.info('Listed agents across all drives', {
      driveCount: accessibleDrives.length,
      totalAgents: totalAgentCount,
      userId
    });

    const baseResult = {
      success: true,
      localEnvsEnabled,
      totalCount: totalAgentCount,
      driveCount: accessibleDrives.length,
      summary: `Found ${totalAgentCount} accessible AI agent(s) across ${accessibleDrives.length} drive(s)`,
      stats: {
        accessibleDrives: accessibleDrives.length,
        totalAgents: totalAgentCount,
        withSystemPrompt: allAccessibleAgents.filter(a => a.hasSystemPrompt).length,
        withTools: allAccessibleAgents.filter(a => (a.enabledToolsCount || 0) > 0).length,
        averageAgentsPerDrive: accessibleDrives.length > 0 ? Math.round((totalAgentCount / accessibleDrives.length) * 10) / 10 : 0
      },
      nextSteps: [
        totalAgentCount > 0 ? 'Use read_page to view full agent configurations' : 'No agents found - consider creating some',
        'Use spawn_session (with the agent id as `agent`) to delegate to specific agents',
        'Use list_agents for drive-specific agent listings',
        `Accessible drives: ${accessibleDrives.map(d => d.name).join(', ')}`
      ]
    };

    auditRequest(request, { eventType: 'data.read', userId, resourceType: 'page_agent', resourceId: 'list', details: {
      action: 'list_agents_multi_drive',
      driveCount: accessibleDrives.length,
      agentCount: totalAgentCount,
    } });

    if (groupByDrive) {
      return NextResponse.json({ ...baseResult, agentsByDrive });
    }

    return NextResponse.json({ ...baseResult, agents: allAccessibleAgents });

  } catch (error) {
    loggers.api.error('Error listing agents across drives:', error as Error);
    return NextResponse.json(
      { error: `Failed to list agents across drives: ${error instanceof Error ? error.message : String(error)}` },
      { status: 500 }
    );
  }
}
