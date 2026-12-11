/**
 * Default AI provider/model, shared across apps so seed data (admin onboarding)
 * and the web model catalog never drift. Every cloud model is OpenRouter-backed;
 * the default is Anthropic's Claude Haiku 5.5 (a member of the free-tier allowlist,
 * cheap, with a 1M context window, vision and tool support).
 */
export const DEFAULT_AI_PROVIDER = 'anthropic';
export const DEFAULT_AI_MODEL = 'anthropic/claude-haiku-5.5';

/**
 * Providers whose usage is logged for observability but never billed against the
 * shared credit pool. The admin-only `glm` provider routes directly to the Z.ai
 * Coder Plan endpoint — a flat-rate external subscription — so its spend must not
 * draw down OpenRouter credits. The credit gate is skipped (no hold placed) and
 * `consumeCredits` is bypassed at settle for these providers.
 *
 * The admin-only `anthropic_direct` provider likewise routes natively to the
 * Anthropic API on the deployment's own Anthropic plan/credits (ANTHROPIC_DEFAULT_API_KEY),
 * paid outside PageSpace's credit pool, so it is exempt for the same reason.
 *
 * Note: this is the *backend* provider id. The public, OpenRouter-backed Z.ai
 * provider (`zai`, model ids `z-ai/*`) and Anthropic provider (`anthropic`, model
 * ids `anthropic/*`) are metered normally and are NOT in this set.
 */
export const METERING_EXEMPT_PROVIDERS = new Set<string>(['glm', 'anthropic_direct']);

/** Whether a provider's usage is exempt from credit billing (see {@link METERING_EXEMPT_PROVIDERS}). */
export function isMeteringExempt(provider: string | null | undefined): boolean {
  return !!provider && METERING_EXEMPT_PROVIDERS.has(provider);
}
