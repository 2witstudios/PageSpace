import { NextResponse } from 'next/server';
import { authenticateRequestWithOptions, isAuthError, checkMCPPageScope, canPrincipalEditPage, isScopedMCPAuth } from '@/lib/auth';
import { db } from '@pagespace/db/db'
import { eq } from '@pagespace/db/operators'
import { pages, drives } from '@pagespace/db/schema/core';
import { resolveEnvInDrive } from '@/lib/drive-envs/drive-envs-runtime';
import { pageSpaceTools } from '@/lib/ai/core/ai-tools';
import { filterToolsForMcpScope } from '@/lib/ai/core/tool-filtering';
import { modelProviderFromFamily, validateExplicitAgentModelChoice } from '@/lib/ai/core/model-choices';
import { loggers } from '@pagespace/lib/logging/logger-config'
import { auditRequest } from '@pagespace/lib/audit/audit-log';
import { getActorInfo } from '@pagespace/lib/monitoring/activity-logger';
import { applyPageMutation, orgModelPolicyErrorResponse, PageRevisionMismatchError } from '@/services/api/page-mutation-service';
import { broadcastPageEvent, createPageEventPayload } from '@/lib/websocket';
import { actorFromAuth, deniedResponse } from '@/lib/auth/request-actor';
import { isDriveLead } from '@pagespace/lib/permissions/drive-relationship';
import { getDreamOwnerId } from '@/lib/dreams/dream-owner';
import { agentSkillSettings, parseSkillSettingsUpdate } from '@pagespace/lib/commands/skill-access';
import { AGENT_ORB_COLORS, isAgentOrbColor } from '@pagespace/lib/agents/orb-color';
import { isCallableToolKey } from '@pagespace/lib/callable-tools/callable-tool-core';
import { listSelectableSkills } from '@/lib/commands/selectable-skills';

const AUTH_OPTIONS_READ = { allow: ['session', 'mcp'] as const, requireCSRF: false };
const AUTH_OPTIONS_WRITE = { allow: ['session', 'mcp'] as const, requireCSRF: true };

/**
 * GET - Get Page AI agent configuration
 */
export async function GET(
  request: Request,
  context: { params: Promise<{ pageId: string }> }
) {
  try {
    const auth = await authenticateRequestWithOptions(request, AUTH_OPTIONS_READ);
    if (isAuthError(auth)) return auth.error;
    const actor = actorFromAuth(auth);
    // Fixed by the credential alone, before any request-controlled branch reads it.
    const mcpScoped = isScopedMCPAuth(auth);
    const userId = auth.userId;

    const { pageId } = await context.params;

    // Check MCP token scope before page access
    const scopeError = await checkMCPPageScope(auth, pageId);
    if (scopeError) return scopeError;

    // Check if user has permission to view this page
    const canView = await canPrincipalEditPage(auth, pageId);
    if (!canView) {
      return deniedResponse(actor, pageId, NextResponse.json(
        { error: 'You do not have permission to view this page configuration' },
        { status: 403 }
      ));
    }

    // Get page configuration
    const [page] = await db.select().from(pages).where(eq(pages.id, pageId));
    if (!page) {
      return NextResponse.json(
        { error: 'Page not found' },
        { status: 404 }
      );
    }

    // Get available tools for the UI — hide account-level-only tools (e.g.
    // create_drive) from a drive-scoped MCP token, mirroring the runtime
    // chat/consult tool-list filtering.
    const scopedPageSpaceTools = filterToolsForMcpScope(pageSpaceTools, mcpScoped);
    const availableTools = Object.entries(scopedPageSpaceTools).map(([toolName, tool]) => ({
      name: toolName,
      description: tool.description || `${toolName} tool`,
    }));

    // The skills this viewer can choose between: built-in skills, their own
    // personal skills and the agent's drive's skills (loadAvailableCommands
    // applies the owner gate and entry-page access; membership verified here).
    const skillSettings = agentSkillSettings(page);
    const availableSkills = await listSelectableSkills(actor, page.driveId);

    // Fetch the drive's prompt for reference in UI
    let drivePrompt: string | null = null;
    try {
      const [drive] = await db
        .select({ drivePrompt: drives.drivePrompt })
        .from(drives)
        .where(eq(drives.id, page.driveId))
        .limit(1);
      drivePrompt = drive?.drivePrompt || null;
    } catch (error) {
      loggers.api.error('Error fetching drive prompt:', error as Error);
      // Continue without drive prompt on error
    }

    auditRequest(request, { eventType: 'data.read', userId, resourceType: 'agent_config', resourceId: pageId, details: { action: 'get_agent_config' } });

    return NextResponse.json({
      pageId,
      systemPrompt: page.systemPrompt || '',
      // null = every tool; [] = none.
      enabledTools: page.enabledTools as string[] | null,
      availableTools,
      aiProvider: page.aiProvider || '',
      aiModel: page.aiModel || '',
      includeDrivePrompt: page.includeDrivePrompt ?? false,
      drivePrompt,
      agentDefinition: page.agentDefinition || '',
      visibleToGlobalAssistant: page.visibleToGlobalAssistant ?? true,
      includePageTree: page.includePageTree ?? false,
      pageTreeScope: page.pageTreeScope ?? 'children',
      toolExposureMode: page.toolExposureMode ?? 'upfront',
      sandboxEnabled: page.sandboxEnabled ?? false,
      defaultEnvId: page.defaultEnvId ?? null,
      dreamEnabled: page.dreamEnabled ?? false,
      orbColor: page.orbColor ?? null,
      // null = every skill the agent's tools support; a list = only those.
      enabledSkills: skillSettings.enabledSkills,
      pinnedSkills: skillSettings.pinnedSkills,
      availableSkills,
    });
  } catch (error) {
    loggers.api.error('Error fetching page agent configuration:', error as Error);
    return NextResponse.json(
      { error: 'Failed to fetch agent configuration' },
      { status: 500 }
    );
  }
}

/**
 * PATCH - Update Page AI agent configuration
 */
export async function PATCH(
  request: Request,
  context: { params: Promise<{ pageId: string }> }
) {
  try {
    const auth = await authenticateRequestWithOptions(request, AUTH_OPTIONS_WRITE);
    if (isAuthError(auth)) return auth.error;
    const actor = actorFromAuth(auth);
    // Fixed by the credential alone, before any request-controlled branch reads it.
    const mcpScoped = isScopedMCPAuth(auth);
    const userId = auth.userId;

    const { pageId } = await context.params;
    const body = await request.json();
    const {
      systemPrompt,
      enabledTools,
      aiProvider,
      aiModel,
      includeDrivePrompt,
      agentDefinition,
      visibleToGlobalAssistant,
      includePageTree,
      pageTreeScope,
      toolExposureMode,
      sandboxEnabled,
      defaultEnvId,
      dreamEnabled,
      orbColor,
      enabledSkills,
      pinnedSkills,
      expectedRevision,
    } = body;
    const skillUpdate = parseSkillSettingsUpdate({ enabledSkills, pinnedSkills });
    if (!skillUpdate.ok) {
      return NextResponse.json({ error: skillUpdate.error }, { status: 400 });
    }

    // Check MCP token scope before page access
    const scopeError = await checkMCPPageScope(auth, pageId);
    if (scopeError) return scopeError;

    // Check if user has permission to edit this page
    const canEdit = await canPrincipalEditPage(auth, pageId);
    if (!canEdit) {
      return deniedResponse(actor, pageId, NextResponse.json(
        { error: 'You do not have permission to edit this page configuration' },
        { status: 403 }
      ));
    }

    // Validate the page exists
    const [page] = await db.select().from(pages).where(eq(pages.id, pageId));
    if (!page) {
      return NextResponse.json(
        { error: 'Page not found' },
        { status: 404 }
      );
    }

    // Validate enabled tools (ensure they exist in available tools). A
    // drive-scoped MCP token cannot newly enable an account-level-only tool
    // (e.g. create_drive) — mirrors the runtime chat/consult tool-list
    // filtering, so a scoped caller can't configure a tool it will never be
    // permitted to invoke.
    // A saved tool (`tool__<name>`) an agent was given is in no registry; keeping one the
    // agent already has is always allowed, so editing the rest of the list still saves.
    if (enabledTools && Array.isArray(enabledTools)) {
      const availableToolNames = Object.keys(filterToolsForMcpScope(pageSpaceTools, mcpScoped));
      const storedTools = (page.enabledTools as string[] | null) ?? [];
      const invalidTools = enabledTools.filter(
        tool => !availableToolNames.includes(tool) && !(storedTools.includes(tool) && isCallableToolKey(tool)),
      );
      if (invalidTools.length > 0) {
        return NextResponse.json(
          { error: `Invalid tools: ${invalidTools.join(', ')}` },
          { status: 400 }
        );
      }
    }

    const requestedProvider = aiProvider === undefined ? undefined : modelProviderFromFamily(aiProvider.trim());
    if (requestedProvider !== undefined || aiModel !== undefined) {
      const nextProvider = requestedProvider ?? page.aiProvider;
      const nextModel = aiModel === undefined ? page.aiModel : aiModel.trim();
      const reason = await validateExplicitAgentModelChoice(nextProvider, nextModel, userId);
      if (reason) return NextResponse.json({ error: reason }, { status: 400 });
    }

    // Update page configuration
    const updateData: Partial<typeof page> = {};

    if (systemPrompt !== undefined) {
      updateData.systemPrompt = systemPrompt.trim() || null;
    }

    if (enabledTools !== undefined) {
      // Preserve empty arrays - don't convert to null
      updateData.enabledTools = Array.isArray(enabledTools) ? enabledTools : null;
    }

    if (skillUpdate.value.enabledSkills !== undefined) {
      updateData.enabledSkills = skillUpdate.value.enabledSkills;
    }
    if (skillUpdate.value.pinnedSkills !== undefined) {
      updateData.pinnedSkills = skillUpdate.value.pinnedSkills;
    }

    if (requestedProvider !== undefined) {
      updateData.aiProvider = requestedProvider || null;
    }

    if (aiModel !== undefined) {
      updateData.aiModel = aiModel.trim() || null;
    }

    if (includeDrivePrompt !== undefined) {
      updateData.includeDrivePrompt = Boolean(includeDrivePrompt);
    }

    if (agentDefinition !== undefined) {
      updateData.agentDefinition = agentDefinition.trim() || null;
    }

    if (visibleToGlobalAssistant !== undefined) {
      updateData.visibleToGlobalAssistant = Boolean(visibleToGlobalAssistant);
    }

    if (includePageTree !== undefined) {
      updateData.includePageTree = Boolean(includePageTree);
    }

    if (pageTreeScope !== undefined) {
      // Validate scope value
      if (pageTreeScope === 'children' || pageTreeScope === 'drive') {
        updateData.pageTreeScope = pageTreeScope;
      }
    }

    if (toolExposureMode !== undefined) {
      // Validate mode value
      if (toolExposureMode === 'upfront' || toolExposureMode === 'search') {
        updateData.toolExposureMode = toolExposureMode;
      }
    }

    if (sandboxEnabled !== undefined) {
      // REJECTED, not coerced, on both doors that write this field: `Boolean("false")`
      // is `true`, and this switch decides whether a stored sandbox allowlist is
      // granted at all. Hardening only the sibling route would leave the trap
      // reachable through this one.
      if (typeof sandboxEnabled !== 'boolean') {
        return NextResponse.json(
          { error: 'sandboxEnabled must be a boolean' },
          { status: 400 }
        );
      }
      updateData.sandboxEnabled = sandboxEnabled;
    }

    if (defaultEnvId !== undefined) {
      // Reject, not coerce — mirrors sandboxEnabled's rule above. `""` is
      // invalid input, not "None": the settings picker's "None" option sends
      // `null` explicitly.
      if (defaultEnvId !== null && typeof defaultEnvId !== 'string') {
        return NextResponse.json(
          { error: 'defaultEnvId must be a string or null' },
          { status: 400 }
        );
      }
      if (defaultEnvId === '') {
        return NextResponse.json(
          { error: 'defaultEnvId must be a non-empty string or null' },
          { status: 400 }
        );
      }
      if (defaultEnvId === null) {
        updateData.defaultEnvId = null;
      } else {
        // `resolveEnvInDrive` collapses "no such env" and "exists but belongs
        // to a different drive" into a single null — deliberately, per its
        // own doc comment, so this route cannot become the oracle a caller
        // uses to enumerate env ids across drives it can't see (review —
        // general-purpose self-review, PR #2513: the earlier hand-rolled
        // version split these into 404 vs 400, reopening exactly the leak
        // `resolveEnvInDrive` and the spawn route's collapsed `env_not_found`
        // both exist to close).
        const env = await resolveEnvInDrive(defaultEnvId, page.driveId);
        if (!env) {
          return NextResponse.json(
            { error: 'Environment not found' },
            { status: 404 }
          );
        }
        updateData.defaultEnvId = defaultEnvId;
      }
    }

    if (orbColor !== undefined) {
      if (orbColor !== null && !isAgentOrbColor(orbColor)) {
        return NextResponse.json(
          { error: `orbColor must be null or one of: ${AGENT_ORB_COLORS.join(', ')}` },
          { status: 400 }
        );
      }
      if (page.type !== 'AI_CHAT') {
        return NextResponse.json(
          { error: 'Only AI agents have an orb' },
          { status: 400 }
        );
      }
      updateData.orbColor = orbColor;
    }

    if (dreamEnabled !== undefined) {
      // Rejected, not coerced, like sandboxEnabled: `Boolean("false")` is `true`, and
      // this switch starts nightly model calls on the owner's credits (SLP-3.1).
      if (typeof dreamEnabled !== 'boolean') {
        return NextResponse.json(
          { error: 'dreamEnabled must be a boolean' },
          { status: 400 }
        );
      }
      if (page.type !== 'AI_CHAT') {
        return NextResponse.json(
          { error: 'Only AI agents can dream' },
          { status: 400 }
        );
      }
      // D10: dreams run on the drive owner's conversations and credits, so only the owner turns them on or off.
      if (!isDriveLead(userId, { ownerId: await getDreamOwnerId(pageId) })) {
        return deniedResponse(actor, pageId, NextResponse.json(
          { error: 'Only the owner of this agent\'s drive can turn dreaming on or off: dreams read their conversations and use their credits.', code: 'not_owner' },
          { status: 403 }
        ));
      }
      updateData.dreamEnabled = dreamEnabled;
    }

    // Only update if there are changes
    let responsePage = page;
    if (Object.keys(updateData).length > 0) {
      try {
        const actorInfo = await getActorInfo(userId);
        await applyPageMutation({
          pageId,
          operation: 'agent_config_update',
          updates: updateData,
          updatedFields: Object.keys(updateData),
          expectedRevision: typeof expectedRevision === 'number' ? expectedRevision : undefined,
          context: {
            userId,
            actorEmail: actorInfo.actorEmail,
            actorDisplayName: actorInfo.actorDisplayName,
            resourceType: 'agent',
          },
        });
      } catch (error) {
        // POL-8: a model or provider the drive's org does not allow is refused, nothing saved.
        const refused = orgModelPolicyErrorResponse(error);
        if (refused) return NextResponse.json(refused.body, { status: refused.status });
        if (error instanceof PageRevisionMismatchError) {
          return NextResponse.json(
            {
              error: error.message,
              currentRevision: error.currentRevision,
              expectedRevision: error.expectedRevision,
            },
            { status: error.expectedRevision === undefined ? 428 : 409 }
          );
        }
        throw error;
      }

      const [updatedPage] = await db
        .select()
        .from(pages)
        .where(eq(pages.id, pageId))
        .limit(1);
      if (updatedPage) {
        responsePage = updatedPage;
      }

      loggers.api.info('Page agent configuration updated', {
        pageId,
        userId,
        updatedFields: Object.keys(updateData),
      });

      try {
        await broadcastPageEvent(
          createPageEventPayload(responsePage.driveId, pageId, 'updated'),
        );
      } catch (broadcastError) {
        loggers.api.error('Failed to broadcast agent config update', broadcastError as Error);
      }
    }

    auditRequest(request, { eventType: 'data.write', userId, resourceType: 'agent_config', resourceId: pageId, details: { action: 'update_agent_config', updatedFields: Object.keys(updateData) } });

    return NextResponse.json({
      success: true,
      message: 'Agent configuration updated successfully',
      systemPrompt: responsePage.systemPrompt || '',
      enabledTools: responsePage.enabledTools as string[] | null,
      aiProvider: responsePage.aiProvider || '',
      aiModel: responsePage.aiModel || '',
      includeDrivePrompt: responsePage.includeDrivePrompt ?? false,
      agentDefinition: responsePage.agentDefinition || '',
      visibleToGlobalAssistant: responsePage.visibleToGlobalAssistant ?? true,
      includePageTree: responsePage.includePageTree ?? false,
      pageTreeScope: responsePage.pageTreeScope ?? 'children',
      toolExposureMode: responsePage.toolExposureMode ?? 'upfront',
      sandboxEnabled: responsePage.sandboxEnabled ?? false,
      defaultEnvId: responsePage.defaultEnvId ?? null,
      dreamEnabled: responsePage.dreamEnabled ?? false,
      orbColor: responsePage.orbColor ?? null,
      ...agentSkillSettings(responsePage),
    });
  } catch (error) {
    loggers.api.error('Error updating page agent configuration:', error as Error);
    return NextResponse.json(
      { error: 'Failed to update agent configuration' },
      { status: 500 }
    );
  }
}

/**
 * PUT - Update Page AI agent configuration (alias for PATCH)
 */
export { PATCH as PUT };
