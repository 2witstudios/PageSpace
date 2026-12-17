/**
 * Slash-command chips against the agent's skill settings.
 *
 * A chip injects a skill body straight into the turn, so it is one more way a
 * skill reaches an agent and answers to the same rule as every other
 * (listPermittedSkills). The owner's selection decides; a skill's
 * requiredTools do not, because a chip is the person's explicit request
 * rather than the model's discovery. Plain built-ins (/help) are not skills
 * and always pass. A refused chip becomes a visible "Skipped /x" notice.
 */

import { BUILTIN_SKILLS } from '@pagespace/lib/commands/command-core';
import { listPermittedSkills, type AgentSkillSettings } from '@pagespace/lib/commands/skill-access';
import type { CommandExecutionPlan } from './command-processor';

const BUILTIN_SKILL_NAMES = new Set(BUILTIN_SKILLS.map((skill) => skill.trigger));

export function gateCommandPlansForAgent(
  plans: readonly CommandExecutionPlan[],
  settings: AgentSkillSettings
): CommandExecutionPlan[] {
  if (settings.enabledSkills === null) return [...plans];
  return plans.map((plan) => {
    if (plan.kind === 'skip') return plan;
    const { injection } = plan;
    if (injection.scope === 'builtin' && !BUILTIN_SKILL_NAMES.has(injection.trigger)) return plan;
    const permitted = listPermittedSkills({
      commands: [
        {
          id: injection.commandId,
          trigger: injection.trigger,
          description: injection.description,
          scope: injection.scope,
          type: injection.scope === 'builtin' ? 'builtin' : 'document',
        },
      ],
      settings,
    });
    return permitted.length > 0
      ? plan
      : { kind: 'skip', commandId: injection.commandId, label: injection.label, reason: 'not_allowed' };
  });
}
