/**
 * Guarantees an agent turn closes with a reply the user can read.
 *
 * Every tool loop ends when the model calls the `finish` tool. The finish tool is
 * hidden in the UI, so a model that calls tools and then `finish` without writing
 * any text (Gemini and OpenAI models do this routinely) ends the turn in silence.
 * Prompting alone does not prevent it, so the loop enforces it:
 *
 *   - `finishWithReply` stops on `finish` only when that same step also carries
 *     reply text. A text-less `finish` lets the SDK run one more step…
 *   - …which `forceReplyStep` runs with `toolChoice: 'none'`, so the model can only
 *     answer in text, and the loop then ends on its own (no tool calls to continue on).
 *   - `needsFinalReply` is the post-loop check the retry shell uses for the case a
 *     stop condition cannot see: a model that ends with an empty `stop`.
 *   - `stoppedEarly` is its counterpart for a loop that never got to finish (#3317): cut
 *     off at the step cap, or halted on tool calls it could not carry on from. The shell
 *     asks for a closing summary there too, telling the model why (`closingNote`), and
 *     `stepBudgetNote` warns it as the cap comes near.
 *
 * Pure and structural (no SDK runtime import) so every loop — streamText and
 * generateText alike — shares one definition and it can be unit-tested directly.
 */

import type { ModelMessage, ToolResultPart } from 'ai';
import { isStoppedEarlyReason, type StoppedEarlyReason } from '@/lib/ai/shared/turn-error';

/** The parts of an AI SDK `StepResult` these checks read. */
export interface ReplyStep {
  text: string;
  toolCalls: ReadonlyArray<{ toolName: string; providerExecuted?: boolean }>;
}

/** Whether the step produced text the user will see. */
export function stepHasReplyText(step: ReplyStep): boolean {
  return step.text.trim().length > 0;
}

/** Whether the step called the tool named `toolName`. */
export function stepCalledTool(step: ReplyStep, toolName: string): boolean {
  return step.toolCalls.some((call) => call.toolName === toolName);
}

/** A step that called finish but wrote nothing for the user. */
const isSilentFinish = (step: ReplyStep | undefined, finishToolName: string): boolean =>
  step !== undefined && stepCalledTool(step, finishToolName) && !stepHasReplyText(step);

/**
 * Stop condition replacing `hasToolCall(finish)`: stop on a finish call only when the
 * step also wrote a reply. A silent finish keeps the loop going for one forced reply
 * step (see forceReplyStep).
 *
 * Loop guard: a provider that ignores `toolChoice: 'none'` and calls finish silently
 * again is stopped on that second call rather than looping to the step cap; the retry
 * shell's needsFinalReply check then gets the last word.
 */
export function finishWithReply(
  finishToolName: string,
): (options: { steps: ReadonlyArray<ReplyStep> }) => boolean {
  return ({ steps }) => {
    const last = steps.at(-1);
    if (!last || !stepCalledTool(last, finishToolName)) return false;
    if (stepHasReplyText(last)) return true;
    return isSilentFinish(steps.at(-2), finishToolName);
  };
}

/**
 * The prepareStep addition that turns the step after a silent finish into a
 * text-only reply step. Merge it into a loop's prepareStep result.
 *
 * `toolChoice: 'none'` rather than `activeTools: []`: the history already holds tool
 * calls, and some providers (Anthropic) reject tool-call history when no tools are
 * declared.
 */
export function forceReplyStep(
  steps: ReadonlyArray<ReplyStep>,
  finishToolName: string,
): { toolChoice?: 'none' } {
  return isSilentFinish(steps.at(-1), finishToolName) ? { toolChoice: 'none' } : {};
}

/**
 * Whether a loop that ended cleanly left the user without a reply: its last step
 * wrote no text. Covers an empty `stop` after tool results, which no stop condition
 * sees because the SDK ends the loop itself when a step has no tool calls.
 */
export function needsFinalReply(steps: ReadonlyArray<ReplyStep>): boolean {
  const last = steps.at(-1);
  return last !== undefined && !stepHasReplyText(last);
}

/**
 * Why a terminal loop was cut short, or undefined when it was not. Text beside a tool call is
 * narration, so such a step still needs a closing reply; a last step of text alone is the reply
 * itself, whatever finish reason the provider put on it.
 */
export function stoppedEarly(
  terminalReason: string | undefined,
  steps: ReadonlyArray<ReplyStep>,
): StoppedEarlyReason | undefined {
  if (!isStoppedEarlyReason(terminalReason)) return undefined;
  const last = steps.at(-1);
  return last && last.toolCalls.length === 0 && stepHasReplyText(last) ? undefined : terminalReason;
}

/** What the closing call is told, so its text is a handover rather than another "let me check…". */
export function closingNote(reason: StoppedEarlyReason): string {
  const why =
    reason === 'step-budget'
      ? 'You have reached the step limit for this turn'
      : 'This turn stopped because a tool call could not be completed';
  return `[System notice, not from the user] ${why}, so no more tools can run now. Write the user a short closing message: what is done so far, what is not done, and the next steps. Do not claim anything the tool results do not show. The user can ask you to continue.`;
}

/** How many steps from the cap the agent starts being told how many it has left. */
const STEP_BUDGET_NOTE_WITHIN = 20;

/** The remaining step budget (this step included), or undefined while the cap is far off. */
export function stepBudgetNote(stepsTaken: number, maxSteps: number): string | undefined {
  const left = maxSteps - stepsTaken;
  if (left > STEP_BUDGET_NOTE_WITHIN || left < 1) return undefined;
  return `[System notice, not from the user] ${left} ${left === 1 ? 'step' : 'steps'} left in this turn, this one included. Leave work you cannot finish at a safe point, and keep the last step for your reply to the user.`;
}

/**
 * Whether the model's API or chat template refuses a user message straight after a tool result
 * ("Unexpected role 'user' after role 'tool'"), as Mistral's do.
 */
const refusesUserAfterTool = (modelId: string | undefined): boolean =>
  /mistral|mixtral|ministral|magistral|devstral|codestral/i.test(modelId ?? '');

/**
 * The messages with a notice for this one request at their end. It goes last, after the cache
 * breakpoint, because it changes from step to step: anywhere earlier it would break the cached
 * prefix of every later step.
 */
export function withTrailingNote(messages: ModelMessage[], note: string, modelId?: string): ModelMessage[] {
  const bridge: ModelMessage[] =
    messages.at(-1)?.role === 'tool' && refusesUserAfterTool(modelId)
      ? [{ role: 'assistant', content: 'Tool results received.' }]
      : [];
  return [...messages, ...bridge, { role: 'user', content: note }];
}

/**
 * Gives every tool call without a result an error result. A loop halted by a call nothing
 * answered leaves one behind, and a request that carries it is refused before it is sent.
 */
export function withEveryToolCallAnswered(messages: ModelMessage[]): ModelMessage[] {
  const answered = new Set<string>();
  for (const { content } of messages) {
    if (typeof content === 'string') continue;
    for (const part of content) if (part.type === 'tool-result') answered.add(part.toolCallId);
  }
  return messages.flatMap((message): ModelMessage[] => {
    if (message.role !== 'assistant' || typeof message.content === 'string') return [message];
    const missing = message.content.flatMap((part): ToolResultPart[] =>
      part.type === 'tool-call' && !part.providerExecuted && !answered.has(part.toolCallId)
        ? [{
            type: 'tool-result',
            toolCallId: part.toolCallId,
            toolName: part.toolName,
            output: { type: 'error-text', value: 'This call was not completed: the turn stopped first.' },
          }]
        : [],
    );
    return missing.length === 0 ? [message] : [message, { role: 'tool', content: missing }];
  });
}
