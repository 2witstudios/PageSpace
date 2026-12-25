/**
 * Agent Awareness Module
 *
 * Builds a system prompt section that lists available AI agents
 * for the global assistant to be aware of and consult via ask_agent.
 */

import { db } from '@pagespace/db/db'
import { eq, and } from '@pagespace/db/operators'
import { pages, drives } from '@pagespace/db/schema/core';
import { getUserDriveAccess, canUserViewPage } from '@pagespace/lib/permissions/permissions';
import { loggers } from '@pagespace/lib/logging/logger-config';
import type { AccessActor } from '@pagespace/lib/permissions/access-actor';
import type { ModelRunFields } from '@/lib/ai/tools/actor-permissions';
import { drivesForModel } from './drive-model-reach';

interface DriveAgent {
  id: string;
  title: string;
  definition: string | null;
}

interface VisibleAgent {
  id: string;
  title: string;
  definition: string | null;
  driveName: string;
}

async function queryDriveAgents(driveId: string): Promise<DriveAgent[]> {
  const agents = await db
    .select({
      id: pages.id,
      title: pages.title,
      agentDefinition: pages.agentDefinition,
      visibleToGlobalAssistant: pages.visibleToGlobalAssistant,
    })
    .from(pages)
    .where(and(
      eq(pages.driveId, driveId),
      eq(pages.type, 'AI_CHAT'),
      eq(pages.isTrashed, false)
    ))
    .orderBy(pages.title);

  return agents
    .filter(agent => agent.visibleToGlobalAssistant !== false)
    .map(agent => ({
      id: agent.id,
      title: agent.title,
      definition: agent.agentDefinition,
    }));
}

/**
 * Builds the agent awareness section for the global assistant's system prompt.
 *
 * Returns a formatted markdown section listing all visible AI agents
 * that the user has access to across all their drives.
 *
 * @param actor - The authenticated caller (their credential decides org access)
 * @param options.canDelegate - Whether `spawn_session` is actually IN the caller's
 *   tool set. The chat-only session family registers regardless of the
 *   CODE_EXECUTION kill-switch, but read-only mode strips `spawn_session` as a
 *   write tool — and an unconditional "delegate with spawn_session" instruction
 *   told the model to call a tool it does not have: it would confidently attempt
 *   delegation and silently fail. Defaults to false: a prompt that never mentions
 *   a tool is always safe, one that mentions a missing tool never is.
 * @returns A formatted string to append to the system prompt, or empty string if no agents
 */
export async function buildAgentAwarenessPrompt(
  actor: AccessActor,
  options: { canDelegate?: boolean; excludedDriveIds?: ReadonlySet<string>; allowedDriveIds?: readonly string[]; /** The run the prompt is for: a drive its model may not be shown is left out. */ run?: ModelRunFields } = {},
): Promise<string> {
  try {
    // Every live drive, minus any the caller's agent is kept out of (Imago).
    const allDrives = (await db
      .select({ id: drives.id, name: drives.name, orgId: drives.orgId })
      .from(drives)
      .where(eq(drives.isTrashed, false)))
      .filter((drive) => !options.excludedDriveIds?.has(drive.id) &&
        (!options.allowedDriveIds?.length || options.allowedDriveIds.includes(drive.id)));

    const openDrives: Array<{ id: string; name: string; orgId: string | null }> = [];
    for (const drive of allDrives) {
      const hasAccess = await getUserDriveAccess(actor, drive.id);
      if (hasAccess) {
        openDrives.push(drive);
      }
    }
    const { drives: accessibleDrives, note } = await drivesForModel(openDrives, options.run);
    // With no agent to list, the line still says why one the user names may be missing.
    const nothingListed = note ? `## Available AI Agents\n\n${note}` : '';

    if (accessibleDrives.length === 0) {
      return nothingListed;
    }

    const visibleAgents: VisibleAgent[] = [];

    for (const drive of accessibleDrives) {
      const driveAgents = await queryDriveAgents(drive.id);

      for (const agent of driveAgents) {
        const canView = await canUserViewPage(actor, agent.id);
        if (canView) {
          visibleAgents.push({
            id: agent.id,
            title: agent.title,
            definition: agent.definition,
            driveName: drive.name,
          });
        }
      }
    }

    if (visibleAgents.length === 0) {
      return nothingListed;
    }

    let prompt = '## Available AI Agents\n\n';
    prompt += options.canDelegate
      ? 'You can delegate to these agents with `spawn_session` (pass their ID as `agent`; `wait: true` for a synchronous answer). If the user references an agent not listed here, use `list_agents` or `multi_drive_list_agents` to find it.\n\n'
      : 'These agents exist in the workspace. If the user references an agent not listed here, use `list_agents` or `multi_drive_list_agents` to find it.\n\n';

    for (const agent of visibleAgents) {
      prompt += `- **${agent.title}** (ID: ${agent.id}) [${agent.driveName}]\n`;
      if (agent.definition) {
        prompt += `  ${agent.definition}\n`;
      }
      prompt += '\n';
    }

    if (note) prompt += note;

    loggers.ai.debug('Built agent awareness prompt', {
      userId: actor.userId,
      agentCount: visibleAgents.length,
      driveCount: accessibleDrives.length,
    });

    return prompt.trim();

  } catch (error) {
    loggers.ai.error('Failed to build agent awareness prompt:', error as Error);
    return '';
  }
}
