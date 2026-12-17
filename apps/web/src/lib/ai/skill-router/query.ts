/**
 * The router's query: the user's latest message plus up to three prior turns
 * (~1k tokens). Short follow-ups ("make it dark") only make sense with the turns
 * before them, so the history is part of what is embedded and decided on.
 *
 * Pure: same messages in, same query out.
 */

import type { UIMessage } from 'ai';

/** About 1k tokens at ~4 characters per token. */
export const ROUTER_QUERY_CHAR_BUDGET = 4_000;
const PRIOR_TURNS = 3;
/** Each prior turn is clipped so one long reply can't crowd out the others. */
const PRIOR_TURN_CHAR_LIMIT = 800;

export interface RouterQuery {
  /** The latest user message alone: what the decision model is asked about. */
  readonly current: string;
  /** Prior turns + the latest message: what is embedded for the shortlist. */
  readonly text: string;
}

function textOf(message: UIMessage): string {
  return message.parts
    .flatMap((part) => (part.type === 'text' ? [part.text] : []))
    .join('\n')
    .trim();
}

function clip(text: string, limit: number): string {
  return text.length <= limit ? text : text.slice(0, limit);
}

export function buildRouterQuery(messages: readonly UIMessage[]): RouterQuery | null {
  let lastUserIndex = -1;
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    if (messages[i].role === 'user') {
      lastUserIndex = i;
      break;
    }
  }
  if (lastUserIndex === -1) return null;

  const current = clip(textOf(messages[lastUserIndex]), ROUTER_QUERY_CHAR_BUDGET);
  if (!current) return null;

  const prior = messages
    .slice(0, lastUserIndex)
    .filter((message) => message.role === 'user' || message.role === 'assistant')
    .map((message) => ({ role: message.role, text: textOf(message) }))
    .filter((turn) => turn.text)
    .slice(-PRIOR_TURNS)
    .map((turn) => `${turn.role}: ${clip(turn.text.replace(/\s+/g, ' '), PRIOR_TURN_CHAR_LIMIT)}`);

  if (prior.length === 0) return { current, text: current };

  // The latest message always fits whole; history takes what's left, dropping
  // the oldest turns first.
  const currentLine = `user: ${current}`;
  let remaining = ROUTER_QUERY_CHAR_BUDGET - currentLine.length;
  const kept: string[] = [];
  for (let i = prior.length - 1; i >= 0 && remaining > 0; i -= 1) {
    const line = prior[i];
    if (line.length + 1 > remaining) break;
    kept.unshift(line);
    remaining -= line.length + 1;
  }
  if (kept.length === 0) return { current, text: current };
  return { current, text: [...kept, currentLine].join('\n') };
}
