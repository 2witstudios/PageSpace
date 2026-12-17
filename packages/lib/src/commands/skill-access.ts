/**
 * Skill access — the ONE answer to "which skills may this agent use?".
 *
 * Every surface that can put a skill in front of an agent asks this module:
 * the built-in SKILLS catalog, the volatile AVAILABLE COMMANDS catalog,
 * tool_search's skill entries, load_skill, slash-command chips, pinned skills,
 * and the skill router's candidate filter. Answering it in one place is what
 * makes the agent owner's selection a permission rather than a hint.
 *
 * A skill is permitted when ALL of these hold:
 * 1. It is a skill: a built-in with `kind: 'skill'`, or a user/drive command.
 *    Plain built-ins (/help, /btw) are not skills.
 * 2. It reached the input list at all. The caller passes the precedence-
 *    resolved command winners for the actor, which already applies the
 *    personal-command owner gate, drive membership and entry-page access
 *    (apps/web loadAvailableCommands). This module never widens that list.
 * 3. A built-in's `requiredTools` are met (hasAny) by the agent's tools.
 * 4. The agent's owner selected it, or made no selection.
 *
 * The Global Assistant and Imago pass FULL_SKILL_ACCESS (no selection): they
 * get every skill their tools support. Page agents pass their own settings.
 *
 * Pure (no I/O) and client-safe: the settings UI uses it too.
 */

import {
  BUILTIN_SKILLS,
  COMMAND_TRIGGER_PATTERN,
  builtinCommandId,
  isSkillEligible,
  type CommandScope,
  type CommandSummary,
} from './command-core';

/** An agent's skill settings, as stored on its AI_CHAT page. */
export interface AgentSkillSettings {
  /**
   * null = every skill the agent's tools support (the default for every
   * agent); [] = no skills; otherwise only these skill names (built-in skill
   * names and user/drive command triggers).
   */
  readonly enabledSkills: readonly string[] | null;
  /** Skills whose bodies load into every turn, while they are also permitted. */
  readonly pinnedSkills: readonly string[];
}

/** The Global Assistant's and Imago's settings: every skill their tools support. */
export const FULL_SKILL_ACCESS: AgentSkillSettings = Object.freeze({
  enabledSkills: null,
  pinnedSkills: Object.freeze([]) as readonly string[],
});

/** Most skills a page agent may pin. Each pinned body is paid for on every turn. */
export const MAX_PINNED_SKILLS = 5;

/**
 * Built-in skills that were merged into others, and the skills that replaced
 * them. A selection or pin saved under an old name keeps working: it reads as
 * its replacement, so an agent never silently loses the skill.
 */
export const RETIRED_SKILL_REPLACEMENTS: Readonly<Record<string, readonly string[]>> = Object.freeze({
  'safe-page-editing': ['page-editing'],
  'check-before-refusing': ['tool-calling'],
  'deferred-tool-calling': ['tool-calling'],
  'build-what-you-lack': ['code-your-own-tools'],
  'pagespace-world-model': ['tool-calling', 'code-your-own-tools'],
});

function stringList(value: unknown): string[] | null {
  if (!Array.isArray(value)) return null;
  const names = value
    .filter((item): item is string => typeof item === 'string')
    .flatMap((name) => RETIRED_SKILL_REPLACEMENTS[name] ?? [name]);
  return [...new Set(names)];
}

/**
 * Read an agent page's stored settings. The columns are jsonb, so anything
 * that is not a string list is treated as unset: an unreadable selection
 * falls back to the default (all supported skills), an unreadable pin list to
 * no pins.
 */
export function agentSkillSettings(page: {
  enabledSkills?: unknown;
  pinnedSkills?: unknown;
}): AgentSkillSettings {
  return {
    enabledSkills: stringList(page.enabledSkills),
    pinnedSkills: stringList(page.pinnedSkills) ?? [],
  };
}

/** A skill this agent may use. */
export interface PermittedSkill {
  /** The name the model loads it by (`load_skill(name)`), and the slash trigger. */
  readonly name: string;
  /** Raw description. User/drive descriptions are user data: clip before prompting. */
  readonly description: string;
  readonly scope: CommandScope;
  /** `builtin:{name}` for built-ins, the command row id otherwise. */
  readonly commandId: string;
  /** User/drive commands only: the page holding the body. */
  readonly entryPageId?: string;
  /** Whether the owner pinned it (its body loads into every turn). */
  readonly pinned: boolean;
}

export interface PermittedSkillsInput {
  /**
   * Precedence-resolved command winners for the actor (built-ins + personal +
   * the verified drive's commands). A caller with no I/O (the stable system
   * prompt) passes BUILTIN_SKILL_SUMMARIES.
   */
  readonly commands: readonly CommandSummary[];
  /**
   * The tools the agent can reach this turn. undefined = no filtering
   * context (every built-in's requiredTools count as met).
   */
  readonly availableTools?: readonly string[];
  readonly settings: AgentSkillSettings;
}

const BUILTIN_SKILL_BY_NAME = new Map(BUILTIN_SKILLS.map((skill) => [skill.trigger, skill]));

/** The built-in skills as command summaries, for callers that load no user/drive commands. */
export const BUILTIN_SKILL_SUMMARIES: readonly CommandSummary[] = BUILTIN_SKILLS.map((skill) => ({
  id: builtinCommandId(skill.trigger),
  trigger: skill.trigger,
  description: skill.description,
  scope: 'builtin',
  type: 'builtin',
  kind: 'skill',
}));

/**
 * The skills this agent may use, in input order (built-ins first, then
 * personal, then drive, as precedence resolution orders them).
 */
export function listPermittedSkills({
  commands,
  availableTools,
  settings,
}: PermittedSkillsInput): PermittedSkill[] {
  const selected = settings.enabledSkills === null ? null : new Set(settings.enabledSkills);
  const pinned = new Set(settings.pinnedSkills);

  const permitted: PermittedSkill[] = [];
  for (const command of commands) {
    if (command.scope === 'builtin') {
      const definition = BUILTIN_SKILL_BY_NAME.get(command.trigger);
      if (!definition) continue;
      if (!isSkillEligible(definition, availableTools)) continue;
    }
    if (selected !== null && !selected.has(command.trigger)) continue;
    permitted.push({
      name: command.trigger,
      description: command.description,
      scope: command.scope,
      commandId: command.id,
      ...(command.entryPageId ? { entryPageId: command.entryPageId } : {}),
      pinned: pinned.has(command.trigger),
    });
  }
  return permitted;
}

/** The permitted skill with this name, or undefined. */
export function findPermittedSkill(
  permitted: readonly PermittedSkill[],
  name: string
): PermittedSkill | undefined {
  return permitted.find((skill) => skill.name === name);
}

/**
 * The pinned skills, in the owner's pin order, capped at MAX_PINNED_SKILLS.
 * A pin on a skill that is not permitted (deselected, its tools removed, the
 * viewer lacks access) is ignored.
 */
export function listPinnedSkills(
  permitted: readonly PermittedSkill[],
  settings: AgentSkillSettings
): PermittedSkill[] {
  const byName = new Map(permitted.map((skill) => [skill.name, skill]));
  return settings.pinnedSkills
    .map((name) => byName.get(name))
    .filter((skill): skill is PermittedSkill => skill !== undefined)
    .slice(0, MAX_PINNED_SKILLS);
}

export type SkillSettingsUpdate = {
  /** undefined = keep; null = every supported skill; list = only these. */
  enabledSkills?: string[] | null;
  /** undefined = keep. */
  pinnedSkills?: string[];
};

export type SkillSettingsUpdateResult =
  | { ok: true; value: SkillSettingsUpdate }
  | { ok: false; error: string };

function parseNameList(value: unknown, field: string): { ok: true; names: string[] } | { ok: false; error: string } {
  if (!Array.isArray(value) || value.some((item) => typeof item !== 'string')) {
    return { ok: false, error: `${field} must be an array of skill names` };
  }
  const invalid = (value as string[]).filter((name) => !COMMAND_TRIGGER_PATTERN.test(name));
  if (invalid.length > 0) {
    return { ok: false, error: `${field} has invalid skill names: ${invalid.join(', ')}` };
  }
  return { ok: true, names: [...new Set(value as string[])] };
}

/**
 * Validate a skill-settings write from any surface (settings UI, REST, SDK,
 * CLI, update_agent_config). Names are shape-checked only: a user or drive
 * skill's name means whatever command holds it when the agent runs, and
 * listPermittedSkills ignores a name nothing answers to.
 */
export function parseSkillSettingsUpdate(input: {
  enabledSkills?: unknown;
  pinnedSkills?: unknown;
}): SkillSettingsUpdateResult {
  const value: SkillSettingsUpdate = {};
  if (input.enabledSkills !== undefined) {
    if (input.enabledSkills === null) {
      value.enabledSkills = null;
    } else {
      const parsed = parseNameList(input.enabledSkills, 'enabledSkills');
      if (!parsed.ok) return parsed;
      value.enabledSkills = parsed.names;
    }
  }
  if (input.pinnedSkills !== undefined) {
    const parsed = parseNameList(input.pinnedSkills, 'pinnedSkills');
    if (!parsed.ok) return parsed;
    if (parsed.names.length > MAX_PINNED_SKILLS) {
      return { ok: false, error: `pinnedSkills may hold at most ${MAX_PINNED_SKILLS} skills` };
    }
    value.pinnedSkills = parsed.names;
  }
  return { ok: true, value };
}
