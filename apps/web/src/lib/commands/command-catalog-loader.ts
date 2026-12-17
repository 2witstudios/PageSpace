/**
 * Per-request loader for the user's and drive's commands: the skill router's
 * candidates, the tool_search corpus entries and the permitted-skill set. All
 * come from loadPermittedSkills, so they only ever hold what this agent may
 * use: drive membership re-verified, entry-page access, and the agent owner's
 * skill selection. Any failure degrades to built-in skills only: capability
 * discovery must never fail a chat request.
 *
 * Nothing here is rendered into a prompt. The router injects the bodies of the
 * skills it selects; everything else is found with tool_search.
 */

import {
  FULL_SKILL_ACCESS,
  type AgentSkillSettings,
  type PermittedSkill,
} from '@pagespace/lib/commands/skill-access';
import type { CommandSummary } from '@pagespace/lib/commands/command-core';
import type { AccessActor } from '@pagespace/lib/permissions/access-actor';
import { loadPermittedSkills } from './permitted-skills';
import { commandsToSearchEntries, type SkillSearchEntry } from '@/lib/ai/core/skill-catalog';

export interface UserCommandCatalog {
  /** The user's and drive's commands this agent may use (built-ins excluded). */
  commands: CommandSummary[];
  /** Sanitized user/drive entries for the tool_search corpus. */
  searchEntries: SkillSearchEntry[];
  /** Every skill this agent may use (built-ins included): the router's permission set. */
  permittedSkills: PermittedSkill[];
}

export const EMPTY_USER_COMMAND_CATALOG: UserCommandCatalog = { commands: [], searchEntries: [], permittedSkills: [] };

/** A permitted user/drive skill in the summary shape the router and search take. */
function toSummary(skill: PermittedSkill): CommandSummary {
  return {
    id: skill.commandId,
    trigger: skill.name,
    description: skill.description,
    scope: skill.scope,
    type: skill.scope === 'builtin' ? 'builtin' : 'document',
    ...(skill.entryPageId ? { entryPageId: skill.entryPageId } : {}),
  };
}

export async function loadUserCommandCatalog(
  actor: AccessActor,
  requestedDriveId: string | null,
  availableTools?: readonly string[],
  settings: AgentSkillSettings = FULL_SKILL_ACCESS,
): Promise<UserCommandCatalog> {
  const permittedSkills = await loadPermittedSkills({
    actor,
    driveId: requestedDriveId,
    availableTools,
    settings,
  });
  const commands = permittedSkills.filter((skill) => skill.scope !== 'builtin').map(toSummary);
  return { commands, searchEntries: commandsToSearchEntries(commands), permittedSkills };
}
