/**
 * Stage B (decide): for every shortlisted skill, the probability that the
 * assistant should follow it on this turn. The decider only SELECTS among skills
 * the agent is already permitted to use; it never grants anything.
 */

export interface DecisionCandidate {
  readonly trigger: string;
  readonly description: string;
  readonly examples: readonly string[];
}

export interface DecisionResult {
  /**
   * `${kind}:${model that answered}`. Calibration is keyed on this, so an alias
   * that moves to a new release finds no thresholds and the router abstains
   * until they are re-fitted.
   */
  readonly modelVersion: string;
  /** trigger → P(yes). Candidates the model gave no usable answer for are absent. */
  readonly probabilities: ReadonlyMap<string, number>;
}

export interface Decider {
  readonly kind: string;
  decide(
    input: { readonly state: string; readonly candidates: readonly DecisionCandidate[] },
    signal?: AbortSignal,
  ): Promise<DecisionResult>;
}
