/**
 * Per-request loader for the user/drive command catalog (volatile prompt
 * section + tool_search corpus entries). Both come from loadPermittedSkills,
 * so the catalog only ever lists what this agent may use: drive membership
 * re-verified, entry-page access, and the agent owner's skill selection.
 * Any failure degrades to built-in skills only: capability discovery must
 * never fail a chat request.
 */

import {
  FULL_SKILL_ACCESS,
  type AgentSkillSettings,
  type PermittedSkill,
} from '@pagespace/lib/commands/skill-access';
import type { CommandSummary } from '@pagespace/lib/commands/command-core';
import type { AccessActor } from '@pagespace/lib/permissions/access-actor';
import { loadPermittedSkills } from './permitted-skills';
import {
  buildUserCommandCatalog,
  commandsToSearchEntries,
  type SkillSearchEntry,
} from '@/lib/ai/core/skill-catalog';

export interface UserCommandCatalog {
  /** Volatile AVAILABLE COMMANDS section ('' when the agent may use none). */
  catalogPrompt: string;
  /** The same commands as tool_search corpus entries. */
  searchEntries: SkillSearchEntry[];
  /** Every skill this agent may use this turn (built-ins included). */
  permittedSkills: PermittedSkill[];
}

export const EMPTY_USER_COMMAND_CATALOG: UserCommandCatalog = {
  catalogPrompt: '',
  searchEntries: [],
  permittedSkills: [],
};

/** A permitted user/drive skill in the summary shape the catalog renderers take. */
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
  settings: AgentSkillSettings = FULL_SKILL_ACCESS
): Promise<UserCommandCatalog> {
  const permittedSkills = await loadPermittedSkills({
    actor,
    driveId: requestedDriveId,
    availableTools,
    settings,
  });
  const commands = permittedSkills.filter((skill) => skill.scope !== 'builtin').map(toSummary);
  return {
    catalogPrompt: buildUserCommandCatalog(commands, undefined, availableTools),
    searchEntries: commandsToSearchEntries(commands),
    permittedSkills,
  };
}
