/**
 * SEAM: "the skills this agent may use". skill-permissions owns the real
 * function (PR #3143): `loadPermittedSkills({ actor, driveId, availableTools,
 * settings })` in apps/web/src/lib/commands/permitted-skills.ts, returning
 * `PermittedSkill[]`. Global Assistant and Imago pass FULL_SKILL_ACCESS; a page
 * agent passes its own settings. This takes that result as-is.
 *
 * Pinned skills are already in the agent's stable prompt, so they are never
 * router candidates. The router only ever SELECTS from what this returns; it
 * never grants.
 *
 * Until #3143 lands the turns pass `undefined`, which keeps today's discovery
 * rule: every skill the agent could already see and load by name.
 */

import type { SkillDocument } from './skill-document';

/** The fields of skill-permissions' `PermittedSkill` the router reads. */
export interface PermittedSkillRef {
  /** The trigger. */
  readonly name: string;
  readonly pinned: boolean;
}

export function filterPermittedSkills<T extends SkillDocument>(
  candidates: readonly T[],
  permitted: readonly PermittedSkillRef[] | undefined,
): T[] {
  if (!permitted) return [...candidates];
  const routable = new Set(permitted.filter((s) => !s.pinned).map((s) => s.name));
  return candidates.filter((c) => routable.has(c.trigger));
}
