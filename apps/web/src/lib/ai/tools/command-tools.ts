import { tool } from 'ai';
import { lintSkillDescription } from '@pagespace/lib/commands/skill-description-lint';
import { refreshCommandExamples } from '@/lib/commands/skill-examples';
import { z } from 'zod';
import { db } from '@pagespace/db/db';
import { and, eq, inArray, ne, or } from '@pagespace/db/operators';
import { commands } from '@pagespace/db/schema/commands';
import type { SelectCommand } from '@pagespace/db/schema/commands';
import { pages } from '@pagespace/db/schema/core';
import {
  isReservedTrigger,
  validateCommandDescription,
  validateCommandTrigger,
} from '@pagespace/lib/commands/command-core';
import { canUserViewPage, isDriveOwnerOrAdmin } from '@pagespace/lib/permissions/permissions';
import { getMemberDriveIds } from '@pagespace/lib/permissions/member-drives';
import { loggers } from '@pagespace/lib/logging/logger-config';
import { maskIdentifier } from '@/lib/logging/mask';
import { getDriveRecipientUserIds } from '@pagespace/lib/services/drive-member-service';
import { broadcastDriveEvent, createDriveEventPayload } from '@/lib/websocket/socket-utils';
import type { ToolExecutionContext } from '../core/types';
import { toolActor } from '@/lib/ai/tools/actor-permissions';
import type { AccessActor } from '@pagespace/lib/permissions/access-actor';
import { driveDeniedForActor, filterDriveIdsForActor } from './actor-permissions';

async function broadcastCommandChange(driveId: string): Promise<void> {
  try {
    const recipientUserIds = await getDriveRecipientUserIds(driveId);
    await broadcastDriveEvent(createDriveEventPayload(driveId, 'updated', { resourceType: 'command' }), recipientUserIds);
  } catch {
    // best-effort; never surface broadcast failures to the caller
  }
}

const commandLogger = loggers.ai.child({ module: 'command-tools' });

const IMAGO_EXCLUDED_DRIVE = 'This drive is outside your reach here';

async function loadCommandForManage(
  context: ToolExecutionContext,
  commandId: string,
): Promise<SelectCommand> {
  const actor = toolActor(context);
  const { userId } = actor;
  const command = await db.query.commands.findFirst({
    where: eq(commands.id, commandId),
  });
  if (!command) throw new Error('Command not found');
  // A drive the user keeps their Imago agent out of: its commands do not exist here.
  if (command.driveId && await driveDeniedForActor(context, command.driveId)) throw new Error('Command not found');
  if (command.userId !== null) {
    if (command.userId !== userId) throw new Error('Command not found');
    return command;
  }
  const allowed = await isDriveOwnerOrAdmin(actor, command.driveId as string);
  if (!allowed) throw new Error('Only the drive owner or admins can manage drive commands');
  return command;
}

async function validateEntryPageForTool(
  context: ToolExecutionContext,
  actor: AccessActor,
  entryPageId: string,
  commandDriveId: string | null
): Promise<void> {
  const page = await db.query.pages.findFirst({
    where: eq(pages.id, entryPageId),
    columns: { id: true, driveId: true, isTrashed: true },
  });
  if (!page || await driveDeniedForActor(context, page.driveId)) throw new Error('Entry page not found');
  if (page.isTrashed) throw new Error('Entry page is in the trash');
  const canView = await canUserViewPage(actor, entryPageId);
  if (!canView) throw new Error('You do not have access to the entry page');
  if (commandDriveId !== null && page.driveId !== commandDriveId) {
    throw new Error("A drive command's entry page must be in the same drive");
  }
}

/**
 * Lint warnings on a saved description (errors never get this far: they fail
 * validation). The skill router matches requests against the description, so
 * the agent that wrote it is told how to make it match better.
 */
function descriptionAdvice(description: string): { descriptionWarnings?: string[] } {
  const warnings = lintSkillDescription(description).filter((issue) => issue.severity === 'warning');
  return warnings.length ? { descriptionWarnings: warnings.map((issue) => issue.message) } : {};
}

export const commandTools = {
  create_command: tool({
    description:
      "Register a page as a slash command — this is how you save a reusable skill. After creation, users can type /trigger in any AI chat input to inject the page's content, and agents see it in their commands list and load it with load_skill. Personal commands are visible only to you; drive commands are shared with everyone in the drive. Ask the user before saving one they did not ask for.",
    inputSchema: z.object({
      trigger: z
        .string()
        .describe(
          'Slash command name. Must be 1–64 lowercase letters, numbers, and hyphens — no leading, trailing, or consecutive hyphens. Example: "release-checklist".'
        ),
      description: z
        .string()
        .describe('What this command does and when to use it (1–1024 chars).'),
      entryPageId: z
        .string()
        .describe("ID of the page whose content will be injected when the command is invoked."),
      driveId: z
        .string()
        .optional()
        .describe(
          "Create a drive-scoped command visible to all drive members. Omit to create a personal command. Requires drive owner or admin role."
        ),
      enabled: z
        .boolean()
        .optional()
        .describe('Whether the command is immediately active. Defaults to true.'),
    }),
    execute: async (
      { trigger, description, entryPageId, driveId, enabled },
      { experimental_context: context }
    ) => {
      const userId = (context as ToolExecutionContext)?.userId;
      if (!userId) throw new Error('User authentication required');

      const triggerResult = validateCommandTrigger(trigger);
      if (!triggerResult.valid) throw new Error(triggerResult.error);
      if (isReservedTrigger(trigger)) throw new Error(`'${trigger}' is a reserved built-in trigger`);

      const descResult = validateCommandDescription(description);
      if (!descResult.valid) throw new Error(descResult.error);

      const commandDriveId = driveId ?? null;

      try {
        if (commandDriveId !== null) {
          if (await driveDeniedForActor(context as ToolExecutionContext, commandDriveId)) {
            throw new Error(IMAGO_EXCLUDED_DRIVE);
          }
          const allowed = await isDriveOwnerOrAdmin(toolActor(context as ToolExecutionContext), commandDriveId);
          if (!allowed) throw new Error('Only the drive owner or admins can create drive commands');
        }

        await validateEntryPageForTool(context as ToolExecutionContext, toolActor(context as ToolExecutionContext), entryPageId, commandDriveId);

        const duplicate = await db.query.commands.findFirst({
          where: and(
            commandDriveId !== null
              ? eq(commands.driveId, commandDriveId)
              : eq(commands.userId, userId),
            eq(commands.trigger, trigger)
          ),
          columns: { id: true },
        });
        if (duplicate) {
          throw new Error(`A command with trigger '${trigger}' already exists in this scope`);
        }

        const [created] = await db
          .insert(commands)
          .values({
            userId: commandDriveId !== null ? null : userId,
            driveId: commandDriveId,
            createdById: userId,
            trigger,
            description,
            entryPageId,
            type: 'document',
            enabled: enabled ?? true,
          })
          .returning();

        if (commandDriveId !== null) void broadcastCommandChange(commandDriveId);
        // The skill router indexes examples; generated off the request path.
        void refreshCommandExamples(created.id, userId);

        return {
          success: true,
          ...descriptionAdvice(created.description),
          commandId: created.id,
          trigger: created.trigger,
          description: created.description,
          scope: created.userId !== null ? 'user' : 'drive',
          driveId: created.driveId,
          entryPageId: created.entryPageId,
          enabled: created.enabled,
          message: `Command /${trigger} created successfully`,
        };
      } catch (error) {
        commandLogger.error('Failed to create command', error instanceof Error ? error : undefined, {
          userId: maskIdentifier(userId),
          trigger,
        });
        throw new Error(
          `Failed to create command: ${error instanceof Error ? error.message : String(error)}`
        );
      }
    },
  }),

  update_command: tool({
    description:
      "Update a slash command's trigger name, description, entry page, or enabled state — e.g. refine a skill's description so it loads for the right tasks, or disable one instead of deleting it. To fix a skill's steps, edit its entry page. Use list_commands to find command IDs.",
    inputSchema: z.object({
      commandId: z.string().describe('ID of the command to update.'),
      trigger: z.string().optional().describe('New trigger name.'),
      description: z.string().optional().describe('New description.'),
      entryPageId: z.string().optional().describe('New entry page ID.'),
      enabled: z.boolean().optional().describe('Enable or disable the command.'),
    }),
    execute: async (
      { commandId, trigger, description, entryPageId, enabled },
      { experimental_context: context }
    ) => {
      const userId = (context as ToolExecutionContext)?.userId;
      if (!userId) throw new Error('User authentication required');

      if (
        trigger === undefined &&
        description === undefined &&
        entryPageId === undefined &&
        enabled === undefined
      ) {
        throw new Error(
          'At least one field (trigger, description, entryPageId, enabled) must be provided'
        );
      }

      if (trigger !== undefined) {
        const triggerResult = validateCommandTrigger(trigger);
        if (!triggerResult.valid) throw new Error(triggerResult.error);
        if (isReservedTrigger(trigger)) throw new Error(`'${trigger}' is a reserved built-in trigger`);
      }
      if (description !== undefined) {
        const descResult = validateCommandDescription(description);
        if (!descResult.valid) throw new Error(descResult.error);
      }

      try {
        const command = await loadCommandForManage(context as ToolExecutionContext, commandId);

        if (typeof trigger === 'string' && trigger !== command.trigger) {
          const duplicate = await db.query.commands.findFirst({
            where: and(
              command.driveId !== null
                ? eq(commands.driveId, command.driveId)
                : eq(commands.userId, command.userId as string),
              eq(commands.trigger, trigger),
              ne(commands.id, command.id)
            ),
            columns: { id: true },
          });
          if (duplicate) {
            throw new Error(`A command with trigger '${trigger}' already exists in this scope`);
          }
        }

        if (typeof entryPageId === 'string') {
          await validateEntryPageForTool(context as ToolExecutionContext, toolActor(context as ToolExecutionContext), entryPageId, command.driveId);
        }

        const updateData: Partial<{
          trigger: string;
          description: string;
          entryPageId: string;
          enabled: boolean;
        }> = {};
        if (typeof trigger === 'string') updateData.trigger = trigger;
        if (typeof description === 'string') updateData.description = description;
        if (typeof entryPageId === 'string') updateData.entryPageId = entryPageId;
        if (typeof enabled === 'boolean') updateData.enabled = enabled;

        const [updated] = await db
          .update(commands)
          .set(updateData)
          .where(eq(commands.id, command.id))
          .returning();

        if (command.driveId !== null) void broadcastCommandChange(command.driveId);
        if (updateData.description !== undefined || updateData.entryPageId !== undefined) {
          void refreshCommandExamples(updated.id, userId);
        }

        return {
          success: true,
          ...(updateData.description !== undefined ? descriptionAdvice(updated.description) : {}),
          commandId: updated.id,
          trigger: updated.trigger,
          description: updated.description,
          scope: updated.userId !== null ? 'user' : 'drive',
          enabled: updated.enabled,
          updatedFields: Object.keys(updateData),
          message: `Command /${updated.trigger} updated`,
        };
      } catch (error) {
        commandLogger.error('Failed to update command', error instanceof Error ? error : undefined, {
          userId: maskIdentifier(userId),
          commandId: maskIdentifier(commandId),
        });
        throw new Error(
          `Failed to update command: ${error instanceof Error ? error.message : String(error)}`
        );
      }
    },
  }),

  delete_command: tool({
    description:
      'Delete a slash command registration. Removes the /trigger shortcut but does not affect the entry page. Use list_commands to find command IDs.',
    inputSchema: z.object({
      commandId: z.string().describe('ID of the command to delete.'),
    }),
    execute: async ({ commandId }, { experimental_context: context }) => {
      const userId = (context as ToolExecutionContext)?.userId;
      if (!userId) throw new Error('User authentication required');

      try {
        const command = await loadCommandForManage(context as ToolExecutionContext, commandId);
        await db.delete(commands).where(eq(commands.id, command.id));
        if (command.driveId !== null) void broadcastCommandChange(command.driveId);

        return {
          success: true,
          trigger: command.trigger,
          message: `Command /${command.trigger} deleted`,
        };
      } catch (error) {
        commandLogger.error('Failed to delete command', error instanceof Error ? error : undefined, {
          userId: maskIdentifier(userId),
          commandId: maskIdentifier(commandId),
        });
        throw new Error(
          `Failed to delete command: ${error instanceof Error ? error.message : String(error)}`
        );
      }
    },
  }),

  list_commands: tool({
    description:
      'List slash commands available to you — your personal commands and drive commands for drives you belong to.',
    inputSchema: z.object({
      driveId: z
        .string()
        .optional()
        .describe(
          "Filter to a specific drive. Returns personal commands plus that drive's commands."
        ),
    }),
    execute: async ({ driveId }, { experimental_context: context }) => {
      const userId = (context as ToolExecutionContext)?.userId;
      if (!userId) throw new Error('User authentication required');

      try {
        const allMemberDriveIds = await filterDriveIdsForActor(
          context as ToolExecutionContext,
          await getMemberDriveIds(toolActor(context as ToolExecutionContext), { includeTrashed: false }),
        );

        if (driveId && !allMemberDriveIds.includes(driveId)) {
          throw new Error('Drive not found or you are not a member of that drive');
        }

        const memberDriveIds = driveId ? [driveId] : allMemberDriveIds;

        // eslint-disable-next-line no-restricted-syntax -- pre-existing unbounded findMany, not fixed by Phase 8 (PageSpace epic j44e35jwzlhr54fbmruk3k4i follow-up)
        const visible = await db.query.commands.findMany({
          where: memberDriveIds.length
            ? or(eq(commands.userId, userId), inArray(commands.driveId, memberDriveIds))
            : eq(commands.userId, userId),
        });

        const sorted = [...visible].sort((a, b) => a.trigger.localeCompare(b.trigger));

        return {
          commands: sorted.map((c) => ({
            id: c.id,
            trigger: c.trigger,
            description: c.description,
            scope: c.userId !== null ? 'user' : 'drive',
            driveId: c.driveId,
            enabled: c.enabled,
            entryPageId: c.entryPageId,
          })),
          total: sorted.length,
        };
      } catch (error) {
        commandLogger.error('Failed to list commands', error instanceof Error ? error : undefined, {
          userId: maskIdentifier(userId),
        });
        throw new Error(
          `Failed to list commands: ${error instanceof Error ? error.message : String(error)}`
        );
      }
    },
  }),
};
