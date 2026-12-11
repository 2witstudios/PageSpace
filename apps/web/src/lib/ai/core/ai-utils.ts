/**
 * AI provider credential resolution. Reads deployment env vars only —
 * per-user keys are no longer stored.
 *
 * Every cloud vendor is served through OpenRouter, so all cloud providers resolve
 * to the single `OPENROUTER_DEFAULT_API_KEY`. Local providers (Ollama, LM Studio,
 * Azure OpenAI) resolve to their own deployment-level config for on-prem.
 */

import { getBackendProvider } from './ai-providers-config';

export interface ManagedProviderKey {
  apiKey?: string;
  baseUrl?: string;
}

/**
 * Resolves an AI provider's managed credentials from deployment env vars.
 * Returns null when the deployment hasn't configured this provider.
 */
export function getManagedProviderKey(provider: string): ManagedProviderKey | null {
  // Cloud vendors (and the literal `openrouter` backend) all route through OpenRouter.
  if (getBackendProvider(provider) === 'openrouter') {
    const apiKey = process.env.OPENROUTER_DEFAULT_API_KEY;
    return apiKey ? { apiKey } : null;
  }

  switch (provider) {
    // Voice (STT/TTS) calls api.openai.com directly — not via OpenRouter — so it
    // needs the real OpenAI key. Kept distinct from the OpenRouter-backed `openai`
    // chat provider above.
    case 'openai_voice': {
      const apiKey = process.env.OPENAI_DEFAULT_API_KEY;
      return apiKey ? { apiKey } : null;
    }
    case 'ollama': {
      const baseUrl = process.env.OLLAMA_BASE_URL;
      return baseUrl ? { baseUrl } : null;
    }
    case 'lmstudio': {
      const baseUrl = process.env.LMSTUDIO_BASE_URL;
      return baseUrl ? { baseUrl } : null;
    }
    case 'azure_openai': {
      const apiKey = process.env.AZURE_OPENAI_API_KEY;
      const baseUrl = process.env.AZURE_OPENAI_ENDPOINT;
      return apiKey && baseUrl ? { apiKey, baseUrl } : null;
    }
    case 'glm': {
      const apiKey = process.env.GLM_CODER_DEFAULT_API_KEY;
      return apiKey ? { apiKey } : null;
    }
    // Admin-only native Anthropic API (the deployment's own Anthropic credits).
    // ANTHROPIC_BASE_URL optionally redirects it (proxy / gateway / test stub).
    case 'anthropic_direct': {
      const apiKey = process.env.ANTHROPIC_DEFAULT_API_KEY;
      if (!apiKey) return null;
      const baseUrl = process.env.ANTHROPIC_BASE_URL;
      return baseUrl ? { apiKey, baseUrl } : { apiKey };
    }
    default:
      return null;
  }
}

/**
 * Resolves whether the deployment can route AI calls through the given provider.
 * Combines env-var presence (via `getManagedProviderKey`) with the on-prem
 * allowlist so the chat picker, settings page, and PATCH guard stay in lockstep.
 */
export function isProviderAvailable(
  provider: string,
  options: { isOnPrem: boolean; onPremAllowed: ReadonlySet<string> }
): boolean {
  if (options.isOnPrem && !options.onPremAllowed.has(provider)) {
    return false;
  }
  return getManagedProviderKey(provider) !== null;
}
