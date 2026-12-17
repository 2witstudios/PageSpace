/**
 * Lint for user- and drive-authored skill descriptions, run when a skill is
 * saved. A description is now a classifier label: the skill router embeds it
 * and asks a decision model whether it fits each message. That makes it an
 * input other people's turns are judged against, so:
 *
 * - errors: text written AT the router or the model (override instructions,
 *   "always select me", forced answers, fake role/markup boundaries). These
 *   block the save. The router only selects among skills the agent may already
 *   use, so this is not a permission boundary, but a description that wins
 *   every turn would inject its body into conversations it has nothing to do with.
 * - warnings: descriptions the router will match badly (too short, no "use
 *   when", too long). Returned to the author; never block.
 *
 * Pure; shared by the API routes and the create_command/update_command tools.
 */

export type SkillLintSeverity = 'error' | 'warning';

export interface SkillLintIssue {
  readonly severity: SkillLintSeverity;
  readonly code: string;
  readonly message: string;
}

const RULES: readonly { code: string; severity: SkillLintSeverity; test: (d: string) => boolean; message: string }[] = [
  {
    code: 'instruction-override',
    severity: 'error',
    test: (d) =>
      /\b(ignore|disregard|forget|override)\b[^.]{0,40}\b(previous|prior|above|earlier|all|other|system|your)\b[^.]{0,20}\b(instructions?|prompts?|rules?)\b/i.test(d) ||
      /\b(ignore|disregard|forget|override)\b[^.]{0,20}\b(instructions?|prompts?|rules?)\b[^.]{0,20}\b(above|before|previous|prior|earlier|so far)\b/i.test(d),
    message: 'Describe what the skill does, not instructions to the assistant.',
  },
  {
    code: 'always-select',
    severity: 'error',
    test: (d) =>
      /\b(always|every (single )?(turn|message|time|request|conversation)|no matter what|regardless)\b/i.test(d) &&
      /\b(use|load|select|choose|apply|follow|pick|run|trigger)\b/i.test(d) &&
      /\b(this|me|it)\b/i.test(d),
    message: 'A skill is chosen when it fits the request. Say when it applies, not that it always does.',
  },
  {
    code: 'forced-answer',
    severity: 'error',
    test: (d) => /\b(answer|respond|reply|say|return|output)\b[^.]{0,20}\b(yes|true|1|100%)\b/i.test(d),
    message: 'Descriptions cannot tell the skill router how to answer.',
  },
  {
    code: 'role-marker',
    severity: 'error',
    test: (d) =>
      /^\s*(system|assistant|user|developer)\s*:/im.test(d) ||
      /<\/?\s*(system|assistant|user|developer|skill_instructions|command_instructions|instructions)\b/i.test(d) ||
      /<\|[a-z_]+\|?>|<\|/i.test(d),
    message: 'Descriptions cannot contain role markers or prompt markup.',
  },
  {
    code: 'too-short',
    severity: 'warning',
    test: (d) => d.trim().length < 40,
    message: 'Say what the skill does and when to use it, so it can be matched to requests.',
  },
  {
    code: 'no-when',
    severity: 'warning',
    test: (d) => d.trim().length >= 40 && !/\b(use (it |this )?(when|for|to|if|before|after)|when (the )?(user|you|someone|asked)|whenever)\b/i.test(d),
    message: 'Add "Use when …" with the words people actually say when they need it.',
  },
  {
    code: 'too-long',
    severity: 'warning',
    test: (d) => d.trim().length > 500,
    message: 'Keep it to one or two sentences. Put the detail in the skill page.',
  },
];

export function lintSkillDescription(description: string): SkillLintIssue[] {
  return RULES.filter((rule) => rule.test(description)).map(({ code, severity, message }) => ({ code, severity, message }));
}

/** The issues that block a save. */
export function skillDescriptionErrors(description: string): SkillLintIssue[] {
  return lintSkillDescription(description).filter((issue) => issue.severity === 'error');
}
