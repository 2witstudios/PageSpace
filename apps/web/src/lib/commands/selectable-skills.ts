/**
 * The skills an agent's settings can choose between, for the viewer editing
 * them: every built-in skill, the viewer's personal skills and the agent's
 * drive's skills. Selection is by name; what each name grants at run time is
 * still decided per turn by listPermittedSkills for whoever drives the turn.
 */

import { isUserDriveMember } from '@pagespace/lib/permissions/permissions';
import { BUILTIN_SKILLS, type CommandScope } from '@pagespace/lib/commands/command-core';
import { FULL_SKILL_ACCESS, listPermittedSkills } from '@pagespace/lib/commands/skill-access';
import type { AccessActor } from '@pagespace/lib/permissions/access-actor';
import { loggers } from '@pagespace/lib/logging/logger-config';
import { loadAvailableCommands } from './available-commands';

export interface SelectableSkill {
  name: string;
  description: string;
  scope: CommandScope;
  /** Built-ins only: the agent needs at least one of these tools to use it. */
  requiredTools?: string[];
}

const REQUIRED_TOOLS = new Map(
  BUILTIN_SKILLS.map((skill) => [skill.trigger, skill.requiredTools ? [...skill.requiredTools] : undefined])
);

export async function listSelectableSkills(
  actor: AccessActor,
  agentDriveId: string | null
): Promise<SelectableSkill[]> {
  try {
    const driveId =
      agentDriveId && (await isUserDriveMember(actor, agentDriveId)) ? agentDriveId : null;
    const { winners } = await loadAvailableCommands(actor, driveId);
    return listPermittedSkills({ commands: winners, settings: FULL_SKILL_ACCESS }).map((skill) => {
      const requiredTools = skill.scope === 'builtin' ? REQUIRED_TOOLS.get(skill.name) : undefined;
      return {
        name: skill.name,
        description: skill.description,
        scope: skill.scope,
        ...(requiredTools ? { requiredTools } : {}),
      };
    });
  } catch (error) {
    loggers.api.error('Selectable skills failed to load', error as Error);
    return BUILTIN_SKILLS.map((skill) => ({
      name: skill.trigger,
      description: skill.description,
      scope: 'builtin' as const,
      ...(skill.requiredTools ? { requiredTools: [...skill.requiredTools] } : {}),
    }));
  }
}
