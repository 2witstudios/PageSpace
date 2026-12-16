import type { UIMessage } from 'ai';
import { synthesizeAssistantMessage } from '@/lib/ai/streams/synthesizeAssistantMessage';
import {
  extractMessageContent,
  extractToolCalls,
  extractToolResults,
} from '@/lib/ai/core/message-utils';
import type { UIMessagePart } from '@/lib/ai/core/stream-channel-registry';
import { capToolPartOutputs } from '@/lib/ai/core/persisted-tool-output';

export interface AssistantPersistencePayload {
  content: string;
  toolCalls: ReturnType<typeof extractToolCalls> | undefined;
  toolResults: ReturnType<typeof extractToolResults> | undefined;
  uiMessage: UIMessage;
}

/**
 * Builds the persistence payload for an assistant message from its accumulated
 * stream parts. Used by both the execute-end durable path and the onFinish
 * path so neither can silently diverge in its DB representation.
 *
 * Tool outputs are capped per result (PERSISTED_TOOL_OUTPUT_MAX_CHARS) in the
 * uiMessage parts as well as in toolResults, so the emitted message and the
 * stored row carry the same, bounded outputs.
 */
export function buildAssistantPersistencePayload(
  messageId: string,
  parts: UIMessagePart[],
): AssistantPersistencePayload {
  const uiMessage = capToolPartOutputs(synthesizeAssistantMessage(messageId, parts));
  const content = extractMessageContent(uiMessage);
  const rawToolCalls = extractToolCalls(uiMessage);
  const rawToolResults = extractToolResults(uiMessage);
  return {
    content,
    toolCalls: rawToolCalls.length > 0 ? rawToolCalls : undefined,
    toolResults: rawToolResults.length > 0 ? rawToolResults : undefined,
    uiMessage,
  };
}

/**
 * One entry of a `generateText` step's `content`, structurally: only the
 * fields persistence reads. Structural rather than the SDK's `ContentPart`
 * so a test can hand in plain objects and a part kind added upstream is
 * ignored instead of failing to compile here.
 */
interface StepContentPart {
  type: string;
  text?: string;
  toolCallId?: string;
  toolName?: string;
  input?: unknown;
  output?: unknown;
  error?: unknown;
}

export interface StepLike {
  content?: ReadonlyArray<StepContentPart>;
}

function errorTextOf(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === 'string') return error;
  try {
    return JSON.stringify(error) ?? String(error);
  } catch {
    return String(error);
  }
}

/**
 * The same payload as {@link buildAssistantPersistencePayload}, for runs that
 * call `generateText` instead of streaming (workflows and scheduled triggers,
 * agent consultations, ask_agent). Those paths used to persist only the joined
 * text, so a run's tool calls existed nowhere after it ended: `conversations.read`
 * returned a transcript that looked like the agent did nothing. Converting the
 * steps into the stream's own part shape means every reader (UI, SDK, CLI,
 * MCP, the next turn's history) sees what the run actually did, in order.
 *
 * Reasoning, sources and files are not persisted, matching the streaming path.
 */
export function buildAssistantPersistencePayloadFromSteps(
  messageId: string,
  steps: ReadonlyArray<StepLike> | undefined,
): AssistantPersistencePayload {
  const parts: UIMessagePart[] = [];
  const toolPartIndex = new Map<string, number>();

  for (const step of steps ?? []) {
    for (const item of step.content ?? []) {
      if (item.type === 'text') {
        if (item.text) parts.push({ type: 'text', text: item.text });
        continue;
      }
      if (!item.toolCallId || !item.toolName) continue;
      const existing = toolPartIndex.get(item.toolCallId);
      const base = existing === undefined
        ? { type: `tool-${item.toolName}`, toolCallId: item.toolCallId, toolName: item.toolName, input: item.input ?? {} }
        : (parts[existing] as Record<string, unknown>);

      let next: Record<string, unknown> | null = null;
      if (item.type === 'tool-call') next = { ...base, state: 'input-available' };
      else if (item.type === 'tool-result') next = { ...base, state: 'output-available', output: item.output };
      else if (item.type === 'tool-error') next = { ...base, state: 'output-error', errorText: errorTextOf(item.error) };
      if (!next) continue;

      if (existing === undefined) {
        toolPartIndex.set(item.toolCallId, parts.length);
        parts.push(next as UIMessagePart);
      } else {
        parts[existing] = next as UIMessagePart;
      }
    }
  }

  return buildAssistantPersistencePayload(messageId, parts);
}
