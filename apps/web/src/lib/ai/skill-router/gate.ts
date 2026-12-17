/**
 * The abstention gate. Most turns (~90% in the audit) need no skill, and vendor
 * confidence is not trustworthy on its own (Jev scored out-of-scope turns at
 * 0.99), so a skill is injected only when BOTH scores clear thresholds fitted on
 * our own labelled turns: the stage-A cosine and the decision model's p.
 *
 * No calibration for the running decider version ⇒ inject nothing. Thresholds
 * are re-fitted whenever the model version changes.
 */

export interface Thresholds {
  readonly minCosine: number;
  readonly tau: number;
}

export interface ScoredCandidate {
  readonly trigger: string;
  readonly cosine: number;
  /** The decision model's probability that this skill applies to the turn. */
  readonly p: number;
}

/** A turn rarely spans more than two playbooks; more bodies is mostly noise and tokens. */
export const MAX_INJECTED_SKILLS = 2;

export function gateDecisions(
  candidates: readonly ScoredCandidate[],
  thresholds: Thresholds | undefined,
  max: number = MAX_INJECTED_SKILLS,
): string[] {
  if (!thresholds) return [];
  return candidates
    .filter((c) => c.cosine >= thresholds.minCosine && c.p >= thresholds.tau)
    .sort((x, y) => y.p - x.p || x.trigger.localeCompare(y.trigger))
    .slice(0, max)
    .map((c) => c.trigger);
}
