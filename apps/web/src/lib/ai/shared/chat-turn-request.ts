import type { UIMessage } from 'ai';
import { isPausingToolPartType } from '@/lib/ai/tools/pausing-tools';

/**
 * THE TURN A CHAT REQUEST NAMES — the client half of the turn contract (CHAT-1).
 *
 * A send used to POST every settled message in the store, though both chat routes are
 * database-first and only ever read the LAST one. A long, tool-heavy conversation therefore grew
 * past Next's 10MB middleware body cut, arrived truncated, and could never accept another
 * message. Now a request names the turn — the new message, the ask_user answers, or the message
 * to regenerate — and its size does not depend on how long the conversation is.
 *
 * The server's schema is `apps/web/src/lib/ai/chat-pipeline/turn-request.ts`; this is the shape
 * it accepts, written out here so client code never imports server modules.
 *
 * ── THE DEPLOY WINDOW ─────────────────────────────────────────────────────────────────────
 *
 * Each request also carries `messages: [<one message>]` — the element an OLD server pod reads
 * (its last-message rule), so a rolling deploy can route a new tab's POST to an old pod and still
 * work. A new server ignores it when `turn` is present. It is one message, so it does not grow
 * either; for an ask_user answer it is stripped to the answered pausing parts, because one
 * autonomous turn is ONE assistant row and can itself carry megabytes of tool output.
 */
export type ChatTurn =
  | { kind: 'user_message'; message: UIMessage }
  | { kind: 'tool_answer'; assistantMessageId: string; results: { toolCallId: string; output: unknown }[] }
  | { kind: 'regenerate'; userMessageId: string };

export interface ChatTurnRequest {
  turn: ChatTurn;
  /** Deploy-window compatibility: what an old server reads. Never more than one message. */
  messages: UIMessage[];
}

export const userMessageTurnRequest = (message: UIMessage): ChatTurnRequest => ({
  turn: { kind: 'user_message', message },
  messages: [message],
});

/**
 * Re-answer a user message. Names `userMessageId` when the caller knows it (Retry plans it from
 * the rendered list), otherwise the conversation's last user message. Null when there is no user
 * message to regenerate from.
 */
export const regenerateTurnRequest = (
  base: UIMessage[],
  userMessageId?: string,
): ChatTurnRequest | null => {
  const target = userMessageId
    ? base.find((message) => message.id === userMessageId && message.role === 'user')
    : [...base].reverse().find((message) => message.role === 'user');
  const id = userMessageId ?? target?.id;
  if (!id) return null;
  return { turn: { kind: 'regenerate', userMessageId: id }, messages: target ? [target] : [] };
};

/**
 * Resume a paused assistant message with its answered pausing parts (ask_user, env approval).
 * Takes the message AFTER the local answers were applied to it.
 */
export const toolAnswerTurnRequest = (answered: UIMessage): ChatTurnRequest => {
  const pausing = answered.parts.filter((part) => isPausingToolPartType(part.type));
  const results = pausing.flatMap((part) => {
    const { toolCallId, state, output } = part as { toolCallId?: unknown; state?: unknown; output?: unknown };
    return typeof toolCallId === 'string' && state === 'output-available' && output !== undefined
      ? [{ toolCallId, output }]
      : [];
  });
  return {
    turn: { kind: 'tool_answer', assistantMessageId: answered.id, results },
    messages: [{ id: answered.id, role: 'assistant', parts: pausing } as UIMessage],
  };
};
