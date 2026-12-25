import { type FinishReason, type ModelMessage, type UIMessageChunk } from 'ai';
import { candidateErrors, isContextOverflowError } from './context-overflow-error';
import { withoutEmptyAssistantMessages } from './empty-assistant-messages';

// Envelope/framing chunk types that carry no assistant content. Everything else
// (text-*, tool-*, reasoning-*, file, source-*, data-*) is "content" — once any of it
// reaches the client it cannot be retracted, so the retry shell must not re-stream it.
const FRAMING_CHUNK_TYPES = new Set<string>([
  'start',
  'finish',
  'start-step',
  'finish-step',
  'error',
  'message-metadata',
  'abort',
]);

/** Whether a UIMessageChunk carries assistant content rather than envelope/step framing. */
export function isContentChunk(chunk: Pick<UIMessageChunk, 'type'>): boolean {
  return !FRAMING_CHUNK_TYPES.has(chunk.type);
}

/**
 * Pure decision core for the server-side agent retry loop.
 *
 * Given the outcome of a single `streamText` attempt, decide whether the agent
 * finished cleanly, should be retried, or hit a terminal state we must not retry.
 *
 * This module is intentionally IO-free and total over `FinishReason` so it can be
 * exhaustively unit-tested. The imperative retry shell (`run-agent-with-retry.ts`)
 * performs the streaming side effects and just asks this function what to do.
 */

export type RetryReason = 'provider-error' | 'ambiguous';
export type TerminalReason =
  | 'length'
  | 'content-filter'
  | 'step-budget'
  | 'tool-calls-no-finish'
  | 'awaiting-user-input'
  | 'aborted'
  | 'provider-error'
  | 'ambiguous'
  /** The transcript did not fit the model's context window, and cutting it did not help. */
  | 'context-overflow';

export type AttemptOutcome =
  | { kind: 'clean' }
  | { kind: 'retry'; reason: RetryReason }
  /**
   * Earlier steps completed and streamed (e.g. tool calls + results), and the next step
   * failed transiently BEFORE emitting any content to the client. Safe to append the
   * finished steps' messages and continue with the remaining step budget — zero duplicated
   * tool calls or text.
   */
  | { kind: 'continue'; reason: RetryReason }
  | { kind: 'terminal'; reason: TerminalReason }
  /**
   * The provider refused the prompt as longer than the model's context window (CHAT-7).
   * Neither a plain retry (the same prompt is refused the same way) nor a dead end: the
   * shell cuts the context and tries once more, before content or between steps alike.
   */
  | { kind: 'context-overflow' };

export interface ClassifyAttemptArgs {
  /** Resolved `streamText` finish reason; `undefined` if the attempt threw or the promise rejected. */
  finishReason: FinishReason | undefined;
  /**
   * Any error thrown while consuming the stream (provider disconnect, etc.), or the error the
   * stream reported in its `error` part — the only place a provider's refusal of a step shows up.
   */
  caughtError: unknown;
  /** `aiResult.response.messages` from this attempt (assistant + tool messages). */
  responseMessages: ModelMessage[];
  /** Number of steps the attempt ran (`aiResult.steps.length`). */
  stepCount: number;
  /** The `stepCountIs(...)` cap configured on the loop (e.g. 100). */
  maxSteps: number;
  /** The finish-tool name the model calls to signal completion (FINISH_TOOL_NAME). */
  finishToolName: string;
  /** Whether the user explicitly aborted (abortSignal fired). Never retry an abort. */
  aborted: boolean;
  /**
   * Client-side (execute-less) tools that deliberately pause the turn awaiting
   * user input (e.g. ask_user). A `tool-calls` finish that called one of these
   * is a clean pause, never a retry — a retry would re-ask the question.
   */
  pauseToolNames?: string[];
  /**
   * Whether this attempt already streamed visible content (text/tool/reasoning parts) to
   * the client. The UI message stream is append-only: a from-scratch retry would duplicate
   * whatever is already on the wire (and re-run any tool whose side effect already ran).
   */
  emittedContent: boolean;
  /**
   * Whether the step that failed/ended the attempt had already streamed visible content to
   * the client. Distinct from `emittedContent`: after earlier steps completed cleanly, a
   * transient failure at the start of the NEXT step has `emittedContent: true` but
   * `inFlightStepEmittedContent: false`, so the shell can continue from the completed steps
   * without duplicating work. Defaults to `emittedContent` when omitted.
   */
  inFlightStepEmittedContent?: boolean;
}

/**
 * Returns true if any assistant message in this attempt issued a tool call for
 * `finishToolName`. A finish-tool call is the model's explicit "I'm done" signal,
 * so a `tool-calls` finish that includes it is a clean termination.
 *
 * Handles parallel tool calls (finish alongside other calls) and trailing content.
 */
export function calledFinishTool(messages: ModelMessage[], finishToolName: string): boolean {
  for (const message of messages) {
    if (message.role !== 'assistant') continue;
    const content = message.content;
    if (typeof content === 'string') continue;
    for (const part of content) {
      if (part.type === 'tool-call' && part.toolName === finishToolName) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Whether a transient failure after earlier content is safe to continue from the
 * completed steps rather than giving up: the failing step itself emitted nothing,
 * completed step messages exist to resume from, and step budget remains.
 */
function canContinueFromCompletedSteps(args: ClassifyAttemptArgs): boolean {
  const stepEmitted = args.inFlightStepEmittedContent ?? args.emittedContent;
  return (
    args.emittedContent &&
    !stepEmitted &&
    args.stepCount > 0 &&
    args.stepCount < args.maxSteps &&
    withoutEmptyAssistantMessages(args.responseMessages).length > 0
  );
}

/**
 * The provider refused the request itself as invalid: sent again unchanged, it is refused again.
 * After SDK retries the refusal is inside a `RetryError`, whose last error comes first here. Once
 * OpenRouter has answered 200 it reports a failure inside the stream, with the status as `code`.
 */
const isInvalidRequest = (error: unknown): boolean =>
  candidateErrors(error)
    .map(({ statusCode, code }) => statusCode ?? code)
    .find((status) => typeof status === 'number') === 400;

/**
 * Classify a single agent attempt. See the table in the plan/README for the full
 * decision matrix. Key invariant from the AI SDK: a multi-step loop can only end
 * on a `tool-calls` step when `stopWhen` matched (finish tool or step cap) or the
 * stream errored/aborted — so a `tool-calls` finish that is neither the finish
 * tool nor a step-budget exhaustion was cut short and is worth retrying.
 */
export function classifyAttempt(args: ClassifyAttemptArgs): AttemptOutcome {
  // Abort is sacred — a user stop is never retried, regardless of finishReason.
  if (args.aborted) {
    return { kind: 'terminal', reason: 'aborted' };
  }

  // The prompt outgrew the window. Checked before the generic hard-failure branch: retrying
  // the same prompt is refused identically, and after content it is still recoverable — the
  // shell continues from the finished steps on a cut context instead of giving up.
  if (isContextOverflowError(args.caughtError)) {
    return { kind: 'context-overflow' };
  }

  // Hard failure: the stream threw, or the provider reported an error finish.
  // Before any content, retry from scratch. After earlier steps finished, if the
  // failing step itself emitted nothing, continue from the completed steps. Otherwise
  // partial output is already on the wire — give up without duplicating it.
  if (args.caughtError !== undefined || args.finishReason === 'error') {
    if (isInvalidRequest(args.caughtError)) {
      return { kind: 'terminal', reason: 'provider-error' };
    }
    if (!args.emittedContent) {
      return { kind: 'retry', reason: 'provider-error' };
    }
    return canContinueFromCompletedSteps(args)
      ? { kind: 'continue', reason: 'provider-error' }
      : { kind: 'terminal', reason: 'provider-error' };
  }

  switch (args.finishReason) {
    case 'stop':
      // Natural text termination — the model produced a final message and stopped.
      return { kind: 'clean' };

    case 'tool-calls': {
      if (calledFinishTool(args.responseMessages, args.finishToolName)) {
        return { kind: 'clean' };
      }
      // A pause tool (execute-less, awaiting user input) halts the loop with a
      // 'tool-calls' finish by design. Terminal so nothing retries and re-asks;
      // the distinct reason keeps observability from conflating it with a
      // broken tool-calls-no-finish turn.
      if (args.pauseToolNames?.some((name) => calledFinishTool(args.responseMessages, name))) {
        return { kind: 'terminal', reason: 'awaiting-user-input' };
      }
      // A multi-step loop with stopWhen [hasToolCall(finish), stepCountIs(N)] only
      // surfaces a top-level 'tool-calls' finish when stopWhen matched — i.e. the finish
      // tool was called (handled above) or the step cap was hit. The SDK auto-continues
      // every other tool step, so neither sub-case is retryable (more steps won't help).
      return {
        kind: 'terminal',
        reason: args.stepCount >= args.maxSteps ? 'step-budget' : 'tool-calls-no-finish',
      };
    }

    case 'length':
      // Output token cap — a retry truncates identically.
      return { kind: 'terminal', reason: 'length' };

    case 'content-filter':
      // Deterministic — a retry filters identically.
      return { kind: 'terminal', reason: 'content-filter' };

    case 'other':
    case undefined:
    default:
      // Ambiguous provider state. Retry from scratch before content, continue from
      // completed steps when the failing step itself emitted nothing, otherwise stop.
      if (!args.emittedContent) {
        return { kind: 'retry', reason: 'ambiguous' };
      }
      return canContinueFromCompletedSteps(args)
        ? { kind: 'continue', reason: 'ambiguous' }
        : { kind: 'terminal', reason: 'ambiguous' };
  }
}
