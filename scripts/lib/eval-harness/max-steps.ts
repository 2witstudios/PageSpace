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
