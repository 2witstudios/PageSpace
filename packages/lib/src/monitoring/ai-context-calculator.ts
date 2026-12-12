/**
 * AI Context Calculator
 *
 * Calculates actual conversation context size (not cumulative billing tokens).
 * Tracks which messages are included in each API call to determine real context window usage.
 */

import { MODEL_CONTEXT_WINDOWS } from '../ai/model-context-windows';

/**
 * Minimal UIMessage type for token estimation
 * (Compatible with Vercel AI SDK UIMessage)
 */
export interface UIMessage {
  id?: string;
  role: 'user' | 'assistant' | 'system';
  parts?: Array<{
    type: string;
    text?: string;
    toolCallId?: string;
    toolName?: string;
    args?: unknown;
    result?: unknown;
  }>;
}

/**
 * Configuration for context calculation
 */
export interface ContextConfig {
  systemPrompt?: string;
  messages: UIMessage[];
  tools?: Record<string, unknown>;
  model: string;
  provider?: string;
}

/**
 * Result of context calculation
 */
export interface ContextCalculation {
  totalTokens: number;
  systemPromptTokens: number;
  toolDefinitionTokens: number;
  conversationTokens: number;
  messageCount: number;
  messageIds: string[];
  wasTruncated: boolean;
  truncationStrategy: 'none' | 'oldest_first' | 'smart';
}

/**
 * Estimate tokens in a text string
 * Uses 4 characters per token as a rough estimate
 * This is conservative - actual token count may be slightly lower
 */
export function estimateTokens(text: string): number {
  if (!text) return 0;

  // GPT-style tokenization: ~4 characters per token
  // This is conservative to avoid underestimating
  return Math.ceil(text.length / 4);
}

/**
 * Estimate tokens in system prompt
 */
export function estimateSystemPromptTokens(prompt?: string): number {
  if (!prompt) return 0;
  return estimateTokens(prompt);
}

/**
 * Estimate tokens in tool definitions
 * Tool schemas can be quite large (JSON schemas, descriptions, etc.)
 */
export function estimateToolDefinitionTokens(tools?: Record<string, unknown>): number {
  if (!tools || Object.keys(tools).length === 0) return 0;

  try {
    // Convert tools to JSON to estimate size
    const toolsJson = JSON.stringify(tools);
    return estimateTokens(toolsJson);
  } catch (error) {
    // If tools can't be stringified, estimate based on count
    const toolCount = Object.keys(tools).length;
    return toolCount * 150; // Conservative estimate: 150 tokens per tool
  }
}

/**
 * Estimate tokens in a single message
 * Includes role, content, and any metadata
 */
export function estimateMessageTokens(message: UIMessage): number {
  let tokens = 0;

  // Role: ~3-5 tokens
  tokens += 5;

  // Content - handle message parts structure
  if (message.parts && Array.isArray(message.parts)) {
    for (const part of message.parts) {
      if (part.type === 'text' && part.text) {
        tokens += estimateTokens(part.text);
      } else if (part.type === 'tool-call' && part.toolCallId) {
        // Tool call: function name + args
        tokens += 10; // Tool call ID
        if (part.toolName) {
          tokens += estimateTokens(part.toolName);
        }
        if (part.args) {
          tokens += estimateTokens(JSON.stringify(part.args));
        }
      } else if (part.type === 'tool-result' && part.toolCallId) {
        // Tool result: result data
        tokens += 10; // Tool call ID
        if (part.result) {
          const resultStr = typeof part.result === 'string'
            ? part.result
            : JSON.stringify(part.result);
          tokens += estimateTokens(resultStr);
        }
      } else if (
        part.type !== 'text' &&
        part.type !== 'file' &&
        part.type !== 'step-start' &&
        part.type.startsWith('tool-')
      ) {
        // AI SDK v5 UIMessage format: type is 'tool-{name}' with `input`/`output`.
        // This branch is intentionally kept — the context calculator sees raw
        // SDK-dialect histories from multiple callers (not just the compaction
        // pipeline where normalize-parts.ts is applied). Without it, large tool
        // results count as message overhead only and thresholds never fire.
        tokens += 10; // Tool call ID overhead
        tokens += estimateTokens(part.type.replace(/^tool-/, ''));
        const sdkPart = part as { input?: unknown; output?: unknown };
        if (sdkPart.input !== undefined && sdkPart.input !== null) {
          tokens += estimateTokens(JSON.stringify(sdkPart.input));
        }
        if (sdkPart.output !== undefined && sdkPart.output !== null) {
          const outStr = typeof sdkPart.output === 'string'
            ? sdkPart.output
            : JSON.stringify(sdkPart.output);
          tokens += estimateTokens(outStr);
        }
      }
    }
  }

  // Message overhead (timestamps, IDs, etc): ~10 tokens
  tokens += 10;

  return tokens;
}

/**
 * Get context window size for a model
 * Returns the maximum number of tokens the model can handle
 */
export function getContextWindowSize(model: string, provider?: string): number {
  const providerLower = provider?.toLowerCase() || '';
  const modelLower = model.toLowerCase();

  // Authoritative first: every cloud model is now vendor-prefixed ('vendor/model')
  // and declared in the shared catalog (MODEL_CONTEXT_WINDOWS in ai-monitoring).
  // Prefer an exact catalog match for those ids so truncation enforces the model's
  // real limit instead of a drifting substring guess. Scoped to prefixed ids only:
  // bare/legacy names and locally-discovered models keep the substring heuristic
  // below (the catalog also holds bare aliases whose rounded values would otherwise
  // shift long-standing heuristic results).
  if (model.includes('/') && model in MODEL_CONTEXT_WINDOWS) {
    return MODEL_CONTEXT_WINDOWS[model as keyof typeof MODEL_CONTEXT_WINDOWS];
  }

  // Z.ai direct (the admin-only `glm` provider, api.z.ai/api/coding/paas/v4) sends
  // BARE `glm-*` ids with no vendor prefix, so the prefixed-id lookup above never
  // fires for them and no heuristic block below matches — they fell through to the
  // 200k conservative default. That silently compacted 1M-window models at 150k and
  // hard-truncated them at 190k (buildModelContext's 0.75/0.95 ratios). The catalog
  // carries an exact entry for every id this provider offers, so consult it directly.
  // Unknown/unlisted bare glm ids keep the 200k default via the fallthrough below.
  if (providerLower === 'glm' || modelLower.startsWith('glm-')) {
    if (modelLower in MODEL_CONTEXT_WINDOWS) {
      return MODEL_CONTEXT_WINDOWS[modelLower as keyof typeof MODEL_CONTEXT_WINDOWS];
    }
  }

  // Anthropic direct (the admin-only `anthropic_direct` provider, native Anthropic
  // API) sends BARE dash-style ids (`claude-opus-5-5`), so the prefixed-id lookup
  // above never fires and the Anthropic heuristic below would cap every one at the
  // 200k default — compacting 1M-window models at 150k. Same fix as `glm`: consult
  // the catalog directly. Scoped to the provider so other callers passing bare
  // Claude names keep the long-standing heuristic.
  if (providerLower === 'anthropic_direct' && modelLower in MODEL_CONTEXT_WINDOWS) {
    return MODEL_CONTEXT_WINDOWS[modelLower as keyof typeof MODEL_CONTEXT_WINDOWS];
  }

  // OpenAI models
  if (providerLower === 'openai' || modelLower.includes('gpt')) {
    // GPT-5.4 models (400k context)
    if (modelLower.includes('gpt-5.4')) {
      return 400_000;
    }
    // GPT-5.3 models (400k context)
    if (modelLower.includes('gpt-5.3')) {
      return 400_000;
    }
    // GPT-5.2 models (400k/256k context)
    if (modelLower.includes('gpt-5.2')) {
      if (modelLower.includes('mini') || modelLower.includes('nano')) {
        return 256_000;
      }
      return 400_000;
    }
    // GPT-5.1 models (400k context)
    if (modelLower.includes('gpt-5.1')) {
      return 400_000;
    }
    // GPT-5.0 models (272k/128k context)
    if (modelLower.includes('gpt-5')) {
      if (modelLower.includes('mini') || modelLower.includes('nano')) {
        return 128_000;
      }
      return 272_000;
    }
    if (modelLower.includes('gpt-4.1')) return 1_000_000;
    if (modelLower.includes('gpt-4o')) return 128_000;
    if (modelLower.includes('gpt-4-turbo')) return 128_000;
    if (modelLower.includes('gpt-4')) return 8_192;
    if (modelLower.includes('gpt-3.5')) return 16_385;
    return 200_000; // Default for newer OpenAI models
  }

  // Anthropic models
  if (providerLower === 'anthropic' || modelLower.includes('claude')) {
    if (modelLower.includes('claude-sonnet-4') || modelLower.includes('claude-4')) {
      return 200_000;
    }
    if (modelLower.includes('claude-3-5') || modelLower.includes('claude-3')) {
      return 200_000;
    }
    return 200_000; // Default for Anthropic
  }

  // Google models
  if (providerLower === 'google' || modelLower.includes('gemini')) {
    if (modelLower.includes('gemini-2.5-pro') || modelLower.includes('gemini-2-5-pro')) {
      return 2_000_000;
    }
    if (modelLower.includes('gemini-2.5-flash') || modelLower.includes('gemini-2-5-flash')) {
      return 1_000_000;
    }
    if (modelLower.includes('gemini-2.0-pro') || modelLower.includes('gemini-2-pro')) {
      return 2_000_000;
    }
    if (modelLower.includes('gemini-2.0-flash') || modelLower.includes('gemini-2-flash')) {
      return 1_000_000;
    }
    if (modelLower.includes('gemini-1.5-pro')) return 2_000_000;
    if (modelLower.includes('gemini-1.5-flash')) return 1_000_000;
    if (modelLower.includes('gemini-pro')) return 32_000;
    return 1_000_000; // Default for Google
  }

  // xAI models
  if (providerLower === 'xai' || modelLower.includes('grok')) {
    if (modelLower.includes('grok-4-fast')) return 2_000_000;
    if (modelLower.includes('grok')) return 128_000;
    return 128_000;
  }

  // MiniMax models
  if (providerLower === 'minimax' || modelLower.includes('minimax')) {
    if (modelLower.includes('m2.5')) return 1_000_000;
    return 128_000; // Default for older MiniMax models
  }

  // OpenRouter or unknown
  return 200_000; // Conservative default
}

/**
 * Calculate total context size for an AI call
 * This represents the ACTUAL tokens sent to the AI, not cumulative billing
 */
export function calculateTotalContextSize(config: ContextConfig): ContextCalculation {
  const systemPromptTokens = estimateSystemPromptTokens(config.systemPrompt);
  const toolDefinitionTokens = estimateToolDefinitionTokens(config.tools);

  // Calculate conversation tokens from messages
  let conversationTokens = 0;
  const messageIds: string[] = [];

  for (const message of config.messages) {
    conversationTokens += estimateMessageTokens(message);
    if (message.id) {
      messageIds.push(message.id);
    }
  }

  const totalTokens = systemPromptTokens + toolDefinitionTokens + conversationTokens;
  const messageCount = config.messages.length;

  // Check if context would be truncated
  const contextWindow = getContextWindowSize(config.model, config.provider);
  const wasTruncated = totalTokens > contextWindow;

  return {
    totalTokens,
    systemPromptTokens,
    toolDefinitionTokens,
    conversationTokens,
    messageCount,
    messageIds,
    wasTruncated,
    truncationStrategy: wasTruncated ? 'oldest_first' : 'none',
  };
}

/**
 * Determine which messages to include in context given a token budget
 * Returns messages that fit within the context window
 *
 * Strategy: Keep most recent messages, truncate oldest first
 */
export function determineMessagesToInclude(
  messages: UIMessage[],
  maxTokens: number,
  systemPromptTokens: number = 0,
  toolTokens: number = 0
): {
  includedMessages: UIMessage[];
  totalTokens: number;
  wasTruncated: boolean;
} {
  const budget = maxTokens - systemPromptTokens - toolTokens;

  if (budget <= 0) {
    return {
      includedMessages: [],
      totalTokens: systemPromptTokens + toolTokens,
      wasTruncated: true,
    };
  }

  // Start from most recent and work backwards
  const included: UIMessage[] = [];
  let currentTokens = systemPromptTokens + toolTokens;

  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i];
    const messageTokens = estimateMessageTokens(message);

    if (currentTokens + messageTokens <= maxTokens) {
      included.unshift(message); // Add to front to maintain order
      currentTokens += messageTokens;
    } else {
      // Would exceed budget, stop here
      return {
        includedMessages: included,
        totalTokens: currentTokens,
        wasTruncated: true,
      };
    }
  }

  // All messages fit
  return {
    includedMessages: included,
    totalTokens: currentTokens,
    wasTruncated: false,
  };
}
