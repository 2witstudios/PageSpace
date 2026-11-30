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
 *
 * Pure and structural (no SDK runtime import) so every loop — streamText and
 * generateText alike — shares one definition and it can be unit-tested directly.
 */

/** The parts of an AI SDK `StepResult` these checks read. */
export interface ReplyStep {
  text: string;
  toolCalls: ReadonlyArray<{ toolName: string }>;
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
