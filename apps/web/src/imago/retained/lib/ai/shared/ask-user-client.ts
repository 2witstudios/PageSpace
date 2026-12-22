import type { UIMessage } from 'ai';
import { isPausingToolPartType } from '@/imago/retained/lib/ai/tools/pausing-tools';

/**
 * sendAutomaticallyWhen predicate: auto-resubmit ONLY once every ask_user
 * question on the last assistant message has been answered.
 *
 * Deliberately NOT the stock `lastAssistantMessageIsCompleteWithToolCalls` —
 * every PageSpace turn ends with the executed `finish` tool (which has an
 * `execute` and so is always "complete"), so that helper would auto-resubmit
 * after every normal turn and loop forever. Scoping the check to ask_user
 * parts specifically avoids that.
 */
export function askUserAnswersComplete({ messages }: { messages: UIMessage[] }): boolean {
  const last = messages[messages.length - 1];
  if (!last || last.role !== 'assistant' || !last.parts) return false;

  // Every PAUSING tool part (ask_user, request_env_approval) must be answered before the turn resumes.
  const askParts = last.parts.filter((part) => isPausingToolPartType(part.type));
  if (askParts.length === 0) return false;

  return askParts.every((part) => {
    const state = (part as { state?: string }).state;
    return state === 'output-available' || state === 'output-error';
  });
}

export interface ClientAskUserResult {
  toolCallId: string;
  output: unknown;
}

/**
 * The answers on an assistant message's PAUSING parts (ask_user, env approval) that the client
 * answered locally: each `output-available` part with an output. One rule for both sides — the
 * client's `tool_answer` turn builder and the server's legacy last-message resume — so "what
 * counts as an answer" cannot drift. Everything but toolCallId/output is discarded; the server
 * re-derives the rest from the persisted assistant row.
 */
export function extractClientAskUserResults(message: UIMessage | undefined): ClientAskUserResult[] {
  if (!message || message.role !== 'assistant' || !message.parts) return [];
  const results: ClientAskUserResult[] = [];
  for (const part of message.parts) {
    if (!isPausingToolPartType(part.type)) continue;
    const { toolCallId, state, output } = part as { toolCallId?: unknown; state?: unknown; output?: unknown };
    if (typeof toolCallId === 'string' && state === 'output-available' && output !== undefined) {
      results.push({ toolCallId, output });
    }
  }
  return results;
}
