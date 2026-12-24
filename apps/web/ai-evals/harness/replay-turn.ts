/**
 * Run one replayed turn: the rendered surface, a model, the product's own
 * stop conditions and per-step preparation, and nothing persisted.
 *
 * The result is the assistant message the turn produced, in the same
 * UIMessage part shape the database stores (`tool-<name>` parts with
 * input/output/state), so the agent-quality metrics read a replay exactly as
 * they read a real conversation.
 */

import { generateText, hasToolCall, stepCountIs, type LanguageModel } from 'ai';
import { finishWithReply } from '../../src/lib/ai/core/final-reply';
import { agentLoopPrepareStep } from '../../src/lib/ai/core/context-assembly';
import type { ReplaySurface } from '../../src/lib/ai/evals/replay-surface';

export interface ReplayPart {
  type: string;
  text?: string;
  toolName?: string;
  toolCallId?: string;
  input?: unknown;
  output?: unknown;
  state?: 'output-available' | 'output-error';
  errorText?: string;
}

export interface ReplayUsage {
  inputTokens: number;
  outputTokens: number;
  cachedInputTokens: number;
}

export interface ReplayTurnResult {
  parts: ReplayPart[];
  usage: ReplayUsage;
  latencyMs: number;
  steps: number;
  finishReason: string;
  /** What the turn's model calls cost the provider, in dollars, when the caller priced them. */
  costDollars?: number;
  /** Set when the model call itself failed; parts then hold whatever completed. */
  error?: string;
}

interface StepContentLike {
  type: string;
  text?: string;
  toolCallId?: string;
  toolName?: string;
  input?: unknown;
  output?: unknown;
  error?: unknown;
}

const errorText = (error: unknown): string => (error instanceof Error ? error.message : typeof error === 'string' ? error : JSON.stringify(error));

/** Pure: the SDK's step content → stored UIMessage parts (one part per tool call, carrying its outcome). */
export function stepContentToParts(steps: ReadonlyArray<{ content: ReadonlyArray<StepContentLike> }>): ReplayPart[] {
  const parts: ReplayPart[] = [];
  const byCallId = new Map<string, ReplayPart>();
  for (const step of steps) {
    for (const item of step.content) {
      if (item.type === 'text' && item.text) {
        parts.push({ type: 'text', text: item.text });
      } else if (item.type === 'tool-call' && item.toolName) {
        const part: ReplayPart = { type: `tool-${item.toolName}`, toolName: item.toolName, toolCallId: item.toolCallId, input: item.input };
        parts.push(part);
        if (item.toolCallId) byCallId.set(item.toolCallId, part);
      } else if (item.type === 'tool-result' || item.type === 'tool-error') {
        const part = item.toolCallId ? byCallId.get(item.toolCallId) : undefined;
        if (!part) continue;
        if (item.type === 'tool-result') {
          part.state = 'output-available';
          part.output = item.output;
        } else {
          part.state = 'output-error';
          part.errorText = errorText(item.error);
        }
      }
    }
  }
  return parts;
}

export async function runReplayTurn(input: {
  surface: ReplaySurface;
  model: LanguageModel;
  maxSteps: number;
  now?: () => number;
  /** Prices the turn from the SDK's steps (provider-reported cost) or its usage. */
  priceTurn?: (steps: ReadonlyArray<{ providerMetadata?: Record<string, unknown> }>, usage: ReplayUsage) => number;
}): Promise<ReplayTurnResult> {
  const { surface, model, maxSteps } = input;
  const now = input.now ?? Date.now;
  const started = now();
  try {
    const result = await generateText({
      model,
      system: surface.system,
      messages: surface.messages,
      tools: surface.tools,
      stopWhen: [
        finishWithReply(surface.finishToolName),
        ...surface.pauseToolNames.map((name) => hasToolCall(name)),
        stepCountIs(maxSteps),
      ],
      prepareStep: agentLoopPrepareStep(0, { finishToolName: surface.finishToolName }),
      experimental_context: surface.experimentalContext,
      maxRetries: 4,
    });
    const usage: ReplayUsage = {
      inputTokens: result.totalUsage.inputTokens ?? 0,
      outputTokens: result.totalUsage.outputTokens ?? 0,
      cachedInputTokens: result.totalUsage.cachedInputTokens ?? 0,
    };
    return {
      parts: stepContentToParts(result.steps as ReadonlyArray<{ content: ReadonlyArray<StepContentLike> }>),
      usage,
      ...(input.priceTurn && {
        costDollars: input.priceTurn(result.steps as ReadonlyArray<{ providerMetadata?: Record<string, unknown> }>, usage),
      }),
      latencyMs: now() - started,
      steps: result.steps.length,
      finishReason: result.finishReason,
    };
  } catch (error) {
    return {
      parts: [],
      usage: { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0 },
      latencyMs: now() - started,
      steps: 0,
      finishReason: 'error',
      error: errorText(error),
    };
  }
}
