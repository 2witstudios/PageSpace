/**
 * loadPermittedSkills — "the skills this agent may use", with the I/O.
 *
 * The rule itself is the pure listPermittedSkills (packages/lib
 * commands/skill-access); this loads its inputs: the actor's precedence-
 * resolved commands (personal-command owner gate, entry-page access) scoped to
 * a drive only after membership is re-verified (the requested drive id is the
 * caller's knowledge, not a trusted fact).
 *
 * Consumers: the capability catalogs, tool_search, load_skill, slash-command
 * chips, pinned skills, and the skill router's candidate filter. A failure
 * degrades to the built-in skills alone (no I/O needed for those): skill
 * discovery must never fail a turn, and failing closed on user/drive commands
 * never grants anything.
 */

import { isUserDriveMember } from '@pagespace/lib/permissions/permissions';
import { loggers } from '@pagespace/lib/logging/logger-config';
import {
  BUILTIN_SKILL_SUMMARIES,
  listPermittedSkills,
  type AgentSkillSettings,
  type PermittedSkill,
} from '@pagespace/lib/commands/skill-access';
import type { AccessActor } from '@pagespace/lib/permissions/access-actor';
import { loadAvailableCommands } from './available-commands';

export interface LoadPermittedSkillsInput {
  /** Who is asking: their personal commands and drive memberships count. */
  readonly actor: AccessActor;
  /** The drive in context; unverified (membership is checked here). null = none. */
  readonly driveId: string | null;
  /** The agent's tools this turn; undefined = no tool filter. */
  readonly availableTools?: readonly string[];
  /** The agent's skill settings; FULL_SKILL_ACCESS for the Global Assistant and Imago. */
  readonly settings: AgentSkillSettings;
}

export async function loadPermittedSkills({
  actor,
  driveId: requestedDriveId,
  availableTools,
  settings,
}: LoadPermittedSkillsInput): Promise<PermittedSkill[]> {
  try {
    const driveId =
      requestedDriveId && (await isUserDriveMember(actor, requestedDriveId))
        ? requestedDriveId
        : null;
    const { winners } = await loadAvailableCommands(actor, driveId);
    return listPermittedSkills({ commands: winners, availableTools, settings });
  } catch (error) {
    loggers.ai.error('Permitted skills failed to load; built-in skills only', error as Error);
    return listPermittedSkills({ commands: BUILTIN_SKILL_SUMMARIES, availableTools, settings });
  }
}
