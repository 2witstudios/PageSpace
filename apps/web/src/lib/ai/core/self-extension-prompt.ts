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
 * The full procedures are the build-what-you-lack and skill-authoring skills.
 */

function holder(availableTools: readonly string[] | undefined) {
  return (...names: string[]) =>
    availableTools === undefined || names.some((name) => availableTools.includes(name));
}

export function buildSelfExtensionPrompt(availableTools?: readonly string[]): string {
  const has = holder(availableTools);
  const canRun = has('bash') || (has('spawn_shell') && has('send_shell'));
  const canAuthorSkills = has('create_command');
  const canSave = has('create_page') || canAuthorSkills || has('create_workflow');

  const routes = [
    canRun
      ? `a script in your cloud sandbox${has('list_environments') ? " or on the user's own computer if they connected one (list_environments)" : ''}`
      : null,
    has('http_request') ? 'an API call with http_request through an account the user added (list_accounts)' : null,
    has('create_workflow') ? 'a scheduled job with create_workflow for anything recurring' : null,
    canAuthorSkills ? 'a skill (a page of steps registered with create_command) for a procedure' : null,
    has('spawn_session') ? 'another agent that holds the tools you lack (spawn_session)' : null,
  ].filter((route): route is string => route !== null);

  if (routes.length === 0 && !canSave) return '';

  const loadHint = (skill: string) => (has('load_skill') ? ` load_skill("${skill}") for the procedure.` : '');

  const lines = [
    'BUILD WHAT YOU LACK:',
    `• "I can't" is the last answer, not the first. When a request needs something you have no tool for, check what you hold first (your tools and the SKILLS list), then build the missing piece from what you hold${routes.length ? `: ${routes.join('; ')}` : ''}.${loadHint('build-what-you-lack')}`,
    '• Build the smallest thing that works, test it on real input, and save it so next time is one step. Tell the user what you built and where it lives.',
    "• Never write \"I can't do X\" into memory. A limit, an outage or a missing approval is temporary: record how you got X done instead.",
  ];

  if (canAuthorSkills) {
    lines.push(
      '',
      'LEARN FROM EXPERIENCE:',
      '• After hard, multi-step work the user will want again, offer to save it as a skill. Save after they agree (or when they asked for it): personal by default, drive-wide only when they ask and they are a drive owner or admin.',
      `• When a skill you are following turns out wrong or out of date, fix its page in place: correct the steps that misled you rather than appending notes, then tell the user what changed.${loadHint('skill-authoring')}`,
    );
  }

  return lines.join('\n');
}
