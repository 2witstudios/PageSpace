/**
 * The eval runners' default step cap: production's AGENT_MAX_STEPS
 * (apps/web/src/lib/ai/core/run-agent-with-retry.ts). A lower cap cuts turns off before
 * their end-of-turn behaviour (the report, the verify-before-done check), which understates
 * absolute pass rates. Copied rather than imported so the scripts don't load the product's
 * agent runtime; eval-max-steps.test.ts fails if the two drift.
 */
export const DEFAULT_EVAL_MAX_STEPS = 100;

/** `--max-steps` value, or the production default when the flag is absent. */
export function resolveMaxSteps(flag: string | undefined): number {
  if (flag === undefined) return DEFAULT_EVAL_MAX_STEPS;
  const n = Number(flag);
  if (!Number.isInteger(n) || n < 1) throw new Error(`--max-steps must be a positive integer, got "${flag}"`);
  return n;
}

/** Per-variant record written before any job runs, so an interrupted run still has it. */
export interface VariantRunMeta {
  maxSteps: number;
}

/**
 * A resumed run appends to the same results file, so its cap must match the one the
 * existing rows were produced with. No record (a directory from before this check)
 * is unknown, not a mismatch.
 */
export function assertSameStepCap(variantDir: string, stored: VariantRunMeta | undefined, requested: number): void {
  if (stored && stored.maxSteps !== requested) {
    throw new Error(
      `${variantDir} was run with --max-steps ${stored.maxSteps}; resuming it with ${requested} would mix step caps in one results file. Pass --max-steps ${stored.maxSteps} or use a new --out.`,
    );
  }
}
