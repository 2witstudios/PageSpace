/**
 * Skill discovery entries (pure, no I/O).
 *
 * There is no skill catalog in any prompt. The skill router
 * (lib/ai/skill-router) injects the body of a skill that fits the user's
 * message; everything else is found through tool_search, whose corpus holds
 * these entries, and loaded with load_skill. The system prompt carries one
 * line saying so (`buildSkillsPointer`).
 */

import {
  clipDescription,
  type CommandSummary,
} from '@pagespace/lib/commands/command-core';
import {
  BUILTIN_SKILL_SUMMARIES,
  FULL_SKILL_ACCESS,
  listPermittedSkills,
  type AgentSkillSettings,
} from '@pagespace/lib/commands/skill-access';

/** One searchable/listable capability of kind 'skill' (see tool-search-tool). */
export interface SkillSearchEntry {
  name: string;
  description: string;
}

/**
 * The built-in skills this agent should see: the ones it may use
 * (listPermittedSkills: requiredTools hasAny + the owner's selection), and
 * only when it actually has load_skill (a catalog whose load instruction
 * isn't actionable is noise). `undefined` tools = no filtering context =
 * everything (same sentinel as inline-instructions). The Global Assistant and
 * Imago pass no settings: full access.
 */
export function listEligibleSkills(
  availableTools?: readonly string[],
  settings: AgentSkillSettings = FULL_SKILL_ACCESS
): SkillSearchEntry[] {
  if (availableTools !== undefined && !availableTools.includes('load_skill')) return [];
  return listPermittedSkills({ commands: BUILTIN_SKILL_SUMMARIES, availableTools, settings }).map(
    (skill) => ({ name: skill.name, description: skill.description })
  );
}

/** User-authored descriptions are clipped (and flattened) before they enter the search corpus. */
const SEARCH_DESCRIPTION_CLIP = 200;

/**
 * Map user/drive command winners to search entries for tool_search's corpus
 * (descriptions pass the same sanitizer as every prompt surface — they are
 * user-authored data).
 */
export function commandsToSearchEntries(commands: readonly CommandSummary[]): SkillSearchEntry[] {
  return commands
    .filter((command) => command.scope !== 'builtin')
    .map((command) => ({
      name: command.trigger,
      description: clipDescription(command.description, SEARCH_DESCRIPTION_CLIP),
    }));
}

/**
 * The one line the system prompt keeps about skills: how they arrive and how
 * to find another. '' for an agent without load_skill, which can't use one.
 * `canSearch` = tool_search is registered (something is deferred behind it);
 * the line never names a tool the agent doesn't have.
 */
export function buildSkillsPointer(
  availableTools: readonly string[],
  { canSearch = true }: { canSearch?: boolean } = {},
): string {
  if (!availableTools.includes('load_skill')) return '';
  const findAnother = canSearch
    ? 'To find another, tool_search a topic and load the match with load_skill.'
    : 'Load another by name with load_skill when the user or a playbook names one.';
  return `\n\nSKILLS: Playbooks that fit the user's message are added to it automatically. ${findAnother}`;
}
