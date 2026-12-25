/**
 * Keeps signed thinking valid inside a turn whose earlier messages change (#3399).
 *
 * Newer Claude models sign each thinking block with everything sent before it (system, tools,
 * messages) and with the thinking block before it. A block sent back after any of that changed is
 * refused: 400 "The block is bound to a different conversation". Several things here change what
 * an earlier step was sent: the tool-payload cap as its window moves, the media budget, the cut
 * after a context overflow, and the step-budget note that differs on every step near the cap.
 *
 * The guard compares each request with the one before it. From the first message that differs, the
 * thinking written so far no longer matches its prefix, so it is left out of this request and every
 * later one. Thinking before that message, and thinking written afterwards, stays. Always removing
 * from the end of what was sent keeps the rest an unbroken run, which the check also requires.
 *
 * Only Claude is touched. Gemini refuses a function call whose thought signature is missing, and
 * OpenAI drops reasoning it cannot reuse without failing the request.
 *
 * https://platform.claude.com/docs/en/build-with-claude/preserved-thinking/prefix-checks
 */
import { createHash } from 'node:crypto';
import type { ModelMessage } from 'ai';

/** Claude models released before the prefix check. The set is closed, so newer models are guarded unlisted. */
const CLAUDE_BEFORE_PREFIX_CHECK = /claude-(?:\d|[a-z]+-[34](?!\d)|[a-z]+-5(?![.\d]|-\d))/i;

/** Whether the model refuses thinking whose earlier context changed. Takes native and OpenRouter ids. */
export const checksThinkingPrefix = (modelId: string): boolean =>
  /claude-/i.test(modelId) && !CLAUDE_BEFORE_PREFIX_CHECK.test(modelId);

type AssistantPart = Exclude<Extract<ModelMessage, { role: 'assistant' }>['content'], string>[number];

/** The OpenRouter provider also puts a step's reasoning on its tool calls, and reads it from there first. */
const openRouterReasoning = (part: AssistantPart): unknown =>
  part.type === 'tool-call' ? part.providerOptions?.openrouter?.reasoning_details : undefined;

/** The signed reasoning an assistant message carries, as a key that survives its payloads being capped. */
function reasoningKey(message: ModelMessage): string | undefined {
  if (message.role !== 'assistant' || typeof message.content === 'string') return undefined;
  const signed = message.content
    .map((part): unknown => (part.type === 'reasoning' ? (part.providerOptions ?? part.text) : openRouterReasoning(part)))
    .filter((reasoning) => reasoning !== undefined);
  return signed.length > 0 ? JSON.stringify(signed) : undefined;
}

function withoutReasoning(message: ModelMessage): ModelMessage {
  if (message.role !== 'assistant' || typeof message.content === 'string') return message;
  const content = message.content.flatMap((part): AssistantPart[] => {
    if (part.type === 'reasoning') return [];
    if (part.type !== 'tool-call' || openRouterReasoning(part) === undefined) return [part];
    const { reasoning_details: _reasoning, ...openrouter } = part.providerOptions?.openrouter ?? {};
    return [{ ...part, providerOptions: { ...part.providerOptions, openrouter } }];
  });
  return { ...message, content };
}

/** What the prefix check compares of a message: not its thinking, nor options such as cache breakpoints. */
function fingerprint(message: ModelMessage): string {
  const content =
    typeof message.content === 'string'
      ? message.content
      : (message.content as readonly { type: string }[])
          .filter((part) => part.type !== 'reasoning')
          .map((part) => ({ ...part, providerOptions: undefined }));
  return createHash('sha256').update(JSON.stringify([message.role, content])).digest('base64');
}

/** Returns the messages to send, given the messages about to be sent. */
export type ThinkingGuard = (messages: ModelMessage[], model?: string | { modelId: string }) => ModelMessage[];

/**
 * One guard per turn: it must see every request of the turn, in order, including those of a retry
 * or a continuation. Apply it last, to the messages exactly as they will be sent.
 */
export function createThinkingGuard(): ThinkingGuard {
  let lastSent: string[] = [];
  const invalid = new Set<string>();

  return (messages, model) => {
    const modelId = typeof model === 'string' ? model : model?.modelId;
    if (modelId === undefined || !checksThinkingPrefix(modelId)) return messages;

    const sending = messages.map(fingerprint);
    // On the first request nothing vouches for thinking already there, so it differs from message 0.
    const firstChange = lastSent.length === 0 ? 0 : lastSent.findIndex((print, i) => print !== sending[i]);
    lastSent = sending;

    const keys = messages.map(reasoningKey);
    if (firstChange !== -1) {
      keys.slice(firstChange).forEach((key) => key !== undefined && invalid.add(key));
    }
    if (!keys.some((key) => key !== undefined && invalid.has(key))) return messages;

    return messages.flatMap((message, i) => {
      const key = keys[i];
      if (key === undefined || !invalid.has(key)) return [message];
      const stripped = withoutReasoning(message);
      // A message that was only thinking would be left empty, which providers refuse.
      return stripped.content.length > 0 ? [stripped] : [];
    });
  };
}
