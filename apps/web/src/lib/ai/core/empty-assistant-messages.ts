import type { ModelMessage } from 'ai';

/**
 * Whether an assistant message carries nothing a model can act on: no content at all,
 * only blank text, or only reasoning with no visible text or tool calls. Such a message
 * comes from a step that produced no output, a reasoning-only stop, or a stored row
 * whose only parts are UI-only (`data-*`, `step-start`), which conversion leaves empty.
 */
const isEmptyAssistantMessage = (message: ModelMessage): boolean => {
  if (message.role !== 'assistant') return false;
  const { content } = message;
  if (typeof content === 'string') return content.trim().length === 0;
  return (
    Array.isArray(content) &&
    content.every(
      (part) =>
        part.type === 'reasoning' ||
        (part.type === 'text' && part.text.trim().length === 0),
    )
  );
};

/**
 * Drops assistant messages with nothing in them. Providers reject an empty assistant turn
 * when it is sent back as history (Anthropic: "all messages must have non-empty content"),
 * so one left in would fail the request it is sent with.
 */
export const withoutEmptyAssistantMessages = (messages: ModelMessage[]): ModelMessage[] =>
  messages.some(isEmptyAssistantMessage) ? messages.filter((message) => !isEmptyAssistantMessage(message)) : messages;
