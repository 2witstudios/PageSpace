/**
 * Centralized AI Provider Configuration
 * Single source of truth for all AI models across the application.
 *
 * Architecture: every cloud model is served through OpenRouter. Providers are
 * vendor *groupings* (OpenAI, Anthropic, Google, xAI, …) whose model keys are the
 * full OpenRouter model IDs (`openai/…`, `anthropic/…`, `x-ai/…`). `getBackendProvider`
 * maps all of them to the `openrouter` backend. Local providers (Ollama, LM Studio,
 * Azure OpenAI) keep their own backends for on-prem deployments.
 */

/**
 * OpenRouter response-cache TTL in seconds. Matches OpenRouter's default for the
 * `X-OpenRouter-Cache` header, so we don't need to send an explicit TTL header.
 */
export const OPENROUTER_CACHE_TTL_SECONDS = 300;

/**
 * Granularity (ms) the AI system-prompt timestamp is floored to. Derived from the
 * cache TTL so the two can never drift: a repeat request inside one cache window
 * produces a byte-identical request body, which is what lets the cache HIT.
 */
export const TIMESTAMP_BUCKET_MS = OPENROUTER_CACHE_TTL_SECONDS * 1000;

/**
 * Hosted product default. Anthropic's Claude
 * Haiku 5.5 (via OpenRouter) is the product default and a member of the free allowlist.
 * Sourced from @pagespace/lib so apps (e.g. admin onboarding seed data) that can't
 * import this web module stay in lockstep with the web defaults.
 */
import { isOnPrem } from '@pagespace/lib/deployment-mode';
import { getDeploymentMode } from '@/lib/deployment-mode';
import { getConfiguredAzureDeployment } from './azure-openai-config';
import { DEFAULT_AI_PROVIDER, DEFAULT_AI_MODEL } from '@pagespace/lib/ai/model-defaults';
export const DEFAULT_PROVIDER = DEFAULT_AI_PROVIDER;
export const DEFAULT_MODEL = DEFAULT_AI_MODEL;

/**
 * Server-side (provider, model) defaults for background AI jobs (pulse, memory,
 * onboarding, workflows) that previously used the `standard`/`pro` PageSpace aliases.
 * These are concrete OpenRouter IDs so the jobs no longer depend on the removed alias
 * layer.
 *
 * Provider and model are an ATOMIC PAIR — always change both together, and always pass
 * the paired provider constant at the call site rather than a hardcoded vendor string.
 * `resolveProviderModel` substitutes the user-facing default for any pair that isn't in
 * the catalog, so a mismatched pair doesn't error: the background job silently runs the
 * (more expensive) default model instead. `background pairs are valid catalog entries`
 * in the config test guards this.
 */
export const BACKGROUND_LIGHT_PROVIDER = 'google';
export const BACKGROUND_LIGHT_MODEL = 'google/gemini-3.5-flash-lite';
export const BACKGROUND_HEAVY_PROVIDER = 'zai';
export const BACKGROUND_HEAVY_MODEL = 'z-ai/glm-5.3-flash';

/**
 * Providers restricted to admin users. These require a separate subscription
 * (not on PageSpace's OpenRouter quota) and route directly to the provider's API.
 * Non-admins receive a 403 "provider restricted" response rather than a subscription
 * upgrade prompt.
 */
export const ADMIN_ONLY_PROVIDERS = new Set<string>(['glm', 'anthropic_direct']);

/**
 * Providers that keep their own hosted backend and deployment credential
 * (`GLM_CODER_DEFAULT_API_KEY`, `ANTHROPIC_DEFAULT_API_KEY`) instead of routing
 * through OpenRouter. `canChooseModelProvider` must admit them wherever their
 * key is set — the admin gate above restricts who may choose them, and
 * availability stays key-gated via isProviderAvailable.
 */
export const DIRECT_PLAN_PROVIDERS = new Set<string>(['glm', 'anthropic_direct']);

/**
 * Models available to the FREE subscription tier. Every paid tier
 * (`pro`/`business`) gets the full catalog; free users are limited to
 * this curated set of cheaper models. `DEFAULT_MODEL` must be a member.
 */
export const FREE_TIER_MODELS = new Set<string>([
  'anthropic/claude-haiku-5.5',
  'openai/gpt-6-luna',
  'openai/gpt-5.6-luna',
  'openai/gpt-5.4-nano',
  'openai/gpt-5.4-mini',
  'anthropic/claude-haiku-4.5',
  'google/gemini-3.7-flash',
  'google/gemini-3.5-flash-lite',
  'google/gemini-3.5-flash',
  'google/gemini-3.1-flash-lite',
  'google/gemini-3-flash-preview',
  'google/gemini-2.5-flash',
  'google/gemini-2.5-flash-lite',
  'google/gemma-4-26b-a4b-it:free',
  'google/gemma-4-31b-it:free',
  'meta/muse-ember',
  'tencent/hy4-flash',
  'inclusionai/ling-3.2-flash:free',
  'liquid/lfm-3-1.7b:free',
  'nvidia/nemotron-3.5-super-vl:free',
  'nvidia/nemotron-3.5-lightning:free',
  'nvidia/nemotron-3-ultra-550b-a55b:free',
  'nvidia/nemotron-3-nano-omni-30b-a3b-reasoning:free',
  'z-ai/glm-5.3-flash',
]);

/**
 * Whether a (subscription tier) may select the given model.
 * Any paid tier → full catalog. Free / unknown / unset tier → free allowlist only.
 */
export function isModelAllowedForTier(model: string | undefined, tier: string | undefined): boolean {
  if (tier && tier !== 'free') return true;
  return !!model && FREE_TIER_MODELS.has(model);
}

export const AI_PROVIDERS = {
  openai: {
    name: 'OpenAI',
    models: {
      'openai/gpt-6.2-sol': 'GPT-6.2 Sol',
      'openai/gpt-6.2-sol-pro': 'GPT-6.2 Sol Pro',
      'openai/gpt-6.2-astra': 'GPT-6.2 Astra',
      'openai/gpt-6.2-astra-pro': 'GPT-6.2 Astra Pro',
      'openai/gpt-6.1-terra': 'GPT-6.1 Terra',
      'openai/gpt-6.1-terra-pro': 'GPT-6.1 Terra Pro',
      'openai/gpt-6-luna': 'GPT-6 Luna',
      'openai/gpt-6-luna-pro': 'GPT-6 Luna Pro',
      'openai/gpt-6-sol': 'GPT-6 Sol',
      'openai/gpt-6-sol-pro': 'GPT-6 Sol Pro',
      'openai/gpt-6.1-sol': 'GPT-6.1 Sol',
      'openai/gpt-6.1-sol-pro': 'GPT-6.1 Sol Pro',
      'openai/gpt-6-astra': 'GPT-6 Astra',
      'openai/gpt-6-astra-pro': 'GPT-6 Astra Pro',
      'openai/gpt-5.6-sol-pro': 'GPT-5.6 Sol Pro',
      'openai/gpt-5.6-sol': 'GPT-5.6 Sol',
      'openai/gpt-5.6-terra-pro': 'GPT-5.6 Terra Pro',
      'openai/gpt-5.6-terra': 'GPT-5.6 Terra',
      'openai/gpt-5.6-luna-pro': 'GPT-5.6 Luna Pro',
      'openai/gpt-5.6-luna': 'GPT-5.6 Luna',
      'openai/gpt-5.5-pro': 'GPT-5.5 Pro',
      'openai/gpt-5.5': 'GPT-5.5',
      'openai/gpt-5.4-pro': 'GPT-5.4 Pro',
      'openai/gpt-5.4': 'GPT-5.4',
      'openai/gpt-5.4-mini': 'GPT-5.4 Mini',
      'openai/gpt-5.4-nano': 'GPT-5.4 Nano',
      'openai/gpt-5.3-codex': 'GPT-5.3 Codex',
      'openai/gpt-5.2-pro': 'GPT-5.2 Pro',
      'openai/gpt-5.2-chat': 'GPT-5.2 Chat',
      'openai/gpt-5.2': 'GPT-5.2',
      'openai/gpt-5.2-codex': 'GPT-5.2 Codex',
      'openai/gpt-5.1': 'GPT-5.1',
      'openai/gpt-5.1-codex-max': 'GPT-5.1 Codex Max',
      'openai/gpt-5.1-codex': 'GPT-5.1 Codex',
      'openai/gpt-5.1-codex-mini': 'GPT-5.1 Codex Mini',
      'openai/gpt-5-pro': 'GPT-5 Pro',
      'openai/gpt-5': 'GPT-5',
      'openai/gpt-5-mini': 'GPT-5 Mini',
      'openai/gpt-5-nano': 'GPT-5 Nano',
      'openai/gpt-4o': 'GPT-4o',
      'openai/gpt-4o-mini': 'GPT-4o Mini',
      'openai/gpt-4.1': 'GPT-4.1',
      'openai/gpt-4.1-mini': 'GPT-4.1 Mini',
      'openai/o3': 'o3',
      'openai/o3-pro': 'o3 Pro',
      'openai/gpt-oss-120b': 'GPT OSS 120B',
      'openai/gpt-oss-20b': 'GPT OSS 20B',
      'openai/gpt-3.5-turbo-0613': 'GPT-3.5 Turbo (older v0613)',
      'openai/gpt-3.5-turbo-16k': 'GPT-3.5 Turbo 16k',
      'openai/gpt-4': 'GPT-4',
      'openai/gpt-4.1-nano': 'GPT-4.1 Nano',
      'openai/gpt-4o-2024-05-13': 'GPT-4o (2024-05-13)',
      'openai/gpt-4o-2024-08-06': 'GPT-4o (2024-08-06)',
      'openai/gpt-4o-2024-11-20': 'GPT-4o (2024-11-20)',
      'openai/gpt-4o-mini-2024-07-18': 'GPT-4o-mini (2024-07-18)',
      'openai/gpt-audio': 'GPT Audio',
      'openai/gpt-audio-mini': 'GPT Audio Mini',
      'openai/gpt-chat-latest': 'GPT Chat Latest',
      'openai/gpt-oss-safeguard-20b': 'gpt-oss-safeguard-20b',
    },
  },
  anthropic: {
    name: 'Anthropic',
    // Claude served through OpenRouter (`anthropic/*` model ids) and metered
    // normally. Distinct from the admin-only `anthropic_direct` provider below,
    // which routes natively to the Anthropic API on the deployment's own credits
    // and is exempt from billing.
    models: {
      // Claude Haiku 5.5 listed first: getDefaultModel(provider) returns the first
      // entry, and it's the product default (DEFAULT_MODEL in model-defaults.ts) —
      // keep the two in agreement.
      'anthropic/claude-haiku-5.5': 'Claude Haiku 5.5',
      'anthropic/claude-opus-5.5': 'Claude Opus 5.5',
      'anthropic/claude-fable-5.2': 'Claude Fable 5.2',
      'anthropic/claude-sonnet-5.5': 'Claude Sonnet 5.5',
      'anthropic/claude-fable-5.1': 'Claude Fable 5.1',
      'anthropic/claude-opus-5': 'Claude Opus 5',
      'anthropic/claude-sonnet-5': 'Claude Sonnet 5',
      'anthropic/claude-fable-5': 'Claude Fable 5',
      'anthropic/claude-opus-4.8': 'Claude Opus 4.8',
      'anthropic/claude-opus-4.7': 'Claude Opus 4.7',
      'anthropic/claude-opus-4.6': 'Claude Opus 4.6',
      'anthropic/claude-sonnet-4.6': 'Claude Sonnet 4.6',
      'anthropic/claude-opus-4.5': 'Claude Opus 4.5',
      'anthropic/claude-sonnet-4.5': 'Claude Sonnet 4.5',
      'anthropic/claude-haiku-4.5': 'Claude Haiku 4.5',
      'anthropic/claude-opus-4.1': 'Claude Opus 4.1',
    },
  },
  google: {
    name: 'Google',
    models: {
      'google/gemini-4-neon': 'Gemini 4 Neon',
      'google/gemini-4-hydrogen': 'Gemini 4 Hydrogen',
      'google/gemini-4-carbon': 'Gemini 4 Carbon',
      'google/gemini-4-argon': 'Gemini 4 Argon',
      'google/gemini-3.8-flash': 'Gemini 3.8 Flash',
      'google/gemini-3.7-flash': 'Gemini 3.7 Flash',
      'google/gemini-3.6-flash': 'Gemini 3.6 Flash',
      'google/gemini-3.5-flash-lite': 'Gemini 3.5 Flash Lite',
      'google/gemini-3.5-flash': 'Gemini 3.5 Flash',
      'google/gemini-3-pro-image': 'Gemini 3 Pro Image',
      'google/gemini-3.1-pro-preview': 'Gemini 3.1 Pro (Preview)',
      'google/gemini-3.1-pro-preview-customtools': 'Gemini 3.1 Pro Custom Tools (Preview)',
      'google/gemini-3.1-flash-lite': 'Gemini 3.1 Flash Lite',
      'google/gemini-3.1-flash-lite-preview': 'Gemini 3.1 Flash Lite (Preview)',
      'google/gemini-3-flash-preview': 'Gemini 3 Flash (Preview)',
      'google/gemini-2.5-pro': 'Gemini 2.5 Pro',
      'google/gemini-2.5-flash': 'Gemini 2.5 Flash',
      'google/gemini-2.5-flash-lite': 'Gemini 2.5 Flash Lite',
      'google/gemma-4-31b-it': 'Gemma 4 31B',
      'google/gemma-4-26b-a4b-it': 'Gemma 4 26B A4B',
      'google/gemini-2.5-pro-preview': 'Gemini 2.5 Pro Preview 06-05',
      'google/gemma-3-12b-it': 'Gemma 3 12B',
      'google/gemma-3-27b-it': 'Gemma 3 27B',
      'google/gemma-4-26b-a4b-it:free': 'Gemma 4 26B A4B  (free)',
      'google/gemma-4-31b-it:free': 'Gemma 4 31B (free)',
    },
  },
  xai: {
    name: 'xAI (Grok)',
    models: {
      'x-ai/grok-4.7': 'Grok 4.7',
      'x-ai/grok-4.5': 'Grok 4.5',
      'x-ai/grok-4.3': 'Grok 4.3',
      'x-ai/grok-4.20': 'Grok 4.20',
      'x-ai/grok-4.20-multi-agent': 'Grok 4.20 Multi-Agent',
      'x-ai/grok-4.6': 'Grok 4.6',
    },
  },
  deepseek: {
    name: 'DeepSeek',
    models: {
      'deepseek/deepseek-v4.1-flash': 'DeepSeek V4.1 Flash',
      'deepseek/deepseek-v4.1-flash-1017': 'DeepSeek V4.1 Flash 1017',
      'deepseek/deepseek-v4-pro': 'DeepSeek V4 Pro',
      'deepseek/deepseek-v4-flash': 'DeepSeek V4 Flash',
      'deepseek/deepseek-v3.2': 'DeepSeek V3.2',
      'deepseek/deepseek-v3.1-terminus': 'DeepSeek V3.1 Terminus',
      'deepseek/deepseek-r1-0528': 'DeepSeek R1',
      'deepseek/deepseek-chat': 'DeepSeek V3',
      'deepseek/deepseek-chat-v3-0324': 'DeepSeek V3 0324',
      'deepseek/deepseek-chat-v3.1': 'DeepSeek V3.1',
      'deepseek/deepseek-v3.2-exp': 'DeepSeek V3.2 Exp',
      'deepseek/deepseek-v4-flash-0731': 'DeepSeek V4 Flash 0731',
      'deepseek/deepseek-v4-flash-vision-exp': 'DeepSeek V4 Flash Vision Exp',
      'deepseek/deepseek-v4-pro-0813': 'DeepSeek V4 Pro 0813',
    },
  },
  qwen: {
    name: 'Qwen',
    models: {
      'qwen/qwen4-max': 'Qwen4 Max',
      'qwen/qwen3.8-max-prime': 'Qwen3.8 Max Prime',
      'qwen/qwen3.8-max-0902': 'Qwen3.8 Max (0902)',
      'qwen/qwen3.8-omni-flash': 'Qwen3.8 Omni Flash',
      'qwen/qwen3.7-plus': 'Qwen3.7 Plus',
      'qwen/qwen3.7-max': 'Qwen3.7 Max',
      'qwen/qwen3.6-plus': 'Qwen3.6 Plus',
      'qwen/qwen3.6-flash': 'Qwen3.6 Flash',
      'qwen/qwen3.6-35b-a3b': 'Qwen3.6 35B-A3B',
      'qwen/qwen3.6-27b': 'Qwen3.6 27B',
      'qwen/qwen3.5-plus-20260420': 'Qwen3.5 Plus',
      'qwen/qwen3.5-flash-02-23': 'Qwen3.5 Flash',
      'qwen/qwen3.5-397b-a17b': 'Qwen3.5 397B-A17B',
      'qwen/qwen3.5-122b-a10b': 'Qwen3.5 122B-A10B',
      'qwen/qwen3.5-35b-a3b': 'Qwen3.5 35B-A3B',
      'qwen/qwen3.5-27b': 'Qwen3.5 27B',
      'qwen/qwen3-235b-a22b-thinking-2507': 'Qwen3 235B Thinking',
      'qwen/qwen3-235b-a22b-2507': 'Qwen3 235B 2507',
      'qwen/qwen3-coder': 'Qwen3 Coder',
      'qwen/qwen-2.5-72b-instruct': 'Qwen2.5 72B Instruct',
      'qwen/qwen-plus': 'Qwen-Plus',
      'qwen/qwen3-14b': 'Qwen3 14B',
      'qwen/qwen3-30b-a3b': 'Qwen3 30B A3B',
      'qwen/qwen3-30b-a3b-instruct-2507': 'Qwen3 30B A3B Instruct 2507',
      'qwen/qwen3-32b': 'Qwen3 32B',
      'qwen/qwen3-coder-30b-a3b-instruct': 'Qwen3 Coder 30B A3B Instruct',
      'qwen/qwen3-coder-flash': 'Qwen3 Coder Flash',
      'qwen/qwen3-coder-next': 'Qwen3 Coder Next',
      'qwen/qwen3-next-80b-a3b-instruct': 'Qwen3 Next 80B A3B Instruct',
      'qwen/qwen3-vl-235b-a22b-instruct': 'Qwen3 VL 235B A22B Instruct',
      'qwen/qwen3-vl-30b-a3b-instruct': 'Qwen3 VL 30B A3B Instruct',
      'qwen/qwen3-vl-8b-instruct': 'Qwen3 VL 8B Instruct',
      'qwen/qwen3.5-9b': 'Qwen3.5-9B',
      'qwen/qwen3.5-plus-02-15': 'Qwen3.5 Plus 2026-02-15',
      'qwen/qwen3.7-flash': 'Qwen3.7 Flash',
      'qwen/qwen3.8-2.4t-a95b': 'Qwen3.8 2.4T A95B',
      'qwen/qwen3.8-27b': 'Qwen3.8 27B',
      'qwen/qwen3.8-flash': 'Qwen3.8 Flash',
    },
  },
  mistral: {
    name: 'Mistral',
    models: {
      'mistralai/mistral-large-4-0': 'Mistral Large 4',
      'mistralai/mistral-large-2512': 'Mistral Large 3',
      'mistralai/mistral-medium-3-5': 'Mistral Medium 3.5',
      'mistralai/mistral-small-2603': 'Mistral Small (2603)',
      'mistralai/mistral-small-3.2-24b-instruct': 'Mistral Small 3.2 24B',
      'mistralai/codestral-2508': 'Codestral 2508',
      'mistralai/devstral-2512': 'Devstral 2',
      'mistralai/ministral-14b-2512': 'Ministral 3 14B 2512',
      'mistralai/ministral-3b-2512': 'Ministral 3 3B 2512',
      'mistralai/ministral-8b-2512': 'Ministral 3 8B 2512',
      'mistralai/mistral-large': 'Mistral Large',
      'mistralai/mistral-large-2407': 'Mistral Large 2407',
      'mistralai/mistral-nemo': 'Mistral Nemo',
      'mistralai/mistral-saba': 'Saba',
      'mistralai/mixtral-8x22b-instruct': 'Mixtral 8x22B Instruct',
      'mistralai/voxtral-small-24b-2507': 'Voxtral Small 24B 2507',
    },
  },
  moonshot: {
    name: 'Moonshot AI',
    models: {
      'moonshotai/kimi-k3.1-pro': 'Kimi K3.1 Pro',
      'moonshotai/kimi-k3': 'Kimi K3',
      'moonshotai/kimi-k2.7-code': 'Kimi K2.7 Code',
      'moonshotai/kimi-k2.6': 'Kimi K2.6',
      'moonshotai/kimi-k2.5': 'Kimi K2.5',
    },
  },
  minimax: {
    name: 'MiniMax',
    models: {
      'minimax/minimax-m3.1-flash': 'MiniMax M3.1 Flash',
      'minimax/minimax-m3': 'MiniMax M3',
      'minimax/minimax-m2.7': 'MiniMax M2.7',
      'minimax/minimax-m2.5': 'MiniMax M2.5',
    },
  },
  meta: {
    name: 'Meta',
    models: {
      'meta/muse-wonder': 'Muse Wonder',
      'meta/muse-spark-open': 'Muse Spark Open',
      'meta/muse-ember': 'Muse Ember',
      'meta/muse-spark-1.3': 'Muse Spark 1.3',
      'meta/muse-spark-1.3-contributor': 'Muse Spark 1.3 Contributor',
      'meta/muse-spark-1.1': 'Muse Spark 1.1',
      'meta-llama/llama-4-maverick': 'Llama 4 Maverick',
      'meta-llama/llama-4-scout': 'Llama 4 Scout',
      'meta-llama/llama-3.3-70b-instruct': 'Llama 3.3 70B',
      'meta-llama/llama-3.1-70b-instruct': 'Llama 3.1 70B Instruct',
      'meta-llama/llama-3.1-8b-instruct': 'Llama 3.1 8B Instruct',
      'meta/muse-glimmer-30b': 'Muse Glimmer 30B',
      'meta/muse-spark-1.2': 'Muse Spark 1.2',
      'meta/muse-spark-1.2-contributor': 'Muse Spark 1.2 Contributor',
    },
  },
  bytedance: {
    name: 'ByteDance',
    models: {
      'bytedance-seed/seed-2.0-lite': 'Seed 2.0 Lite',
      'bytedance-seed/seed-2.0-mini': 'Seed 2.0 Mini',
      'bytedance-seed/seed-2-1-turbo': 'Seed 2.1 Turbo',
    },
  },
  writer: {
    name: 'Writer',
    models: {
      'writer/palmyra-x5': 'Palmyra X5',
    },
  },
  zai: {
    name: 'Z.ai',
    // Public GLM family, served through OpenRouter (`z-ai/*` model ids) and metered
    // normally. Distinct from the admin-only `glm` provider below, which routes
    // directly to the Z.ai Coder Plan endpoint and is exempt from billing.
    models: {
      // GLM-5.3 Flash listed first so switching to this provider in the UI lands on
      // the newest cheap model rather than an arbitrary older one.
      'z-ai/glm-5.3-flash': 'GLM 5.3 Flash',
      'z-ai/glm-5.3-prime': 'GLM 5.3 Prime',
      'z-ai/glm-5.3-flashx': 'GLM 5.3 FlashX',
      'z-ai/glm-5.2': 'GLM-5.2',
      'z-ai/glm-5.1': 'GLM-5.1',
      'z-ai/glm-5-turbo': 'GLM-5 Turbo',
      'z-ai/glm-5': 'GLM-5',
      'z-ai/glm-4.7': 'GLM-4.7',
      'z-ai/glm-4.7-flash': 'GLM-4.7 Flash',
      'z-ai/glm-4.6': 'GLM-4.6',
      'z-ai/glm-4.5': 'GLM-4.5',
      'z-ai/glm-4.5-air': 'GLM-4.5 Air',
      'z-ai/glm-4.5v': 'GLM-4.5V',
      'z-ai/glm-4.6v': 'GLM 4.6V',
      'z-ai/glm-5.3': 'GLM 5.3',
      'z-ai/glm-5v-turbo': 'GLM 5V Turbo',
    },
  },
  'aion-labs': {
    name: 'AionLabs',
    models: {
      'aion-labs/aion-3.5': 'Aion 3.5',
      'aion-labs/aion-3.5-mini': 'Aion 3.5 Mini',
      'aion-labs/aion-2.0': 'Aion-2.0',
      'aion-labs/aion-3.0': 'Aion-3.0',
      'aion-labs/aion-3.0-mini': 'Aion-3.0-Mini',
    },
  },
  amazon: {
    name: 'Amazon',
    models: {
      'amazon/nova-2-lite-v1': 'Nova 2 Lite',
      'amazon/nova-lite-v1': 'Nova Lite 1.0',
      'amazon/nova-micro-v1': 'Nova Micro 1.0',
      'amazon/nova-premier-v1': 'Nova Premier 1.0',
      'amazon/nova-pro-v1': 'Nova Pro 1.0',
    },
  },
  cohere: {
    name: 'Cohere',
    models: {
      'cohere/command-a-plus': 'Command A+',
      'cohere/command-a': 'Command A',
      'cohere/command-r-08-2024': 'Command R (08-2024)',
      'cohere/command-r-plus-08-2024': 'Command R+ (08-2024)',
    },
  },
  'ibm-granite': {
    name: 'IBM',
    models: {
      'ibm-granite/granite-4.2-8b': 'Granite 4.2 8B',
    },
  },
  inclusionai: {
    name: 'InclusionAI',
    models: {
      'inclusionai/ling-3.1-flash': 'Ling 3.1 Flash',
      'inclusionai/ling-3.2-flash:free': 'Ling 3.2 Flash (free)',
      'inclusionai/ling-3.0-flash': 'Ling-3.0-flash',
    },
  },
  liquid: {
    name: 'LiquidAI',
    models: {
      'liquid/lfm-3-1.7b': 'LFM3-1.7B',
      'liquid/lfm-3-1.7b:free': 'LFM3-1.7B (free)',
    },
  },
  'nex-agi': {
    name: 'Nex AGI',
    models: {
      'nex-agi/nex-n2.6': 'Nex-N2.6',
      'nex-agi/nex-n2.5-pro': 'Nex-N2.5-Pro',
    },
  },
  nvidia: {
    name: 'NVIDIA',
    models: {
      'nvidia/nemotron-3.5-super-vl': 'Nemotron 3.5 Super VL',
      'nvidia/nemotron-3.5-super-vl:free': 'Nemotron 3.5 Super VL (free)',
      'nvidia/nemotron-3-nano-30b-a3b': 'Nemotron 3 Nano 30B A3B',
      'nvidia/nemotron-3-nano-omni-30b-a3b-reasoning:free': 'Nemotron 3 Nano Omni (free)',
      'nvidia/nemotron-3-super-120b-a12b': 'Nemotron 3 Super',
      'nvidia/nemotron-3-ultra-550b-a55b': 'Nemotron 3 Ultra',
      'nvidia/nemotron-3-ultra-550b-a55b:free': 'Nemotron 3 Ultra (free)',
      'nvidia/nemotron-3.5-lightning': 'Nemotron 3.5 Lightning',
      'nvidia/nemotron-3.5-lightning:free': 'Nemotron 3.5 Lightning (free)',
    },
  },
  rekaai: {
    name: 'Reka',
    models: {
      'rekaai/reka-edge': 'Reka Edge',
    },
  },
  relace: {
    name: 'Relace',
    models: {
      'relace/relace-search': 'Relace Search',
    },
  },
  sakana: {
    name: 'Sakana',
    models: {
      'sakana/fugu-ultra-v2': 'Fugu Ultra v2',
      'sakana/fugu-max': 'Fugu Max',
      'sakana/fugu-ultra': 'Fugu Ultra',
      'sakana/sakana-namazu': 'Sakana Namazu',
    },
  },
  sao10k: {
    name: 'Sao10K',
    models: {
      'sao10k/l3.1-euryale-70b': 'Llama 3.1 Euryale 70B v2.2',
    },
  },
  stepfun: {
    name: 'StepFun',
    models: {
      'stepfun/step-5-preview': 'Step 5 Preview',
      'stepfun/step-3.7-flash': 'Step 3.7 Flash',
    },
  },
  tencent: {
    name: 'Tencent',
    models: {
      'tencent/hy4': 'Hy4',
      'tencent/hy4-flash': 'Hy4 flash',
      'tencent/hy3': 'Hy3',
    },
  },
  thedrummer: {
    name: 'TheDrummer',
    models: {
      'thedrummer/unslopnemo-12b': 'UnslopNemo 12B',
    },
  },
  thinkingmachines: {
    name: 'Thinking Machines',
    models: {
      'thinkingmachines/inkling-2-small': 'Inkling 2 Small',
      'thinkingmachines/inkling-2-mini': 'Inkling 2 Mini',
      'thinkingmachines/inkling': 'Inkling',
      'thinkingmachines/inkling-small': 'Inkling Small',
    },
  },
  upstage: {
    name: 'Upstage',
    models: {
      'upstage/solar-pro4': 'Solar Pro 4',
      'upstage/solar-mini4': 'Solar Mini 4',
    },
  },
  xiaomi: {
    name: 'Xiaomi',
    models: {
      'xiaomi/mimo-v2.6-pro': 'MiMo-V2.6-Pro',
      'xiaomi/mimo-v2.6-flash': 'MiMo-V2.6-Flash',
    },
  },
  glm: {
    name: 'Z.ai (Admin)',
    // Admin-only direct connection to the Z.ai Coder Plan endpoint
    // (api.z.ai/api/coding/paas/v4). Flat-rate subscription, so usage is logged but
    // NOT billed against the shared credit pool (see METERING_EXEMPT_PROVIDERS).
    // Models the Coding Plan offers; bare `glm-*` ids (no vendor prefix). The plan
    // accepts only GLM-5.4, GLM-5.3 and GLM-5.3 Flash (docs.z.ai/devpack/faq); Z.ai
    // routes GLM-5.2/5.1 to GLM-5.3 and GLM-4.7 to GLM-5.3 Flash. GLM-5.4 is
    // Coding-Plan-only for now: there is no public Model API or OpenRouter listing yet,
    // so it is deliberately absent from the `zai` (OpenRouter) provider above. Older
    // ids stay in AI_PRICING/MODEL_CONTEXT_WINDOWS so historical usage rows still price.
    models: {
      'glm-5.4':     'GLM-5.4',
      'glm-5.3':     'GLM-5.3',
      'glm-5.3-flash': 'GLM-5.3 Flash',
    },
  },
  anthropic_direct: {
    name: 'Anthropic (Admin)',
    // Admin-only direct connection to the Anthropic API (api.anthropic.com, or
    // ANTHROPIC_BASE_URL) via @ai-sdk/anthropic, paid from the deployment's own
    // Anthropic API credits — so usage is logged but NOT billed against the shared
    // credit pool (see METERING_EXEMPT_PROVIDERS). Distinct from the OpenRouter-backed
    // `anthropic` provider above. Bare native Anthropic model ids (dash-style, no
    // vendor prefix): the `anthropic` entry's `anthropic/claude-opus-4.8` is
    // `claude-opus-4-8` here. Mirrors that list minus the models Anthropic has
    // retired from its own API (Claude Sonnet 4.5, Claude Opus 4.1).
    models: {
      // Claude Haiku 5.5 first, matching the `anthropic` entry's default.
      'claude-haiku-5-5': 'Claude Haiku 5.5',
      'claude-opus-5-5': 'Claude Opus 5.5',
      'claude-fable-5-2': 'Claude Fable 5.2',
      'claude-sonnet-5-5': 'Claude Sonnet 5.5',
      'claude-fable-5-1': 'Claude Fable 5.1',
      'claude-opus-5': 'Claude Opus 5',
      'claude-sonnet-5': 'Claude Sonnet 5',
      'claude-fable-5': 'Claude Fable 5',
      'claude-opus-4-8': 'Claude Opus 4.8',
      'claude-opus-4-7': 'Claude Opus 4.7',
      'claude-opus-4-6': 'Claude Opus 4.6',
      'claude-sonnet-4-6': 'Claude Sonnet 4.6',
      'claude-opus-4-5': 'Claude Opus 4.5',
      'claude-haiku-4-5': 'Claude Haiku 4.5',
    },
  },
  ollama: {
    name: 'Ollama (Local)',
    models: {
      // Discovered dynamically from the local Ollama instance.
    },
  },
  lmstudio: {
    name: 'LM Studio (Local)',
    models: {
      // Discovered dynamically from the running LM Studio instance.
    },
  },
  azure_openai: {
    name: 'Azure OpenAI',
    models: {
      // Deployment-name driven; discovered dynamically.
    },
  },
} as const;

// The UI-provider → backend mapping lives in its own dependency-free module so
// client-safe code (vision-models.ts) can use it without this whole config.
export { getBackendProvider } from './provider-backend';

/**
 * Get default model for a provider (first model in its catalog).
 */
export function getDefaultModel(provider: string): string {
  const providerConfig = AI_PROVIDERS[provider as keyof typeof AI_PROVIDERS];
  if (!providerConfig) return DEFAULT_MODEL;
  const models = Object.keys(providerConfig.models);
  return models[0] ?? '';
}

/**
 * Get the default model for a provider that the given subscription tier may
 * actually select. Free users land on the first free-tier model in the
 * provider's catalog instead of the first model overall (which is typically a
 * paid flagship and would be rejected by the tier gate on save). Paid tiers
 * behave exactly like getDefaultModel. An unset/unknown tier follows the same
 * semantics as isModelAllowedForTier (treated as free). Dynamic-catalog
 * providers (Ollama, LM Studio, Azure) have no static models and return '' so
 * callers skip sending a model, matching getDefaultModel.
 */
export function getDefaultModelForTier(provider: string, tier: string | undefined): string {
  const providerConfig = AI_PROVIDERS[provider as keyof typeof AI_PROVIDERS];
  if (!providerConfig) return DEFAULT_MODEL;
  const models = Object.keys(providerConfig.models);
  const fallback = models[0] ?? '';
  if (!fallback) return '';
  if (isModelAllowedForTier(fallback, tier)) return fallback;
  return models.find((model) => isModelAllowedForTier(model, tier)) ?? fallback;
}

/**
 * Check if a model is valid for a provider.
 */
export function isValidModel(provider: string, model: string): boolean {
  const providerConfig = AI_PROVIDERS[provider as keyof typeof AI_PROVIDERS];
  return Object.hasOwn(AI_PROVIDERS, provider) && Object.hasOwn(providerConfig.models, model);
}

/**
 * Get display name for a model.
 */
export function getModelDisplayName(provider: string, model: string): string {
  const providerConfig = AI_PROVIDERS[provider as keyof typeof AI_PROVIDERS];
  if (!providerConfig) return model;
  return providerConfig.models[model as keyof typeof providerConfig.models] || model;
}

/**
 * User-facing display name for an AI (provider, model) pair. Returns the real
 * model display name from the catalog, falling back to the raw model id.
 */
export function getUserFacingModelName(provider: string | null | undefined, model: string | null | undefined): string {
  if (!model) return 'AI';
  if (provider) {
    const name = getModelDisplayName(provider, model);
    if (name) return name;
  }
  return model;
}

/**
 * Providers allowed in on-prem mode (local + BAA-eligible cloud).
 */
export const ONPREM_ALLOWED_PROVIDERS = new Set<string>(['ollama', 'lmstudio', 'azure_openai']);

/**
 * Providers whose model list is fetched dynamically at runtime. These are exempt
 * from the "model is required" validation on provider switch because the client
 * fetches the model list after selecting the provider.
 */
export const DYNAMIC_MODEL_PROVIDERS = new Set<string>(['ollama', 'lmstudio']);

/**
 * Returns the provider entries visible in the current deployment mode.
 * On-prem: only local providers and Azure OpenAI. Cloud: all providers.
 */
export function getVisibleProviders(): Partial<typeof AI_PROVIDERS> {
  // The browser has the build's mode or the one the layout served; the server, DEPLOYMENT_MODE.
  const mode =
    typeof window !== 'undefined'
      ? getDeploymentMode()
      : process.env.DEPLOYMENT_MODE;

  if (mode !== 'onprem') return AI_PROVIDERS;

  return Object.fromEntries(
    Object.entries(AI_PROVIDERS).filter(([key]) => ONPREM_ALLOWED_PROVIDERS.has(key))
  ) as Partial<typeof AI_PROVIDERS>;
}

/**
 * Providers whose model catalog is empty in `AI_PROVIDERS` because their models
 * are discovered at runtime (local Ollama/LM Studio instances, Azure deployment
 * names). Model-id validation must short-circuit to "allow" for these — there is
 * no static list to check a selection against. Supersets `DYNAMIC_MODEL_PROVIDERS`
 * with `azure_openai` (also deployment-name driven).
 */
const DYNAMIC_CATALOG_PROVIDERS = new Set<string>([...DYNAMIC_MODEL_PROVIDERS, 'azure_openai']);

/**
 * Whether the provider's models are discovered at runtime (so the static catalog
 * has no entries to validate against).
 */
export function isDynamicModelProvider(provider: string): boolean {
  return DYNAMIC_CATALOG_PROVIDERS.has(provider);
}

/**
 * Validate an agent's (provider, model) selection against the real catalog so a
 * hallucinated model id can never be stored. Returns `null` when the selection is
 * acceptable, otherwise a human-readable reason string.
 *
 * This is the anti-hallucination gate, NOT a tier gate — subscription-tier access
 * is enforced where the call is made (`isModelAllowedForTier`). Clearing the config
 * (both unset) is allowed, dynamic/local providers are allowed (runtime-discovered
 * models), and deployment-mode visibility is respected via `getVisibleProviders`.
 */
export function validateAgentModelSelection(
  provider: string | null | undefined,
  model: string | null | undefined,
): string | null {
  if (!provider && !model) return null; // clearing/unset is fine
  // A model can't be stored without a provider — the pair is what gets validated
  // and routed. Without a provider there's nothing to check the model against, so
  // a hallucinated id would otherwise slip through.
  if (model && !provider) {
    return `Set an AI provider alongside model "${model}".`;
  }
  const visible = getVisibleProviders();
  if (provider && !Object.hasOwn(visible, provider)) {
    return `Unknown or unavailable AI provider "${provider}".`;
  }
  if (isDynamicModelProvider(provider ?? '')) return null; // ollama/lmstudio/azure: runtime-discovered
  if (model && provider && !isValidModel(provider, model)) {
    return `Model "${model}" is not a valid model for provider "${provider}".`;
  }
  return null;
}

/**
 * Resolve the (provider, model) pair that will ACTUALLY be used for a request,
 * exactly as `createAIProvider` does. This is the single source of truth for that
 * resolution so callers (e.g. the credit gate and admin-only checks) can key their
 * decisions on what truly runs — never on the raw requested values, which the
 * factory may substitute.
 *
 * Resolution, mirroring the factory:
 *  1. Atomic pair: prefer the request pair (both present), else the stored pair
 *     (both present), else the deployment or product default. Never combine a provider from one
 *     source with a model from another.
 *  2. Catalog enforcement: a non-local (provider, model) that isn't in the catalog
 *     is SUBSTITUTED with the default rather than forwarded — so e.g. `glm` + an
 *     invalid model resolves to the metered default, NOT to `glm`. Local/dynamic
 *     providers serve runtime-discovered models, so only their name is gated.
 */
export function resolveProviderModel(
  selectedProvider: string | null | undefined,
  selectedModel: string | null | undefined,
  storedProvider?: string | null,
  storedModel?: string | null,
): { provider: string; model: string } {
  const explicitPair = selectedProvider && selectedModel
    ? { provider: selectedProvider, model: selectedModel }
    : null;
  const storedPair = storedProvider && storedModel
    ? { provider: storedProvider, model: storedModel }
    : null;

  const azure = !explicitPair && getConfiguredAzureDeployment();
  if (azure) {
    const azureOnlyOnPrem = isOnPrem() && !process.env.OLLAMA_BASE_URL && !process.env.LMSTUDIO_BASE_URL;
    // A deployment-scoped endpoint serves the model in its path. Account rows can also be
    // seeded with a hosted default, which cannot run on an Azure-only on-prem deployment.
    if (storedPair?.provider === 'azure_openai'
      || (azureOnlyOnPrem && (!storedPair || !ONPREM_ALLOWED_PROVIDERS.has(storedPair.provider)))) {
      return { provider: 'azure_openai', model: azure.model };
    }
  }

  const pair = explicitPair ?? storedPair;
  if (pair && (ONPREM_ALLOWED_PROVIDERS.has(pair.provider) || isValidModel(pair.provider, pair.model))) {
    return pair;
  }
  return { provider: DEFAULT_PROVIDER, model: DEFAULT_MODEL };
}
