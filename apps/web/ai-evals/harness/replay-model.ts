/**
 * The replay harness's model: the same backend the product picks for a
 * resolved (provider, model) pair (`createAIProvider`'s branches), built from
 * deployment keys alone, with no user, wallet or database.
 *
 * One deliberate difference: OpenRouter's response cache is OFF. The product
 * turns it on so a regenerate can hit; an eval that repeats a run must get a
 * fresh sample every time, or N runs measure one.
 */

import type { LanguageModel } from 'ai';
import { createOpenAICompatible } from '@ai-sdk/openai-compatible';
import { createAnthropic } from '@ai-sdk/anthropic';
import { createOpenRouter } from '@openrouter/ai-sdk-provider';

/**
 * The keys read: OPENROUTER_DEFAULT_API_KEY, OPENROUTER_BASE_URL,
 * GLM_CODER_DEFAULT_API_KEY, ANTHROPIC_DEFAULT_API_KEY. A plain string map so
 * `process.env` is assignable (an all-optional interface is a weak type).
 */
export type ReplayModelEnv = Readonly<Record<string, string | undefined>>;

export class ReplayModelUnavailableError extends Error {
  constructor(provider: string, key: string) {
    super(`No ${key} in the environment, so ${provider} models cannot be replayed.`);
    this.name = 'ReplayModelUnavailableError';
  }
}

export function createReplayModel(provider: string, model: string, env: ReplayModelEnv = process.env): LanguageModel {
  if (provider === 'glm') {
    if (!env.GLM_CODER_DEFAULT_API_KEY) throw new ReplayModelUnavailableError(provider, 'GLM_CODER_DEFAULT_API_KEY');
    return createOpenAICompatible({
      name: 'glm',
      apiKey: env.GLM_CODER_DEFAULT_API_KEY,
      baseURL: 'https://api.z.ai/api/coding/paas/v4',
    })(model);
  }
  if (provider === 'anthropic_direct') {
    if (!env.ANTHROPIC_DEFAULT_API_KEY) throw new ReplayModelUnavailableError(provider, 'ANTHROPIC_DEFAULT_API_KEY');
    return createAnthropic({ apiKey: env.ANTHROPIC_DEFAULT_API_KEY })(model);
  }
  if (!env.OPENROUTER_DEFAULT_API_KEY) throw new ReplayModelUnavailableError(provider, 'OPENROUTER_DEFAULT_API_KEY');
  const openrouter = createOpenRouter({
    apiKey: env.OPENROUTER_DEFAULT_API_KEY,
    ...(env.OPENROUTER_BASE_URL ? { baseURL: env.OPENROUTER_BASE_URL } : {}),
  });
  return openrouter.chat(model, {
    usage: { include: true },
    extraBody: { provider: { require_parameters: true, allow_fallbacks: true } },
  });
}
