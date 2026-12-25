import { tool } from 'ai';
import { z } from 'zod';
import { db } from '@pagespace/db/db'
import { eq } from '@pagespace/db/operators'
import { drives } from '@pagespace/db/schema/core'
import { slugify } from '@pagespace/lib/utils/utils';
import { isReservedDriveName, isHomeDrive, homeDriveActionError } from '@pagespace/lib/services/drive-guards';
import { logDriveActivity, getActorInfo } from '@pagespace/lib/monitoring/activity-logger';
import { getDriveAccessWithDrive, getDriveById, isValidDriveHomePage, updateDrive, listAccessibleDrives } from '@pagespace/lib/services/drive-service';
import { createDriveForCaller } from '@/lib/drives/create-drive-for-caller';
import { broadcastDriveEvent, createDriveEventPayload } from '@/lib/websocket';
import { getDriveRecipientUserIds } from '@pagespace/lib/services/drive-member-service';
import { listAgentDrives } from '@pagespace/lib/services/drive-agent-service';
import type { ToolExecutionContext } from '../core/types';
import { drivesForModel } from '../core/drive-model-reach';
import { resolveActingAgentId, filterDriveIdsByAppTokenScope, filterAgentDriveIdsByActorReach, filterDriveIdsByMcpScope, filterDriveIdsForActor, drivesOfActingAgent, driveDeniedByAppToken, isMcpScoped, canActorManageDrive, toolActor } from './actor-permissions';
import { syncPublishedHomeRoot } from '@/lib/canvas/publish-page';
import { loadDriveLeadAuthority } from '@pagespace/lib/permissions/drive-relationship-loader';
import { derivedCredentialEvidence } from '@pagespace/lib/permissions/access-actor';

// Helper: Extract AI attribution context with actor info for activity logging
async function getAiContextWithActor(context: ToolExecutionContext) {
  const actorInfo = await getActorInfo(context.userId);
  // Build chain metadata (Tier 1)
  const chainMetadata = {
    ...(context.parentAgentId && { parentAgentId: context.parentAgentId }),
    ...(context.parentConversationId && { parentConversationId: context.parentConversationId }),
    ...(context.agentChain?.length && { agentChain: context.agentChain }),
    ...(context.requestOrigin && { requestOrigin: context.requestOrigin }),
  };

  return {
    ...actorInfo,
    isAiGenerated: true,
    aiProvider: context.aiProvider,
    aiModel: context.aiModel,
    aiConversationId: context.conversationId,
    metadata: Object.keys(chainMetadata).length > 0 ? chainMetadata : undefined,
  };
}

/**
 * The line for a list of drives some of which the run's model may not be shown (the reach filters below drop them). It
 * speaks only of drives within the run's own reach: one closed to it for another reason is not hinted at.
 */
async function modelNote(context: ToolExecutionContext, drives: Array<{ id: string; orgId?: string | null }>): Promise<string | null> {
  const scoped = filterDriveIdsByMcpScope(context, drives.map((drive) => drive.id));
  const reach = new Set(await drivesOfActingAgent(context, await filterDriveIdsForActor(context, scoped)));
  return (await drivesForModel(drives.filter((drive) => reach.has(drive.id)), context)).note;
}

export const driveTools = {
  /**
   * Discover what workspaces/drives are available to the user
   */
  list_drives: tool({
    description: 'List all available workspaces/drives that the user has access to. Returns drive names, slugs, and basic metadata.',
    inputSchema: z.object({}),
    execute: async ({}, { experimental_context: context }) => {
      const userId = (context as ToolExecutionContext)?.userId;
      if (!userId) {
        throw new Error('User authentication required');
      }

      // Page-agents are scoped to their explicit drive memberships (plus their
      // home drive), so discovery matches where they can actually act — unless
      // they've opted into user-scoped reach, which falls through to the
      // user-scoped enumeration below (matching multi_drive_list_agents). The
      // user / global assistant path (no agentPageId) stays user-scoped below.
      const agentPageId = await resolveActingAgentId(context as ToolExecutionContext);
      if (agentPageId) {
        try {
          const allAgentDrives = await listAgentDrives(agentPageId);
          // Ceiling a scoped MCP token to its allowed drives + its own role's
          // view access, and an Imago agent to the user's drives (no-op otherwise).
          const scopedIds = new Set(
            await filterAgentDriveIdsByActorReach(context as ToolExecutionContext, allAgentDrives.map((d) => d.driveId)),
          );
          const agentDrives = allAgentDrives.filter((d) => scopedIds.has(d.driveId));
          const note = await modelNote(context as ToolExecutionContext, allAgentDrives.map((d) => ({ id: d.driveId })));
          return {
            success: true,
            drives: agentDrives.map((d) => ({
              id: d.driveId,
              slug: d.driveSlug,
              title: d.driveName,
              description: '',
              isDefault: false,
            })),
            summary: `Found ${agentDrives.length} workspace${agentDrives.length === 1 ? '' : 's'} this agent can access`,
            ...(note && { note }),
            stats: {
              totalDrives: agentDrives.length,
              driveNames: agentDrives.map((d) => d.driveName),
            },
            nextSteps: agentDrives.length > 0 ? [
              'Use list_pages with both driveSlug and driveId from above to explore the structure of any workspace',
              'Use read_page to examine specific documents for context',
            ] : [note ?? 'This agent has not been added to any drives yet'],
          };
        } catch (error) {
          console.error('Error reading agent drives:', error);
          throw new Error('Failed to read drives');
        }
      }

      try {
        // Full user-scoped reach: owned + member + page-permission drives,
        // excluding trashed ones (same source multi_drive_list_agents uses).
        const accessibleDrives = await listAccessibleDrives(toolActor(context as ToolExecutionContext));

        // Ceiling a scoped MCP token to its allowed drives + its own role's
        // view access (no-op otherwise).
        const scopedIds = new Set(
          await filterDriveIdsByAppTokenScope(
            context as ToolExecutionContext,
            accessibleDrives.map(d => d.id),
          ),
        );
        const uniqueDrives = accessibleDrives.filter(d => scopedIds.has(d.id));
        const note = await modelNote(context as ToolExecutionContext, accessibleDrives);

        return {
          success: true,
          drives: uniqueDrives.map(drive => ({
            id: drive.id,
            slug: drive.slug,
            title: drive.name,
            description: '',
            isDefault: false,
          })),
          summary: `Found ${uniqueDrives.length} workspace${uniqueDrives.length === 1 ? '' : 's'} available`,
          ...(note && { note }),
          stats: {
            totalDrives: uniqueDrives.length,
            driveNames: uniqueDrives.map(d => d.name)
          },
          nextSteps: uniqueDrives.length > 0 ? [
            'Use list_pages with both driveSlug and driveId from above to explore the structure of any workspace',
            'Use read_page to examine specific documents for context'
          ] : [note ?? 'Create a new workspace if needed']
        };
      } catch (error) {
        console.error('Error reading drives:', error);
        throw new Error('Failed to read drives');
      }
    },
  }),

  /**
   * Create a new workspace/drive
   */
  create_drive: tool({
    description: 'Create a new workspace/drive. Use when user explicitly requests a new workspace or when their project clearly doesn\'t fit existing drives — check existing drives (list_drives) first. Ask for confirmation before calling this unless the user was explicit about wanting a new workspace. Optionally set initial drive context to establish workspace memory. Pass orgId to create it in one of the user\'s organizations (it is then owned by that organization); omit it for a personal workspace.',
    inputSchema: z.object({
      name: z.string().describe('The name of the new drive/workspace'),
      context: z.string().max(10000).optional().describe('Optional initial drive context (workspace memory) - information about the project, conventions, or preferences'),
      orgId: z.string().min(1).optional().describe('Optional organization id: create the workspace owned by this organization. The server checks the user may create drives there.'),
    }),
    execute: async ({ name, context: driveContext, orgId }, { experimental_context: context }) => {
      const userId = (context as ToolExecutionContext)?.userId;
      if (!userId) {
        throw new Error('User authentication required');
      }

      // A drive-scoped MCP token is bound to specific drives and cannot create
      // new ones (mirrors the /api/mcp/drives REST gate). No-op for unscoped callers.
      if (isMcpScoped(context as ToolExecutionContext)) {
        throw new Error('This token is scoped to specific drives and cannot create new drives');
      }

      // A brand-new drive is by definition outside a page-agent's existing
      // memberships, so creating one is gated behind the same user-scoped-access
      // opt-in that lets an agent reach beyond its explicit memberships
      // (mirrors the list_drives / multi_drive_list_agents agent branch).
      if (await resolveActingAgentId(context as ToolExecutionContext)) {
        throw new Error('This agent is scoped to its own drive memberships and cannot create new drives. Enable user-scoped access in the agent settings to allow this.');
      }

      try {
        // DRV-3: the one create every door uses — personal, or org-owned from creation when orgId
        // names an org the user may create drives in (decided server-side by createOrgDrive). The
        // org's sign-in policy is judged on the turn's credential evidence (D-OW-45); an automation
        // carries none, so an org that demands a strong or recent sign-in refuses it (fail closed).
        const created = await createDriveForCaller({ userId, name, orgId, drivePrompt: driveContext || null, authentication: derivedCredentialEvidence(toolActor(context as ToolExecutionContext)) });
        if (!created.ok) throw new Error(created.error);
        const newDrive = created.drive;

        // Broadcast drive creation event (only creator receives for new drives)
        await broadcastDriveEvent(
          createDriveEventPayload(newDrive.id, 'created', {
            name: newDrive.name,
            slug: newDrive.slug,
          }),
          [userId]
        );

        // Log activity for AI-generated drive creation
        logDriveActivity(userId, 'create', {
          id: newDrive.id,
          name: newDrive.name,
        }, await getAiContextWithActor(context as ToolExecutionContext));

        // Creating a workspace shifts the agent's focus into it for the rest of
        // this turn — the same mutate-in-place pattern create_page uses for
        // currentWorkingPage. Without this, a "create a workspace, then put these
        // pages in it" turn either throws ("no workspace is currently in view")
        // or, worse, silently fills the workspace the user happened to be in.
        const rawContext = context as ToolExecutionContext | undefined;
        if (rawContext) {
          rawContext.currentWorkingDrive = { id: newDrive.id, name: newDrive.name };
        }

        const contextMessage = driveContext ? ` with initial context (${driveContext.length} chars)` : '';

        return {
          success: true,
          drive: {
            id: newDrive.id,
            name: newDrive.name,
            slug: newDrive.slug,
            hasContext: !!driveContext,
          },
          message: `Successfully created workspace "${newDrive.name}"${contextMessage}`,
          summary: `Created new workspace "${newDrive.name}" with slug "${newDrive.slug}"${contextMessage}`,
          stats: {
            driveName: newDrive.name,
            driveSlug: newDrive.slug,
            contextLength: driveContext?.length || 0,
          },
          nextSteps: [
            `Use list_pages with driveSlug: "${newDrive.slug}" and driveId: "${newDrive.id}" to explore the new workspace`,
            'Create folders and documents to organize your content',
            driveContext ? 'Drive context has been set - use update_drive_context to modify it as you learn more' : 'Consider using update_drive_context to add workspace memory as you learn about the project',
          ]
        };
      } catch (error) {
        console.error('Error creating drive:', error);
        throw new Error(`Failed to create drive: ${error instanceof Error ? error.message : String(error)}`);
      }
    },
  }),

  /**
   * Rename an existing workspace/drive
   */
  rename_drive: tool({
    description: 'Rename an existing workspace/drive. Only the drive owner can rename their drives.',
    inputSchema: z.object({
      currentName: z.string().describe('Current name of the drive for display context'),
      driveId: z.string().describe('The unique ID of the drive to rename'),
      name: z.string().describe('The new name for the drive'),
    }),
    execute: async ({ currentName, driveId, name }, { experimental_context: context }) => {
      const userId = (context as ToolExecutionContext)?.userId;
      if (!userId) {
        throw new Error('User authentication required');
      }

      if (await driveDeniedByAppToken(context as ToolExecutionContext, driveId, 'manage')) {
        throw new Error('This token does not have access to this drive');
      }

      try {
        // Validate name
        if (!name || name.trim().length === 0) {
          throw new Error('Drive name is required');
        }
        
        if (isReservedDriveName(name)) {
          throw new Error(`Cannot rename a drive to "${name.trim()}"`);
        }

        // Renaming takes lead authority: the lead, or on an org drive an org Owner/Admin (audited)
        const found = await db.query.drives.findFirst({
          where: eq(drives.id, driveId),
        });
        const drive = found && (await loadDriveLeadAuthority(toolActor(context as ToolExecutionContext), found, 'rename')).allowed ? found : undefined;

        if (!drive) {
          throw new Error('Drive not found or you do not have permission to rename it');
        }

        if (isHomeDrive(drive)) {
          throw new Error(homeDriveActionError(drive, 'rename')!);
        }

        // Update the drive name and regenerate slug
        const [updatedDrive] = await db
          .update(drives)
          .set({
            name: name.trim(),
            slug: slugify(name.trim()),
            updatedAt: new Date(),
          })
          .where(eq(drives.id, drive.id))
          .returning({
            id: drives.id,
            name: drives.name,
            slug: drives.slug,
          });

        // Broadcast drive update event
        const renameRecipientUserIds = await getDriveRecipientUserIds(updatedDrive.id);
        await broadcastDriveEvent(
          createDriveEventPayload(updatedDrive.id, 'updated', {
            name: updatedDrive.name,
            slug: updatedDrive.slug,
          }),
          renameRecipientUserIds
        );

        // Log activity for AI-generated drive rename
        const aiContext = await getAiContextWithActor(context as ToolExecutionContext);
        logDriveActivity(userId, 'update', {
          id: updatedDrive.id,
          name: updatedDrive.name,
        }, {
          ...aiContext,
          previousValues: { name: drive.name },
          newValues: { name: updatedDrive.name },
          metadata: {
            ...aiContext.metadata,
            oldName: drive.name,
            newName: updatedDrive.name,
          },
        });

        return {
          success: true,
          drive: {
            id: updatedDrive.id,
            name: updatedDrive.name,
            slug: updatedDrive.slug,
            oldName: drive.name,
          },
          message: `Successfully renamed workspace from "${drive.name}" to "${updatedDrive.name}"`,
          summary: `Renamed workspace to "${updatedDrive.name}"`,
          stats: {
            oldName: drive.name,
            newName: updatedDrive.name,
            driveSlug: updatedDrive.slug,
          },
          nextSteps: [
            `Workspace slug updated to "${updatedDrive.slug}"`,
            'All pages and content remain unchanged',
          ]
        };
      } catch (error) {
        console.error('Error renaming drive:', error);
        throw new Error(`Failed to rename drive "${currentName}": ${error instanceof Error ? error.message : String(error)}`);
      }
    },
  }),

  /**
   * Update drive context - AI-managed workspace memory
   * Similar to CLAUDE.md, allows AI to store relevant information about the drive
   */
  update_drive_context: tool({
    description: `Update the drive context (workspace memory) with relevant information you've learned about this workspace. Use this to remember:
- Project structure and conventions discovered during exploration
- User preferences and working patterns observed
- Important file locations and their purposes
- Technical stack details and configurations
- Workflow notes and best practices for this workspace

This context persists across conversations and helps provide better assistance. Only owners and admins can modify drive context.`,
    inputSchema: z.object({
      driveId: z.string().describe('The unique ID of the drive to update'),
      driveName: z.string().describe('Current name of the drive for display context'),
      context: z.string().max(10000).describe('The new context content to save. This replaces the existing context, so include all relevant information.'),
    }),
    execute: async ({ driveId, driveName, context }, { experimental_context: execContext }) => {
      const userId = (execContext as ToolExecutionContext)?.userId;
      if (!userId) {
        throw new Error('User authentication required');
      }

      if (await driveDeniedByAppToken(execContext as ToolExecutionContext, driveId, 'manage')) {
        throw new Error('This token does not have access to this drive');
      }

      try {
        // Get drive and access info in a single operation (eliminates duplicate query)
        const result = await getDriveAccessWithDrive(driveId, toolActor(execContext as ToolExecutionContext));

        if (!result) {
          throw new Error('Drive not found');
        }

        const { drive, access } = result;

        // Check authorization - only owners and admins can update drive context
        if (!access.isOwner && !access.isAdmin) {
          throw new Error('Only drive owners and admins can update drive context');
        }

        const previousContext = drive.drivePrompt || '';

        // Update the drive context
        const [updatedDrive] = await db
          .update(drives)
          .set({
            drivePrompt: context,
            updatedAt: new Date(),
          })
          .where(eq(drives.id, drive.id))
          .returning({
            id: drives.id,
            name: drives.name,
            drivePrompt: drives.drivePrompt,
          });

        // Broadcast drive update event for real-time sync
        const contextRecipientUserIds = await getDriveRecipientUserIds(updatedDrive.id);
        await broadcastDriveEvent(
          createDriveEventPayload(updatedDrive.id, 'updated', {
            name: updatedDrive.name,
          }),
          contextRecipientUserIds
        );

        // Log activity for AI-generated context update
        const aiContext = await getAiContextWithActor(execContext as ToolExecutionContext);
        logDriveActivity(userId, 'update', {
          id: updatedDrive.id,
          name: updatedDrive.name,
        }, {
          ...aiContext,
          previousValues: { drivePrompt: previousContext },
          newValues: { drivePrompt: context },
          metadata: {
            ...aiContext.metadata,
            updateType: 'driveContext',
            contextLength: context.length,
          },
        });

        return {
          success: true,
          drive: {
            id: updatedDrive.id,
            name: updatedDrive.name,
          },
          message: `Successfully updated drive context for "${updatedDrive.name}"`,
          summary: `Updated workspace context (${context.length} characters)`,
          stats: {
            driveName: updatedDrive.name,
            previousLength: previousContext.length,
            newLength: context.length,
          },
          nextSteps: [
            'This context will be included in future AI conversations in this workspace',
            'Continue to update the context as you learn more about the workspace',
          ]
        };
      } catch (error) {
        console.error('Error updating drive context:', error);
        throw new Error(`Failed to update drive context for "${driveName}": ${error instanceof Error ? error.message : String(error)}`);
      }
    },
  }),

  /**
   * Set a page as the home/landing page for a drive
   */
  set_home_page: tool({
    description: 'Set a page as the home page of a drive: the front page of its published site, shown at the root address once that page is published. It does not change what people see when they open the drive in PageSpace. Pass null for pageId to clear the home page. Only drive owners and admins can set the home page.',
    inputSchema: z.object({
      driveId: z.string().describe('The unique ID of the drive'),
      pageId: z.string().nullable().describe('The ID of the page to set as the home page, or null to clear it'),
    }),
    execute: async ({ driveId, pageId }, { experimental_context: context }) => {
      const userId = (context as ToolExecutionContext)?.userId;
      if (!userId) {
        throw new Error('User authentication required');
      }

      try {
        const drive = await getDriveById(driveId);
        if (!drive) {
          throw new Error('Drive not found');
        }

        if (!(await canActorManageDrive(context as ToolExecutionContext, driveId))) {
          throw new Error('Only drive owners and admins can set the home page');
        }

        if (typeof pageId === 'string') {
          const valid = await isValidDriveHomePage(driveId, pageId);
          if (!valid) {
            throw new Error('Home page must be a non-trashed page in this drive');
          }
        }

        const previousHomePageId = drive.homePageId;

        const updatedDrive = await updateDrive(driveId, { homePageId: pageId });
        if (!updatedDrive) {
          throw new Error('Drive update failed');
        }

        try {
          const recipientUserIds = await getDriveRecipientUserIds(driveId);
          await broadcastDriveEvent(
            createDriveEventPayload(drive.id, 'updated', {
              name: updatedDrive.name,
              slug: updatedDrive.slug,
            }),
            recipientUserIds
          );
        } catch (sideEffectError) {
          console.error('Home page updated, but drive broadcast failed:', sideEffectError);
        }

        try {
          const aiContext = await getAiContextWithActor(context as ToolExecutionContext);
          logDriveActivity(userId, 'update', {
            id: driveId,
            name: updatedDrive.name,
          }, {
            ...aiContext,
            previousValues: { homePageId: previousHomePageId },
            newValues: { homePageId: pageId },
            metadata: {
              ...aiContext.metadata,
              updateType: 'homePageId',
            },
          });
        } catch (sideEffectError) {
          console.error('Home page updated, but activity logging failed:', sideEffectError);
        }

        // Sync the subdomain root so `/` immediately reflects the new home page
        // without requiring a manual republish. Fire-and-forget: never blocks
        // the tool response. An unpublished page set as home stays private.
        void syncPublishedHomeRoot(driveId);

        const message = pageId
          ? `Successfully set home page for "${drive.name}"`
          : `Successfully cleared home page for "${drive.name}"`;

        return {
          success: true,
          drive: {
            id: driveId,
            name: drive.name,
            homePageId: pageId,
          },
          message,
          summary: message,
          nextSteps: pageId
            ? ['Navigating to this drive will now land on the specified page']
            : ['Drive will now show the default page tree on navigation'],
        };
      } catch (error) {
        console.error('Error setting home page:', error);
        throw new Error(`Failed to set home page: ${error instanceof Error ? error.message : String(error)}`);
      }
    },
  }),
};
