/**
 * The feature flags PageSpace knows. A key not listed here is never read from the
 * database and never offered in Admin: the code decides what a flag can switch.
 */
export const FEATURE_FLAG_KEYS = ['assistant_page_chats', 'byok_model_key', 'first_conversation', 'skill_router'] as const;
export type FeatureFlagKey = (typeof FEATURE_FLAG_KEYS)[number];

export type FeatureFlagDefinition = {
  readonly label: string;
  readonly description: string;
  /** false = the flag is off on-prem whatever an admin sets (the feature reaches an external service). */
  readonly availableOnPrem: boolean;
  /** Whether the flag is on for everyone while no admin has set it. An admin's off always wins. */
  readonly onWhenUnset: boolean;
};

export const FEATURE_FLAGS: Readonly<Record<FeatureFlagKey, FeatureFlagDefinition>> = {
  assistant_page_chats: {
    label: 'New Imago chats on the Imago page',
    description:
      "A new chat with Imago is made on the person's own Imago page, wherever they start it: it is paid from their Home and uses their account's model. Chats that already exist stay where they are. Turning it off applies to the next new chat.",
    availableOnPrem: true,
    onWhenUnset: true,
  },
  byok_model_key: {
    label: 'Bring your own OpenRouter key',
    description:
      "Lets a person add their own OpenRouter API key in Settings → AI. Their own model calls then run on their key through the credential plane (PageSpace never holds it) and are not charged PageSpace credits. Calls an org pays for always use PageSpace's key.",
    availableOnPrem: false,
    onWhenUnset: false,
  },
  first_conversation: {
    label: 'First conversation',
    description:
      "New people start by talking to Imago instead of the welcome pop-up, and get a \"How to build here\" page instead of the Getting Started folder. To see it on an account that has already started, turn it on for that person, then use Start again.",
    availableOnPrem: true,
    onWhenUnset: false,
  },
  skill_router: {
    label: 'Skill router (live test)',
    description:
      "For the people named here, a decision model (TypeSafe Jev, through OpenRouter with zero data retention) reads each chat message and adds the matching skill playbooks to it. Turning it on for everyone sends everyone's messages to that model.",
    availableOnPrem: false,
    onWhenUnset: false,
  },
};

export function isFeatureFlagKey(value: unknown): value is FeatureFlagKey {
  return typeof value === 'string' && (FEATURE_FLAG_KEYS as readonly string[]).includes(value);
}
