/** What a run refused for its model says (modelEntitlement's reasons). Written by us: safe to show anyone who can see the run. */
export const MODEL_ENTITLEMENT_MESSAGES = {
  provider_admin_only: 'This AI provider is restricted to administrators.',
  subscription_required: 'This model is available on paid plans, and whoever pays for this run is not on one.',
} as const;
