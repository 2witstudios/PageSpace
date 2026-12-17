import { parseSkillSettingsUpdate } from '@pagespace/lib/commands/skill-access';
import { NextResponse } from 'next/server';
import { authenticateRequestWithOptions, isAuthError, checkMCPDriveScope, canPrincipalEditPage, isScopedMCPAuth } from '@/lib/auth';

const AUTH_OPTIONS = { allow: ['session', 'mcp'] as const, requireCSRF: true };
import { broadcastPageEvent, createPageEventPayload } from '@/lib/websocket';
import { getAppDriveMembership } from '@pagespace/lib/permissions/app-permissions';
import { pageSpaceTools } from '@/lib/ai/core/ai-tools';
import { filterToolsForMcpScope } from '@/lib/ai/core/tool-filtering';
import {
  describeAgentToolSurface,
  formatConfigSurfaceNotes,
  toolSurfaceEcho,
} from '@/lib/ai/core/agent-tool-surface';
import { DEFAULT_PROVIDER, DEFAULT_MODEL } from '@/lib/ai/core/ai-providers-config';
import { modelProviderFromFamily, validateExplicitAgentModelChoice } from '@/lib/ai/core/model-choices';
import { agentModelSaveRefusal } from '@/lib/ai/core/org-model-policy';
import { loggers } from '@pagespace/lib/logging/logger-config';
import { auditRequest } from '@pagespace/lib/audit/audit-log';
import { pageAgentRepository, type AgentData } from '@/lib/repositories/page-agent-repository';
import { db } from '@pagespace/db/db';
import { pages } from '@pagespace/db/schema/core';
import { driveAgentMembers } from '@pagespace/db/schema/members';
import { getUserDriveAccess } from '@pagespace/lib/permissions/permissions';
import { isDriveLead } from '@pagespace/lib/permissions/drive-relationship';
import { actorFromAuth, deniedResponse } from '@/lib/auth/request-actor';

/**
 * POST /api/ai/page-agents/create
 * Create a new AI agent with custom system prompt and tool configuration
 */
export async function POST(request: Request) {
  try {
    const auth = await authenticateRequestWithOptions(request, AUTH_OPTIONS);
    if (isAuthError(auth)) {
      auditRequest(request, { eventType: 'authz.access.denied', resourceType: 'page_agent', resourceId: 'create', details: { reason: 'auth_failed', method: 'POST', authFailureReason: auth.authFailureReason }, riskScore: 0.5 });
      return auth.error;
    }
    const { userId } = auth;
    // Read once, up front: whether a drive-scoped MCP token is calling decides which tools it may enable.
    const mcpScoped = isScopedMCPAuth(auth);

    const body = await request.json();
    const { driveId, parentId, title, systemPrompt, enabledTools, aiProvider, aiModel, welcomeMessage, sandboxEnabled, enabledSkills, pinnedSkills } = body;
    const skillUpdate = parseSkillSettingsUpdate({ enabledSkills, pinnedSkills });
    if (!skillUpdate.ok) {
      return NextResponse.json({ error: skillUpdate.error }, { status: 400 });
    }

    if (!driveId || !title || !systemPrompt) {
      return NextResponse.json(
        { error: 'driveId, title, and systemPrompt are required' },
        { status: 400 }
      );
    }

    // Get the drive directly by ID
    const drive = await pageAgentRepository.getDriveById(driveId);

    if (!drive) {
      return NextResponse.json(
        { error: `Drive with ID "${driveId}" not found` },
        { status: 404 }
      );
    }

    // Enforce MCP token scope
    const scopeError = checkMCPDriveScope(auth, driveId);
    if (scopeError) {
      auditRequest(request, { eventType: 'authz.access.denied', userId, resourceType: 'page_agent', resourceId: 'create', details: { reason: 'mcp_drive_scope_denied', driveId, method: 'POST' }, riskScore: 0.5 });
      return scopeError;
    }

    // Lead ownership alone cannot satisfy an organization's credential policy.
    const actor = actorFromAuth(auth);
    if (!(await getUserDriveAccess(actor, driveId))) {
      return deniedResponse(actor, driveId, NextResponse.json(
        { error: 'You do not have access to this drive' }, { status: 403 },
      ));
    }

    // If parentId is provided, verify it exists and belongs to this drive
    if (parentId) {
      const parentPage = await pageAgentRepository.getParentPage(parentId, driveId);

      if (!parentPage) {
        return NextResponse.json(
          { error: `Parent page with ID "${parentId}" not found in this drive` },
          { status: 404 }
        );
      }
    }

    // Check permissions for agent creation
    if (parentId) {
      // Creating in a folder - check permissions on parent page
      const canEdit = await canPrincipalEditPage(auth, parentId);
      if (!canEdit) {
        auditRequest(request, { eventType: 'authz.access.denied', userId, resourceType: 'page_agent', resourceId: 'create', details: { reason: 'no_edit_permission_on_parent', parentId, driveId, method: 'POST' }, riskScore: 0.5 });
        return deniedResponse(actorFromAuth(auth), parentId, NextResponse.json(
          { error: 'Insufficient permissions to create agents in this folder' },
          { status: 403 }
        ));
      }
    } else {
      // Creating at root level — owner-only. An explicit-role key needs the
      // OWNER role (its role replaces its owner's identity); an inherited key
      // falls through to the user ownership check (it IS the owner acting).
      if (mcpScoped) {
        const membership = await getAppDriveMembership(actorFromAuth(auth), auth.tokenId, driveId);
        if (!membership || (membership.role !== null && membership.role !== 'OWNER')) {
          auditRequest(request, { eventType: 'authz.access.denied', userId, resourceType: 'page_agent', resourceId: 'create', details: { reason: 'token_role_not_owner', driveId, method: 'POST' }, riskScore: 0.5 });
          return NextResponse.json(
            { error: 'Only drive owners can create agents at the root level' },
            { status: 403 }
          );
        }
      }
      if (!isDriveLead(userId, drive)) {
        auditRequest(request, { eventType: 'authz.access.denied', userId, resourceType: 'page_agent', resourceId: 'create', details: { reason: 'not_drive_owner', driveId, method: 'POST' }, riskScore: 0.5 });
        return NextResponse.json(
          { error: 'Only drive owners can create agents at the root level' },
          { status: 403 }
        );
      }
    }

    // Validate enabled tools. A drive-scoped MCP token cannot newly enable an
    // account-level-only tool (e.g. create_drive) — mirrors the runtime
    // chat/consult tool-list filtering.
    if (enabledTools && enabledTools.length > 0) {
      const availableToolNames = Object.keys(filterToolsForMcpScope(pageSpaceTools, mcpScoped));
      const invalidTools = enabledTools.filter((toolName: string) => !availableToolNames.includes(toolName));
      if (invalidTools.length > 0) {
        return NextResponse.json(
          { error: `Invalid tools specified: ${invalidTools.join(', ')}. Available tools: ${availableToolNames.join(', ')}` },
          { status: 400 }
        );
      }
    }

    // The per-agent sandbox switch, settable AT BIRTH (issue #2460). Without it
    // an agent created here with `enabledTools: ['bash', …]` was born in the
    // contradiction this PR exists to end: the names stored, the switch off, and
    // a response below cheerfully listing tools it would never be granted.
    // Rejected rather than coerced, like the other doors that write it —
    // `Boolean("false")` is `true`.
    if (sandboxEnabled !== undefined && typeof sandboxEnabled !== 'boolean') {
      return NextResponse.json(
        { error: 'sandboxEnabled must be a boolean' },
        { status: 400 }
      );
    }

    // A partial body keeps the existing product default pair.
    let agentProvider: string = DEFAULT_PROVIDER;
    let agentModel: string = DEFAULT_MODEL;

    if (aiProvider && aiModel) {
      if (typeof aiProvider !== 'string' || typeof aiModel !== 'string') {
        return NextResponse.json({ error: 'Choose a valid chat model.' }, { status: 400 });
      }
      agentProvider = modelProviderFromFamily(aiProvider);
      agentModel = aiModel;
      const invalid = await validateExplicitAgentModelChoice(agentProvider, agentModel, userId);
      if (invalid) return NextResponse.json({ error: invalid }, { status: 400 });
      const decision = await agentModelSaveRefusal(drive.id, { provider: agentProvider, modelId: agentModel });
      if (!decision.ok) {
        return NextResponse.json({ error: decision.message, code: decision.code, policy: decision.policy }, { status: decision.status });
      }
    }

    // Get next position
    const nextPosition = await pageAgentRepository.getNextPosition(drive.id, parentId || null);

    const agentData: AgentData = {
      title,
      type: 'AI_CHAT',
      content: welcomeMessage || '',
      position: nextPosition,
      driveId: drive.id,
      parentId: parentId || null,
      isTrashed: false,
      systemPrompt,
      aiProvider: agentProvider,
      aiModel: agentModel,
      createdBy: userId,
    };

    // Add optional configuration (save even if empty array)
    if (enabledTools !== undefined) {
      agentData.enabledTools = enabledTools;
    }
    if (sandboxEnabled !== undefined) {
      agentData.sandboxEnabled = sandboxEnabled;
    }
    if (skillUpdate.value.enabledSkills !== undefined) {
      agentData.enabledSkills = skillUpdate.value.enabledSkills;
    }
    if (skillUpdate.value.pinnedSkills !== undefined) {
      agentData.pinnedSkills = skillUpdate.value.pinnedSkills;
    }

    // Create the agent and membership atomically so there is never an agent
    // without a drive role (partial failure rolls back both).
    const newAgent = await db.transaction(async (tx) => {
      const [created] = await tx
        .insert(pages)
        .values(agentData)
        .returning({ id: pages.id, title: pages.title, type: pages.type });

      await tx.insert(driveAgentMembers).values({
        driveId: drive.id,
        agentPageId: created.id,
        role: 'MEMBER',
        addedBy: userId,
      });

      return created;
    });

    // Broadcast agent creation event
    await broadcastPageEvent(
      createPageEventPayload(driveId, newAgent.id, 'created', {
        parentId,
        title: newAgent.title,
        type: newAgent.type
      })
    );

    loggers.api.info('AI agent created', {
      agentId: newAgent.id,
      title,
      driveId,
      parentId,
      userId
    });

    auditRequest(request, { eventType: 'data.write', userId, resourceType: 'page_agent', resourceId: newAgent.id, details: {
      action: 'create_agent',
      driveId,
    } });

    // What the stored config becomes at runtime, computed exactly as the update
    // doors compute it so a create and an update never describe the same agent
    // differently.
    const toolSurface = describeAgentToolSurface({
      enabledTools: Array.isArray(enabledTools) ? enabledTools : null,
      sandboxEnabled: Boolean(agentData.sandboxEnabled),
      // Creation does not set the exposure mode, so it is the column default.
      toolExposureMode: 'upfront',
      registeredToolNames: Object.keys(filterToolsForMcpScope(pageSpaceTools, mcpScoped)),
    });
    const toolSurfaceNotes = formatConfigSurfaceNotes(toolSurface);

    return NextResponse.json({
      success: true,
      id: newAgent.id,
      title: newAgent.title,
      type: 'AI_CHAT',
      parentId: parentId || 'root',
      message: toolSurface.blocked.length > 0
        ? `Created AI agent "${title}", but ${toolSurface.blocked.length} configured tool(s) will NOT be granted at runtime.`
        : `Successfully created AI agent "${title}" with custom configuration`,
      summary: `Created AI agent "${title}" in ${parentId ? `parent ${parentId}` : 'drive root'} with ${enabledTools?.length || 0} tools (${toolSurface.granted.length} of them actually granted)`,
      agentConfig: {
        systemPrompt: systemPrompt.substring(0, 100) + (systemPrompt.length > 100 ? '...' : ''),
        enabledToolsCount: enabledTools?.length || 0,
        enabledTools: enabledTools || [],
        // STORED vs EFFECTIVE, the same block every other config door reports.
        ...toolSurfaceEcho(toolSurface),
        sandboxEnabled: Boolean(agentData.sandboxEnabled),
        aiProvider: agentData.aiProvider,
        aiModel: agentData.aiModel,
        hasWelcomeMessage: !!welcomeMessage
      },
      ...(toolSurfaceNotes.length > 0 ? { warnings: toolSurfaceNotes } : {}),
      stats: {
        pageType: 'AI_CHAT',
        location: parentId ? `Parent ID: ${parentId}` : 'Drive root',
        configuredTools: enabledTools?.length || 0,
        hasSystemPrompt: true
      },
      nextSteps: [
        `AI agent "${title}" is ready to use`,
        // What it can ACTUALLY call — the old line listed whatever was stored,
        // which is the sentence the reporter of #2460 believed for three spawns.
        // An agent created with no allowlist is unrestricted; naming its ninety
        // tools here would be noise, so it says so instead.
        toolSurface.configured === null
          ? `Agent can call every available tool (${toolSurface.granted.length})`
          : `Agent can call ${toolSurface.granted.length} tool(s): ${toolSurface.granted.join(', ') || 'none'}`,
        'Start a conversation to test the agent\'s behavior',
        `Agent ID: ${newAgent.id} - use this for further operations`,
        'Use read_page to view the agent\'s full configuration'
      ]
    });

  } catch (error) {
    loggers.api.error('Error creating AI agent:', error as Error);
    return NextResponse.json(
      { error: 'Failed to create AI agent' },
      { status: 500 }
    );
  }
}
