/**
 * Which backend serves a UI provider. Kept free of imports so client-safe
 * modules (vision-models.ts) can depend on it; ai-providers-config re-exports it.
 */

/**
 * Cloud vendor providers — every one is served through OpenRouter. The remainder
 * (Ollama, LM Studio, Azure OpenAI) keep their own backends for on-prem.
 */
const CLOUD_VENDOR_PROVIDERS = new Set<string>([
  'openai', 'anthropic', 'google', 'xai', 'deepseek', 'qwen', 'mistral',
  'moonshot', 'minimax', 'meta', 'bytedance', 'writer', 'zai',
  'aion-labs', 'amazon', 'cohere', 'ibm-granite',
  'inclusionai', 'liquid', 'nex-agi', 'nvidia',
  'rekaai', 'relace', 'sakana', 'sao10k', 'stepfun', 'tencent',
  'thedrummer', 'thinkingmachines', 'upstage', 'xiaomi',
]);

/**
 * Map a UI provider to its backend. Every cloud vendor routes through OpenRouter;
 * local providers use their own backend.
 */
export function getBackendProvider(uiProvider: string): string {
  if (CLOUD_VENDOR_PROVIDERS.has(uiProvider)) return 'openrouter';
  return uiProvider;
}

/**
 * Providers that bypass OpenRouter yet still deliver tool-result media natively.
 * @ai-sdk/anthropic maps image-data to Anthropic `image` blocks and PDF file-data
 * to `document` blocks inside the tool_result.
 */
const NATIVE_TOOL_MEDIA_PROVIDERS = new Set<string>(['anthropic_direct']);

/**
 * Providers whose endpoint takes a tool result's media in the USER message that
 * follows the tool messages, not inside the tool message. @ai-sdk/openai-compatible
 * still stringifies the tool result (and Z.ai's OpenAPI says a Tool Message's
 * `content` is a string), so provider-factory.ts wraps these models with
 * tool-result-media-relocation.ts, which moves the media into a user message the
 * SDK maps to real image_url / file content.
 */
const USER_MESSAGE_TOOL_MEDIA_PROVIDERS = new Set<string>(['glm']);

/**
 * Whether a provider's backend delivers a tool result's media (image-data /
 * file-data parts) to the model as media. Checked in the installed SDKs:
 * @openrouter/ai-sdk-provider maps them to image_url / file content,
 * @ai-sdk/anthropic (anthropic_direct) maps them to image / document blocks, and
 * the admin-only Z.ai route (glm) carries them in a user message via
 * tool-result-media-relocation.ts — while @ai-sdk/openai-compatible on its own
 * (lmstudio, azure_openai) and ollama-ai-provider-v2 JSON.stringify the whole
 * `content` output, so an image becomes megabytes of base64 text. Tools that
 * return media (read_page, browser_screenshot) and the history guard both read
 * this through getToolMediaCapabilities.
 */
export function supportsToolResultMedia(provider: string): boolean {
  return getBackendProvider(provider) === 'openrouter' ||
    NATIVE_TOOL_MEDIA_PROVIDERS.has(provider) ||
    USER_MESSAGE_TOOL_MEDIA_PROVIDERS.has(provider);
}
