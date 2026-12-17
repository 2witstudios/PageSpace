/**
 * The router only ever SELECTS from the skills this agent may use; it never
 * grants. That set is skill-permissions' `loadPermittedSkills` result
 * (apps/web/src/lib/commands/permitted-skills.ts): a page agent's own
 * settings, FULL_SKILL_ACCESS for the Global Assistant and Imago.
 *
 * Pinned skills are already in the agent's stable prompt, so they are never
 * router candidates. An empty set routes nothing.
 */

import type { PermittedSkill } from '@pagespace/lib/commands/skill-access';
import type { SkillDocument } from './skill-document';

export type PermittedSkillRef = Pick<PermittedSkill, 'name' | 'pinned'>;

export function filterPermittedSkills<T extends SkillDocument>(
  candidates: readonly T[],
  permitted: readonly PermittedSkillRef[],
): T[] {
  const routable = new Set(permitted.filter((s) => !s.pinned).map((s) => s.name));
  return candidates.filter((c) => routable.has(c.trigger));
}
