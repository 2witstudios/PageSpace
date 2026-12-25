import type {
  FinishReason,
  LanguageModelUsage,
  ModelMessage,
  StreamTextResult,
  ToolSet,
  UIMessageChunk,
  UIMessageStreamWriter,
} from 'ai';
import type { ProviderMetadataCarrier } from '@pagespace/lib/monitoring/ai-monitoring';
import { classifyAttempt, isContentChunk } from './agent-finish-classifier';
import { contextOverflowLimitTokens, isContextOverflowError } from './context-overflow-error';
import { overflowRecoveryBudget, trimModelMessagesToBudget } from './context-overflow-trim';
import { withoutEmptyAssistantMessages } from './empty-assistant-messages';
import { needsFinalReply, stepHasReplyText, stoppedEarly, withEveryToolCallAnswered, type ReplyStep } from './final-reply';
import { pipeUIMessageStreamStrippingStart } from './stream-pipe-utils';
import { createThinkingGuard, type ThinkingGuard } from './thinking-guard';
import { TURN_ERROR_PART_TYPE, turnErrorMessage, type StoppedEarlyReason, type TurnErrorData } from '@/lib/ai/shared/turn-error';

/**
 * Hard cap on agent tool-loop steps per attempt. This single value carries a
 * cross-module invariant: it MUST be both the `stepCountIs(...)` argument in each
 * route's `stopWhen` AND the `maxSteps` passed to `runAgentWithRetry`, because the
 * classifier distinguishes a step-budget terminal from other tool-calls finishes by
 * comparing the step count to it. Keep it here, imported by every consumer, so the
 * three never drift. (A call that continues a run after a context overflow passes its
 * remaining share as `AgentCallOptions.maxSteps`; routes use that in its place.)
 */
export const AGENT_MAX_STEPS = 100;

/**
 * Per-call overrides the shell asks `buildStreamText` to apply. Routes spread them into
 * `agentLoopPrepareStep`, which is what makes each one hold for every step of the call.
 */
export interface AgentCallOptions {
  /** The forced final-reply call: the model can only answer in text (see final-reply.ts). */
  toolChoice?: 'none';
  /**
   * The call after a context overflow (CHAT-7): every step's messages are cut to this many
   * tokens, so a recovered run that keeps working cannot grow back over the window.
   */
  contextBudgetTokens?: number;
  /**
   * The step cap for a call that continues a run which already took steps (a recovery after a
   * mid-run overflow), so the turn as a whole stays within AGENT_MAX_STEPS. Routes use it in
   * `stepCountIs(...)` in place of AGENT_MAX_STEPS when set.
   */
  maxSteps?: number;
  /** The closing call of a turn cut short (#3317): the model is told why it must wrap up. */
  stoppedEarly?: StoppedEarlyReason;
  /** The closing call only: how often `streamText` may retry it, in place of the route's own count. */
  maxRetries?: number;
  /**
   * The closing call only: the run's abort signal joined with the shell's stall timeout. Routes
   * use it in place of their own, and must not take a timeout for a user stop in `onAbort`.
   */
  abortSignal?: AbortSignal;
  /**
   * Set on every call: the turn's one guard for signed thinking (thinking-guard.ts). A retry or a
   * continuation must know what the calls before it were sent.
   */
  thinkingGuard?: ThinkingGuard;
}

/**
 * How long a closing call may go without a chunk, retries included, and how often it is retried.
 * The work is done by then and the person is waiting: in a provider outage they should see why the
 * turn stopped within about a minute, not after the routes' 20 retries. Measured between chunks, so
 * a slow summary that is still being written is not cut off.
 */
const CLOSING_CALL_STALL_MS = 45_000;
const CLOSING_CALL_MAX_RETRIES = 2;

/**
 * What the shell needs to recover from a context overflow (CHAT-7). Without it an overflow is
 * still recognised, and reported as such, but never retried — the same prompt would only be
 * refused again.
 */
export interface ContextOverflowRecovery {
  /** The model's context window, in tokens (getContextWindowSize). */
  contextWindowTokens: number;
  /** System prompt and tool definitions, in tokens: sent with every call and never cut. */
  overheadTokens: number;
  /**
   * Called once, on the first overflow, before the retry — the route schedules a compaction of
   * the conversation here, so the next turn starts from a summary instead of hitting it again.
   * `reportedLimitTokens` is the limit the provider stated, when it stated one. Returns whether a
   * compaction actually started (a single long turn has nothing earlier to summarise), which
   * decides whether the failure notice may tell the person to try again after it compacts.
   */
  onOverflow?: (info: { reportedLimitTokens?: number }) => boolean | void;
}

/** Minimal shape of a `streamText` result the retry shell consumes. */
export type AgentStreamResult = Pick<
  StreamTextResult<ToolSet, never>,
  'toUIMessageStream' | 'finishReason' | 'response' | 'steps' | 'totalUsage'
>;

interface Logger {
  info: (msg: string, meta?: Record<string, unknown>) => void;
  warn: (msg: string, meta?: Record<string, unknown>) => void;
}

export interface RunAgentWithRetryParams {
  writer: UIMessageStreamWriter;
  abortSignal: AbortSignal;
  /** Conversation history the first attempt runs on (ModelMessage[]). */
  baseMessages: ModelMessage[];
  /**
   * Factory that builds a `streamText` call for the given messages. The caller owns
   * all route-specific config (model, system, tools, experimental_context, onChunk →
   * multicast, onAbort, maxRetries). The shell only swaps `messages` per attempt.
   */
  buildStreamText: (messages: ModelMessage[], callOptions?: AgentCallOptions) => AgentStreamResult;
  /**
   * The rewrite `buildStreamText` applies to the messages before the provider sees
   * them (e.g. appending the volatile turn context). Used to price the prompt of a
   * step interrupted by an abort; defaults to the messages as given.
   */
  toSentMessages?: (messages: ModelMessage[]) => ModelMessage[];
  /** The finish-tool name (FINISH_TOOL_NAME). */
  finishToolName: string;
  /** Execute-less tools that pause the turn awaiting user input (e.g. ask_user). */
  pauseToolNames?: string[];
  /** The `stepCountIs(...)` cap configured on the loop (must match the route). */
  maxSteps: number;
  /** Max transparent retries after the first attempt. Default 2 (conservative). */
  maxRetries?: number;
  /** `Date.now()` at request start, for the wall-clock budget. */
  startTimeMs: number;
  /**
   * Stop retrying once elapsed exceeds this (keeps us under the 300s function cap).
   * If you change this default (or any route's `maxDuration`), also check
   * `SANDBOX_MAX_TIMEOUT_MS` (packages/lib/src/services/sandbox/execution-policy.ts)
   * — its cap is sized to leave headroom under this budget for a single bash call.
   */
  maxDurationMs?: number;
  /** Backoff before retry attempt N (0-indexed). Default 0.5s then 1.5s. Injectable for tests. */
  backoffMs?: (attempt: number) => number;
  /** Overrides CLOSING_CALL_STALL_MS. Injectable for tests. */
  closingStallMs?: number;
  logger: Logger;
  /** Context-overflow recovery (CHAT-7); see ContextOverflowRecovery. */
  contextOverflow?: ContextOverflowRecovery;
}

/**
 * What the retry shell saw of the step that was still streaming when the run was
 * aborted (user Stop or the credit ceiling). ai@6 reports no usage for that step:
 * `steps`/`totalUsage` only cover finished steps, and a stop during the only step
 * rejects both — so without this the interrupted step settles at $0 although the
 * provider already read its prompt and produced its output. Priced at settle by
 * `agentRunBillingFields` (agent-run-billing.ts).
 */
export interface AbortedStepEstimate {
  /** Text of the messages the aborted attempt sent (system prompt and tools excluded). */
  promptText: string;
  /**
   * Provider-reported input + visible output tokens of the aborted attempt's last
   * FINISHED step. The interrupted step re-sends that context, so it is a floor for its
   * prompt. Reasoning is left out: not every provider re-sends it as input. Absent when
   * no step finished before the abort.
   */
  priorStepContextTokens?: number;
  /**
   * The part of that context the provider serves from its prompt cache on the
   * interrupted step: what the prior step read from the cache plus what it wrote to it.
   * Billed at the cache-read rate.
   */
  priorStepCachedTokens?: number;
  /** Text, reasoning and tool input streamed for the interrupted step before the abort. */
  outputText: string;
}

export interface RunAgentWithRetryResult {
  /** Concatenation of every attempt's steps — feed to extractOpenRouterCostDollars. */
  accumulatedSteps: ProviderMetadataCarrier[];
  /** Summed usage across attempts. */
  accumulatedUsage: LanguageModelUsage | undefined;
  attempts: number;
  finalOutcome: 'clean' | 'terminal' | 'exhausted';
  terminalReason?: string;
  /**
   * Set when the loop ended without a reply to the user, cleanly or cut short, and the shell
   * ran one extra text-only call to get one. `replied` is whether that call wrote text.
   */
  finalReplyCall?: { replied: boolean };
  /** Set only when an abort landed while a step was still streaming. */
  abortedStep?: AbortedStepEstimate;
}

/**
 * Whether this generation was stopped (user Stop, credit gate, or any other abort signal)
 * rather than finishing on its own. Both chat routes' terminal-write call sites (execute-end,
 * onFinish) need this exact check to decide 'interrupted' vs 'complete' — pulled out here so
 * they read it once instead of re-deriving it, since it lives right next to `terminalReason`'s
 * only other producer. See Server Stream Durability epic PR 2.
 */
export function isRunAborted(params: {
  agentRun: Pick<RunAgentWithRetryResult, 'terminalReason'> | undefined;
  abortSignal: AbortSignal;
}): boolean {
  return params.agentRun?.terminalReason === 'aborted' || params.abortSignal.aborted;
}

export function createStreamErrorHandler(
  logger: Pick<Logger, 'warn'>,
  message: string,
  meta: Record<string, unknown>,
): (event: { error: unknown }) => void {
  return ({ error }) => {
    logger.warn(message, {
      ...meta,
      error: error instanceof Error ? error.message : error,
    });
  };
}

/**
 * Whether a run counts as a success in usage monitoring: anything but a give-up the person sees
 * as an error — retries exhausted, a provider failure after content, or a conversation that no
 * longer fits the model (CHAT-7). Cost settles either way; this only keeps failures visible in
 * the success-rate metrics. A missing run (pre-aborted) stays a success, as before.
 */
export function agentRunSucceeded(
  agentRun: Pick<RunAgentWithRetryResult, 'finalOutcome' | 'terminalReason'> | undefined,
): boolean {
  return (
    agentRun?.finalOutcome !== 'exhausted' &&
    agentRun?.terminalReason !== 'provider-error' &&
    agentRun?.terminalReason !== 'ambiguous' &&
    agentRun?.terminalReason !== 'context-overflow'
  );
}

const num = (a: number | undefined, b: number | undefined): number | undefined => {
  if (a === undefined && b === undefined) return undefined;
  return (a ?? 0) + (b ?? 0);
};

const mergeUsage = (
  acc: LanguageModelUsage | undefined,
  next: LanguageModelUsage | undefined,
): LanguageModelUsage | undefined => {
  if (!next) return acc;
  if (!acc) return next;
  return {
    inputTokens: num(acc.inputTokens, next.inputTokens),
    outputTokens: num(acc.outputTokens, next.outputTokens),
    totalTokens: num(acc.totalTokens, next.totalTokens),
    reasoningTokens: num(acc.reasoningTokens, next.reasoningTokens),
    cachedInputTokens: num(acc.cachedInputTokens, next.cachedInputTokens),
    // v6 added required token-detail breakdowns to LanguageModelUsage; sum them
    // field-wise so accumulated usage stays a valid LanguageModelUsage across attempts.
    inputTokenDetails: {
      noCacheTokens: num(acc.inputTokenDetails?.noCacheTokens, next.inputTokenDetails?.noCacheTokens),
      cacheReadTokens: num(acc.inputTokenDetails?.cacheReadTokens, next.inputTokenDetails?.cacheReadTokens),
      cacheWriteTokens: num(acc.inputTokenDetails?.cacheWriteTokens, next.inputTokenDetails?.cacheWriteTokens),
    },
    outputTokenDetails: {
      textTokens: num(acc.outputTokenDetails?.textTokens, next.outputTokenDetails?.textTokens),
      reasoningTokens: num(acc.outputTokenDetails?.reasoningTokens, next.outputTokenDetails?.reasoningTokens),
    },
  };
};

const hasTokenCounts = (usage: LanguageModelUsage | undefined): boolean =>
  usage?.inputTokens !== undefined || usage?.outputTokens !== undefined;

/**
 * The text a model reads from these messages. Image and file data are skipped: their
 * token cost is not proportional to their encoded length.
 */
const messagesText = (messages: ModelMessage[]): string => {
  const out: string[] = [];
  for (const message of messages) {
    if (typeof message.content === 'string') {
      out.push(message.content);
      continue;
    }
    for (const part of message.content) {
      if (part.type === 'text' || part.type === 'reasoning') out.push(part.text);
      else if (part.type === 'tool-call') out.push(JSON.stringify(part.input ?? null));
      else if (part.type === 'tool-result') out.push(JSON.stringify(part.output ?? null));
    }
  }
  return out.join('\n');
};

/**
 * Run the agent loop with conservative, server-side, in-request retries.
 *
 * The loop lives INSIDE createUIMessageStream's `execute`, so `onFinish` still fires
 * exactly once after this resolves — the one-hold / one-settle billing invariant is
 * preserved. Steps are accumulated across attempts so billing reflects the real
 * provider cost of every attempt (we were charged for those tokens) without
 * double-charging (a single trackUsage → single consumeCredits settles once).
 *
 * Emits a single message envelope (one `start`, one `finish`) regardless of attempt
 * count; per-attempt errors are suppressed and only a terminal give-up surfaces an
 * error part to the client.
 */
export async function runAgentWithRetry(
  params: RunAgentWithRetryParams,
): Promise<RunAgentWithRetryResult> {
  const {
    writer,
    abortSignal,
    baseMessages,
    buildStreamText,
    toSentMessages = (messages) => messages,
    finishToolName,
    pauseToolNames,
    maxSteps,
    maxRetries = 2,
    startTimeMs,
    maxDurationMs = 285_000,
    backoffMs = (attempt) => (attempt === 0 ? 500 : 1500),
    closingStallMs = CLOSING_CALL_STALL_MS,
    logger,
    contextOverflow,
  } = params;

  const safeWrite = (chunk: UIMessageChunk): void => {
    try {
      writer.write(chunk);
    } catch {
      // Client disconnected — keep going so onFinish/billing still run.
    }
  };

  const thinkingGuard = createThinkingGuard();
  const accumulatedSteps: ProviderMetadataCarrier[] = [];
  let accumulatedUsage: LanguageModelUsage | undefined;
  let attempts = 0;
  let finalOutcome: RunAgentWithRetryResult['finalOutcome'] = 'clean';
  let terminalReason: string | undefined;
  let abortedStep: AbortedStepEstimate | undefined;
  let finalReplyCall: RunAgentWithRetryResult['finalReplyCall'];
  // What the attempt that ended the loop produced, for the final-reply check after it.
  let endedSteps: ReadonlyArray<ReplyStep> = [];
  let endedResponseMessages: ModelMessage[] = [];
  // What each call runs on. Both change only after a context overflow: the messages become the
  // cut context (continuing from any finished steps), and the options carry its budget.
  let callMessages = baseMessages;
  let callOptions: AgentCallOptions | undefined;
  let overflowRecoveryUsed = false;
  let overflowCompactionStarted = false;

  // One envelope around all attempts; inner start/finish are suppressed below.
  safeWrite({ type: 'start' });

  /**
   * One model call: stream it into the shared envelope, add its steps and usage to the
   * running totals, and report what the caller needs to decide what happens next.
   */
  const runCall = async (messages: ModelMessage[], callOptions?: AgentCallOptions, stallMs?: number) => {
    // A closing call's own signal: aborted by the run's, or by the stall timer.
    const closing = new AbortController();
    const forwardAbort = (): void => closing.abort(abortSignal.reason);
    let stallTimer: ReturnType<typeof setTimeout> | undefined;
    const restartStallTimer = (): void => {
      if (stallMs === undefined) return;
      clearTimeout(stallTimer);
      // Named TimeoutError, which the SDK recognises as an abort and does not retry.
      stallTimer = setTimeout(
        () => closing.abort(new DOMException('The closing call stopped responding', 'TimeoutError')),
        stallMs,
      );
    };
    const gaveUp = (): boolean => closing.signal.aborted && !abortSignal.aborted;
    let caughtError: unknown;
    let streamError: unknown;
    let emittedContent = false;
    // Per-step content tracking: reset on every `start-step` so a transient failure
    // after earlier steps finished (e.g. an upstream 502 on the next step before it
    // streams anything) is distinguished from a drop mid-text/mid-tool.
    let lastStepEmittedContent = false;
    let errorAfterStepClosed = false;
    // Which step is streaming, and what it has produced so far — read only if an abort
    // lands mid-step (see AbortedStepEstimate).
    let stepOpen = false;
    let finishedStepChunks = 0;
    let inFlightOutput = '';
    const streamedToolInputs = new Set<string>();
    // buildStreamText is invoked INSIDE the try so a synchronous factory throw (bad
    // config) is caught and classified, not allowed to escape the single envelope.
    let aiResult: AgentStreamResult | undefined;
    try {
      if (stallMs !== undefined) {
        if (abortSignal.aborted) forwardAbort();
        abortSignal.addEventListener('abort', forwardAbort, { once: true });
      }
      restartStallTimer();
      aiResult = buildStreamText(messages, {
        ...callOptions,
        thinkingGuard,
        ...(stallMs === undefined ? {} : { abortSignal: closing.signal }),
      });
      await pipeUIMessageStreamStrippingStart(aiResult, writer, {
        suppressStart: true,
        suppressFinish: true,
        suppressError: true,
        suppressAbort: gaveUp,
        // Fires even if the stream then throws, so a mid-stream drop AFTER content is
        // correctly classified (no from-scratch retry → no duplication).
        onContent: () => {
          emittedContent = true;
        },
        // A provider refusing a step arrives only as the stream's `error` part, never a throw.
        // The last one is the error that ended the call.
        onStreamError: (error) => {
          streamError = error;
        },
        onChunk: (chunk) => {
          restartStallTimer();
          if (isContentChunk(chunk)) {
            lastStepEmittedContent = true;
          }
          switch (chunk.type) {
            case 'start-step':
              stepOpen = true;
              lastStepEmittedContent = false;
              errorAfterStepClosed = false;
              inFlightOutput = '';
              streamedToolInputs.clear();
              break;
            case 'finish-step':
              stepOpen = false;
              finishedStepChunks++;
              break;
            case 'error':
              if (!stepOpen && finishedStepChunks > 0) {
                errorAfterStepClosed = true;
              }
              break;
            case 'text-delta':
            case 'reasoning-delta':
              inFlightOutput += chunk.delta;
              break;
            case 'tool-input-delta':
              streamedToolInputs.add(chunk.toolCallId);
              inFlightOutput += chunk.inputTextDelta;
              break;
            case 'tool-input-available':
              // Providers that do not stream tool input deliver it whole here.
              if (!streamedToolInputs.has(chunk.toolCallId)) {
                inFlightOutput += JSON.stringify(chunk.input ?? null);
              }
              break;
          }
        },
      });
    } catch (error) {
      caughtError = error;
      if (!stepOpen && finishedStepChunks > 0) {
        errorAfterStepClosed = true;
      }
    } finally {
      clearTimeout(stallTimer);
      abortSignal.removeEventListener('abort', forwardAbort);
    }
    caughtError ??= streamError ?? (gaveUp() ? closing.signal.reason : undefined);
    const inFlightStepEmittedContent =
      !stepOpen && errorAfterStepClosed ? false : lastStepEmittedContent;

    // The stream may have errored mid-flight (or buildStreamText threw, leaving aiResult
    // undefined); default each field defensively so a failed attempt is classified.
    // v6: streamText result fields are PromiseLike (no `.catch`); wrap in
    // Promise.resolve() to recover full Promise semantics without changing behavior.
    const finishReason: FinishReason | undefined = aiResult
      ? await Promise.resolve(aiResult.finishReason).catch(() => undefined)
      : undefined;
    const responseMessages: ModelMessage[] = aiResult
      ? await Promise.resolve(aiResult.response).then((r) => r.messages).catch(() => [])
      : [];
    const stepResults = aiResult ? await Promise.resolve(aiResult.steps).catch(() => []) : [];
    const steps = stepResults as ProviderMetadataCarrier[];
    const usage = aiResult ? await Promise.resolve(aiResult.totalUsage).catch(() => undefined) : undefined;

    // An abort after a step finished resolves `totalUsage` with no token counts (ai@6
    // only fills it from the final `finish` part, which an aborted run never gets), yet
    // each finished step still carries its own usage — sum those instead.
    const stepsUsage = (): LanguageModelUsage | undefined =>
      steps.reduce<LanguageModelUsage | undefined>(
        (acc, step) => mergeUsage(acc, (step as { usage?: LanguageModelUsage }).usage),
        undefined,
      );
    const attemptUsage = abortSignal.aborted && !hasTokenCounts(usage) ? stepsUsage() : usage;

    accumulatedSteps.push(...steps);
    accumulatedUsage = mergeUsage(accumulatedUsage, attemptUsage);

    // The SDK records a step before its `finish-step` chunk reaches us, so an abort
    // landing in between leaves the step "open" here while `steps` already bills it
    // from provider usage. Estimate only a step the SDK has not recorded.
    if (abortSignal.aborted && stepOpen && steps.length <= finishedStepChunks) {
      const prior = (steps.at(-1) as { usage?: LanguageModelUsage } | undefined)?.usage;
      const priorReasoning = prior?.outputTokenDetails?.reasoningTokens ?? prior?.reasoningTokens ?? 0;
      abortedStep = {
        promptText: messagesText(toSentMessages(messages)),
        ...(prior && hasTokenCounts(prior)
          ? {
              priorStepContextTokens:
                (prior.inputTokens ?? 0) + Math.max((prior.outputTokens ?? 0) - priorReasoning, 0),
              priorStepCachedTokens:
                (prior.inputTokenDetails?.cacheReadTokens ?? prior.cachedInputTokens ?? 0) +
                (prior.inputTokenDetails?.cacheWriteTokens ?? 0),
            }
          : {}),
        outputText: inFlightOutput,
      };
    }

    return { finishReason, caughtError, responseMessages, stepResults, emittedContent, inFlightStepEmittedContent };
  };

  /**
   * The one context-overflow recovery a turn gets (CHAT-7): cut `resumeFrom` to the recovery
   * budget, schedule compaction, and hand back what the next call runs on — or null when the
   * recovery is already spent, not configured, or out of time, and the overflow stands.
   */
  const startOverflowRecovery = (
    error: unknown,
    resumeFrom: ModelMessage[],
    context: Record<string, unknown>,
  ): { messages: ModelMessage[]; budget: number } | null => {
    const elapsed = Date.now() - startTimeMs;
    if (overflowRecoveryUsed || !contextOverflow || elapsed >= maxDurationMs) {
      logger.warn('runAgentWithRetry: context overflow, not recoverable', {
        ...context,
        recoveryUsed: overflowRecoveryUsed,
        recoveryConfigured: contextOverflow !== undefined,
        elapsedMs: elapsed,
      });
      return null;
    }
    overflowRecoveryUsed = true;
    const reportedLimitTokens = contextOverflowLimitTokens(error);
    const budget = overflowRecoveryBudget({ ...contextOverflow, reportedLimitTokens });
    const messages = trimModelMessagesToBudget(resumeFrom, budget);
    logger.info('runAgentWithRetry: context overflow, retrying once on a cut context', {
      ...context,
      budgetTokens: budget,
      reportedLimitTokens,
      messagesBefore: resumeFrom.length,
      messagesAfter: messages.length,
    });
    // Compaction now, not after the response: the person's next turn should not hit this again.
    try {
      overflowCompactionStarted = contextOverflow.onOverflow?.({ reportedLimitTokens }) === true;
    } catch (scheduleError) {
      logger.warn('runAgentWithRetry: scheduling compaction after an overflow failed', {
        error: scheduleError instanceof Error ? scheduleError.message : String(scheduleError),
      });
    }
    return { messages, budget };
  };

  // `retry` counts the ordinary transparent retries only: the one context-overflow recovery
  // call does not spend them, so a transient error on the cut context is still retried.
  let retry = 0;
  for (;;) {
    attempts++;
    const currentMaxSteps = callOptions?.maxSteps ?? maxSteps;
    const {
      finishReason,
      caughtError,
      responseMessages,
      stepResults,
      emittedContent,
      inFlightStepEmittedContent,
    } = await runCall(callMessages, callOptions);

    // A step that called tools has not finished the turn, whatever the provider labels it: some
    // say `stop`. Under the cap only `stop` is corrected, since it alone would pass for a finished
    // turn; at the cap every label is, because the cap is what ended the loop (#3317). An error
    // stays an error, and a call the provider ran itself never asks the loop for another step.
    const lastStep: Partial<ReplyStep> | undefined = stepResults.at(-1);
    const haltedOnToolCalls =
      (lastStep?.toolCalls?.some((toolCall) => !toolCall.providerExecuted) ?? false) &&
      (finishReason === 'stop' || (stepResults.length >= currentMaxSteps && finishReason !== undefined && finishReason !== 'error'));

    const outcome = classifyAttempt({
      finishReason: haltedOnToolCalls ? 'tool-calls' : finishReason,
      caughtError,
      responseMessages,
      stepCount: stepResults.length,
      maxSteps: currentMaxSteps,
      finishToolName,
      pauseToolNames,
      aborted: abortSignal.aborted,
      emittedContent,
      inFlightStepEmittedContent,
    });

    endedSteps = stepResults;
    endedResponseMessages = responseMessages;
    if (outcome.kind === 'clean') {
      finalOutcome = 'clean';
      break;
    }
    if (outcome.kind === 'terminal') {
      finalOutcome = 'terminal';
      terminalReason = outcome.reason;
      break;
    }

    if (outcome.kind === 'context-overflow') {
      // The transcript outgrew the model's window (CHAT-7). The same prompt would be refused
      // again, so cut it — once — and carry on: from the original context when nothing had
      // streamed, or from the steps that finished when a later step was refused, so the work
      // already done (and already on the wire) is neither lost nor run twice.
      const recovery = startOverflowRecovery(
        caughtError,
        emittedContent ? [...callMessages, ...withoutEmptyAssistantMessages(responseMessages)] : callMessages,
        { afterContent: emittedContent, finishedSteps: stepResults.length },
      );
      if (!recovery) {
        finalOutcome = 'terminal';
        terminalReason = 'context-overflow';
        break;
      }
      callMessages = recovery.messages;
      // A continuation runs only the steps the turn has left (the refused step never ran).
      callOptions = {
        ...callOptions,
        contextBudgetTokens: recovery.budget,
        ...(emittedContent ? { maxSteps: Math.max(1, currentMaxSteps - stepResults.length) } : {}),
      };
      continue;
    }

    // outcome.kind === 'retry' | 'continue'
    if (abortSignal.aborted) {
      finalOutcome = 'terminal';
      terminalReason = 'aborted';
      break;
    }
    if (retry >= maxRetries) {
      finalOutcome = 'exhausted';
      terminalReason = outcome.reason;
      break;
    }
    const elapsed = Date.now() - startTimeMs;
    if (elapsed >= maxDurationMs) {
      finalOutcome = 'exhausted';
      terminalReason = 'time-budget';
      logger.warn('runAgentWithRetry: wall-clock budget exhausted, not retrying', { elapsed });
      break;
    }

    if (outcome.kind === 'continue') {
      // Earlier steps completed and streamed; advance the transcript past them and
      // spend only the remaining step budget so completed tool calls are never re-run.
      callMessages = [...callMessages, ...withoutEmptyAssistantMessages(responseMessages)];
      callOptions = {
        ...callOptions,
        maxSteps: Math.max(1, currentMaxSteps - stepResults.length),
      };
    }

    logger.info(
      outcome.kind === 'continue'
        ? 'runAgentWithRetry: continuing agent loop from completed steps'
        : 'runAgentWithRetry: retrying agent loop',
      {
        attempt: retry + 1,
        reason: outcome.reason,
        ...(outcome.kind === 'continue' ? { finishedSteps: stepResults.length } : {}),
        elapsedMs: elapsed,
      },
    );

    // Abort-aware backoff: resolve immediately if the user stops mid-wait, so we don't
    // keep the request alive for the full delay after a cancellation.
    const delayMs = backoffMs(retry);
    retry++;
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        abortSignal.removeEventListener('abort', onAbort);
        resolve();
      }, delayMs);
      const onAbort = () => {
        clearTimeout(timer);
        resolve();
      };
      abortSignal.addEventListener('abort', onAbort, { once: true });
    });
    if (abortSignal.aborted) {
      finalOutcome = 'terminal';
      terminalReason = 'aborted';
      break;
    }
  }

  // The loop left the user without a reply. Either it ended cleanly but its last step wrote
  // nothing they can read — an empty `stop` after tool results, or a provider that ignored the
  // forced reply step after a silent finish (see final-reply.ts) — or it was cut short, at the
  // step cap or on tool calls it could not carry on from (#3317). Ask once more, text only,
  // continuing from where the loop stopped so the reply lands in the same message — on the cut
  // context, with its budget, when the run recovered from an overflow.
  //
  // Not held to `maxDurationMs`: that clock decides whether to start working again, and the
  // long turns it would exclude are the very ones that reach the step cap.
  const cutShort = finalOutcome === 'terminal' ? stoppedEarly(terminalReason, endedSteps) : undefined;
  if (!abortSignal.aborted && (cutShort || (finalOutcome === 'clean' && needsFinalReply(endedSteps)))) {
    logger.info('runAgentWithRetry: loop ended without a reply, requesting a text-only final reply', {
      steps: endedSteps.length,
      ...(cutShort ? { stoppedEarly: cutShort } : {}),
    });
    const replyMessages = withEveryToolCallAnswered([
      ...callMessages,
      ...withoutEmptyAssistantMessages(endedResponseMessages),
    ]);
    const replyOptions: AgentCallOptions = {
      ...callOptions,
      toolChoice: 'none',
      // One step: a provider that calls tools regardless must not get another full budget.
      maxSteps: 1,
      maxRetries: CLOSING_CALL_MAX_RETRIES,
      ...(cutShort ? { stoppedEarly: cutShort } : {}),
    };
    let replyCall = await runCall(replyMessages, replyOptions, closingStallMs);
    // The reply call re-sends the loop's tool results and can itself outgrow the window. If it
    // was refused before writing anything, it gets the turn's one recovery like any other call.
    if (!abortSignal.aborted && !replyCall.emittedContent && isContextOverflowError(replyCall.caughtError)) {
      const recovery = startOverflowRecovery(replyCall.caughtError, replyMessages, { finalReply: true });
      if (recovery) {
        replyCall = await runCall(recovery.messages, { ...replyOptions, contextBudgetTokens: recovery.budget }, closingStallMs);
      }
    }
    const replied = replyCall.stepResults.some(stepHasReplyText);
    finalReplyCall = { replied };
    if (abortSignal.aborted) {
      finalOutcome = 'terminal';
      terminalReason = 'aborted';
    } else if (cutShort) {
      // Whatever became of the summary, the stop itself is what the person needs to know and
      // can act on: the reason stands, and its marker is written below.
      if (!replied) {
        logger.warn('runAgentWithRetry: turn cut short and its closing call wrote nothing', {
          stoppedEarly: cutShort,
          finishReason: replyCall.finishReason,
          error: replyCall.caughtError instanceof Error ? replyCall.caughtError.message : undefined,
        });
      }
    } else if (replyCall.caughtError !== undefined || replyCall.finishReason === 'error') {
      // The loop's own work is already on the wire, so this is the after-content case:
      // no retry, and the error surfaces below instead of a finish with no reply.
      finalOutcome = 'terminal';
      terminalReason = isContextOverflowError(replyCall.caughtError) ? 'context-overflow' : 'provider-error';
      logger.warn('runAgentWithRetry: final-reply call failed', {
        replied,
        terminalReason,
        error: replyCall.caughtError instanceof Error ? replyCall.caughtError.message : undefined,
      });
    } else if (!replied) {
      logger.warn('runAgentWithRetry: agent turn ended without a reply to the user', {
        finishReason: replyCall.finishReason,
      });
    }
  }

  if (terminalReason === 'context-overflow') {
    // Specific and actionable, and in the reply itself: the part is persisted with the
    // message and rendered from its code (see turn-error.ts), unlike the error frame.
    const data: TurnErrorData = { code: 'context-overflow', compacting: overflowCompactionStarted };
    safeWrite({ type: TURN_ERROR_PART_TYPE, data });
    safeWrite({ type: 'error', errorText: turnErrorMessage(data) });
  } else if (
    finalOutcome === 'exhausted' ||
    terminalReason === 'provider-error' ||
    terminalReason === 'ambiguous'
  ) {
    // Persist the turn error in the message itself (so reloads and other tabs see why the
    // turn stopped instead of a silent string of tool calls) AND emit the stream error
    // frame for live toast feedback. NOT for deliberate content-bearing stops (length /
    // content-filter / awaiting-user-input) nor user aborts; a turn cut short gets its own
    // marker below, without an error frame.
    const data: TurnErrorData = { code: 'provider-error' };
    safeWrite({ type: TURN_ERROR_PART_TYPE, data });
    safeWrite({ type: 'error', errorText: turnErrorMessage(data) });
  } else if (finalOutcome === 'clean' && finalReplyCall?.replied === false) {
    // Even the forced text-only reply call wrote nothing — persist a visible notice so
    // the user is never left staring at an unexplained silent end after tool calls.
    const data: TurnErrorData = { code: 'empty-response' };
    safeWrite({ type: TURN_ERROR_PART_TYPE, data });
  } else if (cutShort && terminalReason === cutShort) {
    // After the summary: the client renders why the turn stopped, and offers to continue it.
    const data: TurnErrorData = { code: cutShort };
    safeWrite({ type: TURN_ERROR_PART_TYPE, data });
  }

  safeWrite({ type: 'finish' });

  return {
    accumulatedSteps,
    accumulatedUsage,
    attempts,
    finalOutcome,
    terminalReason,
    abortedStep,
    ...(finalReplyCall ? { finalReplyCall } : {}),
  };
}
