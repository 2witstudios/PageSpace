/**
 * `decideFeatureFlag` — whether one flag is on for one person. Pure.
 *
 * On-prem first (a flag whose feature reaches an external service is off there,
 * whatever any row says), then the person's own override, then the flag's default,
 * then what the code says for a flag nobody has set (`onWhenUnset`).
 */
import type { DeploymentMode } from '../deployment-mode';
import type { FeatureFlagKey } from './flags';
import { FEATURE_FLAGS } from './flags';

export type FeatureFlagFacts = {
  readonly flag: FeatureFlagKey;
  readonly deploymentMode: DeploymentMode;
  /** The flag's row default; null when no row exists. */
  readonly enabledByDefault: boolean | null;
  /** This person's override; null when none. */
  readonly userOverride: boolean | null;
};

export function decideFeatureFlag({ flag, deploymentMode, enabledByDefault, userOverride }: FeatureFlagFacts): boolean {
  if (deploymentMode === 'onprem' && !FEATURE_FLAGS[flag].availableOnPrem) return false;
  if (userOverride !== null) return userOverride;
  return enabledByDefault ?? FEATURE_FLAGS[flag].onWhenUnset;
}
