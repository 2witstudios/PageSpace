/**
 * Logs when Anthropic changed the input we sent, such as leaving out thinking blocks (#3399).
 *
 * `drop_block` keeps a turn alive when the thinking guard (thinking-guard.ts) misses a change, but
 * it does so silently. A `prefix_binding_mismatch` here means the guard, or a loop without one, has
 * a bug. Only the model and the counts are logged, never message content.
 */
import type { LanguageModelMiddleware } from 'ai';
import type { AnthropicMessageMetadata } from '@ai-sdk/anthropic';
import { loggers } from '@pagespace/lib/logging/logger-config';

function warnIfInputChanged(model: string, providerMetadata: Record<string, unknown> | undefined): void {
  const { inputTransformations = [] } = (providerMetadata?.anthropic ?? {}) as Partial<AnthropicMessageMetadata>;
  if (inputTransformations.length === 0) return;
  const reasons: Record<string, number> = {};
  for (const { reason } of inputTransformations) reasons[reason] = (reasons[reason] ?? 0) + 1;
  loggers.ai.warn('Anthropic changed the input it was sent', { model, count: inputTransformations.length, reasons });
}

export const changedInputWarning: LanguageModelMiddleware = {
  specificationVersion: 'v3',
  wrapGenerate: async ({ doGenerate, model }) => {
    const result = await doGenerate();
    warnIfInputChanged(model.modelId, result.providerMetadata);
    return result;
  },
  wrapStream: async ({ doStream, model }) => {
    const { stream, ...rest } = await doStream();
    type Part = typeof stream extends ReadableStream<infer P> ? P : never;
    return {
      ...rest,
      stream: stream.pipeThrough(
        new TransformStream<Part, Part>({
          transform(part, controller) {
            if (part.type === 'finish') warnIfInputChanged(model.modelId, part.providerMetadata);
            controller.enqueue(part);
          },
        }),
      ),
    };
  },
};
