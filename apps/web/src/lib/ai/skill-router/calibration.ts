/**
 * Fitted thresholds, keyed by `${embedding model}|${decider kind}:${answering model}`.
 * Each entry comes from `scripts/skill-router-eval.ts --fit` on the DEV split of
 * the router eval set (target ≥90% precision on injected skills); the PR that
 * adds or changes an entry carries the held-out numbers.
 *
 * A combination missing here abstains on every turn. That is deliberate: raw
 * vendor confidence is never trusted, and a model release that moves an alias
 * must be re-fitted before it can inject anything.
 */

import type { Thresholds } from './gate';

export interface Calibration extends Thresholds {
  /** Where the fit came from, for the reader of this file. */
  readonly fittedOn?: string;
}

export const ROUTER_CALIBRATIONS: Readonly<Record<string, Calibration>> = {};

export function calibrationKey(embeddingModel: string, modelVersion: string): string {
  return `${embeddingModel}|${modelVersion}`;
}
