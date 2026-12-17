/**
 * Stage A (recall): rank every skill this agent may use by embedding
 * similarity to the query and keep the top few. It only narrows the field for
 * the decision model; it never decides on its own, though its cosine is one of
 * the two scores the final gate checks.
 */

/** 8-12 per the plan: wide enough for recall, narrow enough that stage B stays fast. */
export const SHORTLIST_SIZE = 10;

export interface IndexedSkill {
  readonly trigger: string;
  readonly vector: readonly number[];
}

export interface ShortlistEntry {
  readonly trigger: string;
  readonly cosine: number;
}

export function cosine(a: readonly number[], b: readonly number[]): number {
  if (a.length !== b.length || a.length === 0) return 0;
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i += 1) {
    dot += a[i] * b[i];
    normA += a[i] * a[i];
    normB += b[i] * b[i];
  }
  if (normA === 0 || normB === 0) return 0;
  return dot / Math.sqrt(normA * normB);
}

export function shortlist(
  query: readonly number[],
  skills: readonly IndexedSkill[],
  { k = SHORTLIST_SIZE, permitted }: { k?: number; permitted?: ReadonlySet<string> } = {},
): ShortlistEntry[] {
  return skills
    .filter((skill) => !permitted || permitted.has(skill.trigger))
    .map((skill) => ({ trigger: skill.trigger, cosine: cosine(query, skill.vector) }))
    .sort((x, y) => y.cosine - x.cosine || x.trigger.localeCompare(y.trigger))
    .slice(0, k);
}
