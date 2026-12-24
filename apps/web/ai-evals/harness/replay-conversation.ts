/**
 * Run a scenario's whole conversation: the first turn, then the person's scripted
 * side of it. Each turn is rendered again from the history so far, as production
 * does, so per-turn context sees what really happened.
 *
 * Two scripts, because the agent decides which one it needs:
 *   answers: used, in order, when a turn pauses on `ask_user`. The answer becomes the
 *            tool's result and the turn resumes. None left = the conversation ends
 *            there, unanswered, for the judge to see.
 *   replies: sent, in order, as new messages after a finished turn.
 *
 * With neither, this is exactly one turn.
 */

import type { UIMessage } from 'ai';
import type { ReplaySurface } from '../../src/lib/ai/evals/replay-surface';
import type { ReplayPart, ReplayTurnResult } from './replay-turn';

/** A scripted user message inside the transcript the judge reads. */
export const USER_PART_TYPE = 'user-text';

export interface ConversationScript {
  answers?: readonly string[];
  replies?: readonly string[];
}

const isPausedAsk = (part: ReplayPart): boolean => part.type === 'tool-ask_user' && part.state === undefined;

/** The `ask_user` output the client would send for one free-text answer to every question asked. */
function answerOutput(input: unknown, answer: string): unknown {
  const questions = (input as { questions?: Array<{ header?: string; question?: string }> } | null)?.questions ?? [];
  return { answers: questions.map((q) => ({ header: q.header ?? '', question: q.question ?? '', otherText: answer })) };
}

/** Parts as the database stores them: a call that never got a result would not convert back into model messages. */
const storable = (parts: readonly ReplayPart[]): UIMessage['parts'] =>
  parts.filter((p) => !p.type.startsWith('tool-') || p.state !== undefined) as unknown as UIMessage['parts'];

export async function runReplayConversation(input: {
  history: UIMessage[];
  script: ConversationScript;
  render: (history: UIMessage[]) => Promise<ReplaySurface>;
  runTurn: (surface: ReplaySurface) => Promise<ReplayTurnResult>;
}): Promise<ReplayTurnResult> {
  const answers = [...(input.script.answers ?? [])];
  const replies = [...(input.script.replies ?? [])];
  const history = [...input.history];
  let total: ReplayTurnResult | null = null;

  for (;;) {
    const turn = await input.runTurn(await input.render(history));
    total = total === null ? turn : {
      ...turn,
      parts: [...total.parts, ...turn.parts],
      usage: {
        inputTokens: total.usage.inputTokens + turn.usage.inputTokens,
        outputTokens: total.usage.outputTokens + turn.usage.outputTokens,
        cachedInputTokens: total.usage.cachedInputTokens + turn.usage.cachedInputTokens,
      },
      latencyMs: total.latencyMs + turn.latencyMs,
      steps: total.steps + turn.steps,
      ...((total.costDollars !== undefined || turn.costDollars !== undefined) && {
        costDollars: (total.costDollars ?? 0) + (turn.costDollars ?? 0),
      }),
    };
    if (turn.error) return total;

    const paused = turn.parts.find(isPausedAsk);
    const next = paused ? answers.shift() : replies.shift();
    if (next === undefined) return total;
    if (paused) {
      paused.state = 'output-available';
      paused.output = answerOutput(paused.input, next);
    }
    history.push({ id: `assistant-${history.length}`, role: 'assistant', parts: storable(turn.parts) });
    if (!paused) {
      history.push({ id: `user-${history.length}`, role: 'user', parts: [{ type: 'text', text: next }] });
      total.parts = [...total.parts, { type: USER_PART_TYPE, text: next }];
    }
  }
}
