/**
 * The standing self-extension section of the system prompt: when a capability
 * is missing, build it from what you hold and save it; after hard work, offer
 * to save it as a skill; when a skill is wrong, fix it.
 *
 * The audit of 556 PageSpace conversations found agents saying "I can't" about
 * things they could do or could have built, and one writing "NO bash sandbox"
 * into memory over a temporary limit. Hermes Agent and OpenClaw put a line like
 * this in every system prompt; this is the PageSpace version, naming only the
 * routes this agent actually holds so it never points at a tool it lacks.
 *
 * Stable per tool set, so it lives in the system prompt (prefix-cache safe).
 * The full procedures are the code-your-own-tools and skill-authoring skills.
 */

import {
  BUILTIN_SKILL_SUMMARIES,
  FULL_SKILL_ACCESS,
  listPermittedSkills,
  type AgentSkillSettings,
} from '@pagespace/lib/commands/skill-access';

function holder(availableTools: readonly string[] | undefined) {
  return (...names: string[]) =>
    availableTools === undefined || names.some((name) => availableTools.includes(name));
}

export function buildSelfExtensionPrompt(
  availableTools?: readonly string[],
  skills: AgentSkillSettings = FULL_SKILL_ACCESS
): string {
  const has = holder(availableTools);
  // Point only at a skill this agent may use (skill-access).
  const permitted = new Set(
    listPermittedSkills({ commands: BUILTIN_SKILL_SUMMARIES, availableTools, settings: skills }).map((skill) => skill.name)
  );
  const routes = [
    has('bash') || (has('spawn_shell') && has('send_shell'))
      ? `a script (sandbox${has('list_environments') ? " or the user's computer" : ''}${has('create_tool') ? '; create_tool makes it a callable tool' : ''})`
      : null,
    has('http_request') ? 'http_request via an account' : null,
    has('create_workflow') ? 'create_workflow' : null,
    has('spawn_session') ? 'spawn_session' : null,
    has('create_command') ? 'a skill (create_command)' : null,
  ].filter((route): route is string => route !== null);
  if (routes.length === 0 && !has('create_page')) return '';

  const load = (skill: string) =>
    has('load_skill') && permitted.has(skill) ? ` load_skill("${skill}").` : '';
  const lines = [
    'BUILD WHAT YOU LACK:',
    `• Before "I can't", check your tools and skills, then build the missing piece${routes.length ? ` (${routes.join(', ')})` : ''}, test it and save it for reuse.${load('code-your-own-tools')}`,
    has('create_command')
      ? `• Offer to save hard, repeatable work as a skill; fix a skill that misled you. Never note "I can't" in memory.${load('skill-authoring')}`
      : `• Never note "I can't" in memory: limits and outages pass.`,
  ];
  return lines.filter((line): line is string => line !== null).join('\n');
}
