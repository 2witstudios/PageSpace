/**
 * The feature flags PageSpace knows. A key not listed here is never read from the
 * database and never offered in Admin: the code decides what a flag can switch.
 */
export const FEATURE_FLAG_KEYS = ['byok_model_key', 'skill_router'] as const;
export type FeatureFlagKey = (typeof FEATURE_FLAG_KEYS)[number];

export type FeatureFlagDefinition = {
  readonly label: string;
  readonly description: string;
  /** false = the flag is off on-prem whatever an admin sets (the feature reaches an external service). */
  readonly availableOnPrem: boolean;
};

export const FEATURE_FLAGS: Readonly<Record<FeatureFlagKey, FeatureFlagDefinition>> = {
  byok_model_key: {
    label: 'Bring your own OpenRouter key',
    description:
      "Lets a person add their own OpenRouter API key in Settings → AI. Their own model calls then run on their key through the credential plane (PageSpace never holds it) and are not charged PageSpace credits. Calls an org pays for always use PageSpace's key.",
    availableOnPrem: false,
  },
  skill_router: {
    label: 'Skill router (live test)',
    description:
      "For the people named here, a decision model (TypeSafe Jev, through OpenRouter with zero data retention) reads each chat message and adds the matching skill playbooks to it. Turning it on for everyone sends everyone's messages to that model.",
    availableOnPrem: false,
  },
};

export function isFeatureFlagKey(value: unknown): value is FeatureFlagKey {
  return typeof value === 'string' && (FEATURE_FLAG_KEYS as readonly string[]).includes(value);
}
