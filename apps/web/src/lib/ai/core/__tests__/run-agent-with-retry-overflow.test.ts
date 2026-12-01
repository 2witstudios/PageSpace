import { describe, it, vi } from 'vitest';
import {
  APICallError,
  stepCountIs,
  streamText,
  tool,
  type ModelMessage,
  type ToolSet,
  type UIMessageChunk,
  type UIMessageStreamWriter,
} from 'ai';
import { MockLanguageModelV3, convertArrayToReadableStream } from 'ai/test';
import { z } from 'zod';
import { assert } from '@/test/riteway';

// agentLoopPrepareStep lives in the history seam, whose compaction step reaches the database;
// only the per-step function is exercised here.
vi.mock('@/lib/ai/core/compaction/prepare-context', () => ({ prepareConversationContext: vi.fn() }));

import { agentRunSucceeded, runAgentWithRetry, type AgentCallOptions, type AgentStreamResult } from '../run-agent-with-retry';
import { agentLoopPrepareStep } from '../context-assembly';
import { TURN_ERROR_PART_TYPE, turnErrorMessage } from '@/lib/ai/shared/turn-error';

/** The body Anthropic returns for a prompt over the window, as the SDK provider wraps it. */
const anthropicOverflow = (limitTokens = 200_000) =>
  new APICallError({
    message: `prompt is too long: ${limitTokens + 8310} tokens > ${limitTokens} maximum`,
    url: 'https://api.anthropic.com/v1/messages',
    requestBodyValues: {},
    statusCode: 400,
    responseBody: `{"type":"error","error":{"type":"invalid_request_error","message":"prompt is too long: ${limitTokens + 8310} tokens > ${limitTokens} maximum"}}`,
    isRetryable: false,
  });

const makeWriter = () => {
  const chunks: UIMessageChunk[] = [];
  const writer = { write: (c: UIMessageChunk) => chunks.push(c) } as unknown as UIMessageStreamWriter;
  return { writer, chunks };
};

const noopLogger = { info: () => {}, warn: () => {} };

const BIG = 'x'.repeat(8_000); // ~2,000 tokens

// ── Control flow, against scripted attempts ──────────────────────────────────

interface FakeAttempt {
  /** The error the stream reports in its `error` part (how streamText surfaces a refused step). */
  streamError?: unknown;
  /** Stream a step (tool call + result) before the error, as a mid-run refusal does. */
  contentBeforeError?: boolean;
  responseMessages?: ModelMessage[];
  finishReason?: 'stop' | 'other';
  /** The text of the attempt's step; '' makes a clean loop that still owes the user a reply. */
  stepText?: string;
}

const fakeResult = (a: FakeAttempt): AgentStreamResult =>
  ({
    toUIMessageStream: (options?: { onError?: (error: unknown) => string }) =>
      (async function* () {
        if (a.contentBeforeError || !a.streamError) {
          yield { type: 'start-step' } as UIMessageChunk;
          yield { type: 'text-delta', id: 't', delta: 'working' } as UIMessageChunk;
          yield { type: 'finish-step' } as UIMessageChunk;
        }
        if (a.streamError) {
          yield { type: 'error', errorText: options?.onError ? options.onError(a.streamError) : 'An error occurred.' } as UIMessageChunk;
        }
      })(),
    // A refused first step rejects finishReason (NoOutputGeneratedError); a refused later step resolves 'other'.
    finishReason: a.streamError && !a.contentBeforeError ? Promise.reject(new Error('No output generated')) : Promise.resolve(a.finishReason ?? 'stop'),
    response: Promise.resolve({ messages: a.responseMessages ?? [] }),
    steps: Promise.resolve(a.streamError && !a.contentBeforeError ? [] : [{ text: a.stepText ?? 'working', toolCalls: [] }]),
    totalUsage: Promise.resolve({ inputTokens: 10, outputTokens: 5, totalTokens: 15 }),
  }) as unknown as AgentStreamResult;

const runScripted = (
  attempts: FakeAttempt[],
  options: { baseMessages?: ModelMessage[]; recovery?: boolean; onOverflow?: (info: { reportedLimitTokens?: number }) => boolean | void } = {},
) => {
  const { writer, chunks } = makeWriter();
  const calls: Array<{ messages: ModelMessage[]; callOptions?: AgentCallOptions }> = [];
  let i = 0;
  return runAgentWithRetry({
    writer,
    abortSignal: new AbortController().signal,
    baseMessages: options.baseMessages ?? [{ role: 'user', content: 'hi' }],
    buildStreamText: (messages, callOptions) => {
      calls.push({ messages, callOptions });
      return fakeResult(attempts[Math.min(i++, attempts.length - 1)]);
    },
    finishToolName: 'finish',
    maxSteps: 100,
    startTimeMs: 0,
    maxDurationMs: Number.MAX_SAFE_INTEGER,
    backoffMs: () => 0,
    logger: noopLogger,
    ...(options.recovery === false
      ? {}
      : { contextOverflow: { contextWindowTokens: 20_000, overheadTokens: 1_000, onOverflow: options.onOverflow } }),
  }).then((result) => ({ result, chunks, calls }));
};

const longHistory: ModelMessage[] = [
  { role: 'user', content: 'first job' },
  ...[1, 2, 3, 4, 5, 6].flatMap((n): ModelMessage[] => [
    { role: 'assistant', content: [{ type: 'tool-call', toolCallId: `h${n}`, toolName: 'read_page', input: { pageId: `p${n}` } }] },
    { role: 'tool', content: [{ type: 'tool-result', toolCallId: `h${n}`, toolName: 'read_page', output: { type: 'text', value: BIG } }] },
  ]),
  { role: 'assistant', content: [{ type: 'text', text: 'done' }] },
  { role: 'user', content: 'and now this' },
];

describe('runAgentWithRetry — context overflow before any content', () => {
  it('cuts the context, retries once with a per-step budget, and schedules compaction', async () => {
    const onOverflow = vi.fn();
    const { result, chunks, calls } = await runScripted(
      [{ streamError: anthropicOverflow(100_000) }, { finishReason: 'stop' }],
      { baseMessages: longHistory, onOverflow },
    );
    // 20k window, 100k reported → 40% of 20k = 8,000, less 1,000 of overhead = 7,000.
    assert({
      given: 'the first call refused as too long and nothing streamed',
      should: 'retry once on a cut context that keeps the new question, carry the budget to every step, and end clean',
      actual: {
        attempts: result.attempts,
        finalOutcome: result.finalOutcome,
        retryKeepsQuestion: calls[1].messages.at(-1),
        retryShorter: calls[1].messages !== longHistory && JSON.stringify(calls[1].messages).length < JSON.stringify(longHistory).length,
        budget: calls[1].callOptions?.contextBudgetTokens,
        onOverflowCalls: onOverflow.mock.calls,
        errors: chunks.filter((c) => c.type === 'error').length,
      },
      expected: {
        attempts: 2,
        finalOutcome: 'clean',
        retryKeepsQuestion: longHistory.at(-1),
        retryShorter: true,
        budget: 7_000,
        onOverflowCalls: [[{ reportedLimitTokens: 100_000 }]],
        errors: 0,
      },
    });
  });

  it('does not spend the ordinary retry budget on the overflow retry', async () => {
    const { result } = await runScripted([
      { streamError: anthropicOverflow() },
      { streamError: new Error('overloaded') },
      { streamError: new Error('overloaded') },
      { finishReason: 'stop' },
    ]);
    assert({
      given: 'an overflow, then two transient provider errors on the cut context',
      should: 'still retry both transient errors (maxRetries 2) and end clean on the fourth call',
      actual: { attempts: result.attempts, finalOutcome: result.finalOutcome },
      expected: { attempts: 4, finalOutcome: 'clean' },
    });
  });

  it('ends with the specific outcome, in the reply, when the cut context is refused too', async () => {
    const { result, chunks, calls } = await runScripted([{ streamError: anthropicOverflow() }, { streamError: anthropicOverflow() }]);
    assert({
      given: 'the retry on the cut context also refused as too long',
      should: 'stop after that one retry and write the context-overflow part and error, not the generic one',
      actual: {
        calls: calls.length,
        finalOutcome: result.finalOutcome,
        terminalReason: result.terminalReason,
        part: chunks.find((c) => c.type === TURN_ERROR_PART_TYPE),
        errorTexts: chunks.flatMap((c) => (c.type === 'error' ? [c.errorText] : [])),
        envelope: [chunks[0].type, chunks.at(-1)?.type],
      },
      expected: {
        calls: 2,
        finalOutcome: 'terminal',
        terminalReason: 'context-overflow',
        part: { type: TURN_ERROR_PART_TYPE, data: { code: 'context-overflow', compacting: false } },
        errorTexts: [turnErrorMessage({ code: 'context-overflow', compacting: false })],
        envelope: ['start', 'finish'],
      },
    });
  });

  it('says to wait for compaction only when a compaction actually started', async () => {
    const started = await runScripted([{ streamError: anthropicOverflow() }, { streamError: anthropicOverflow() }], { onOverflow: () => true });
    const notStarted = await runScripted([{ streamError: anthropicOverflow() }, { streamError: anthropicOverflow() }], { onOverflow: () => false });
    const partOf = (chunks: UIMessageChunk[]) => chunks.find((c) => c.type === TURN_ERROR_PART_TYPE);
    assert({
      given: 'a recovery that failed, once after compaction started and once when there was nothing to compact',
      should: 'mark the part compacting only in the first case',
      actual: [partOf(started.chunks), partOf(notStarted.chunks)],
      expected: [
        { type: TURN_ERROR_PART_TYPE, data: { code: 'context-overflow', compacting: true } },
        { type: TURN_ERROR_PART_TYPE, data: { code: 'context-overflow', compacting: false } },
      ],
    });
  });

  it('reports the outcome at once when the route offers no recovery', async () => {
    const { result, calls } = await runScripted([{ streamError: anthropicOverflow() }], { recovery: false });
    assert({
      given: 'an overflow and no contextOverflow configuration',
      should: 'not re-send the same oversized prompt, and end as a context overflow',
      actual: { calls: calls.length, terminalReason: result.terminalReason },
      expected: { calls: 1, terminalReason: 'context-overflow' },
    });
  });
});

describe('runAgentWithRetry — context overflow on the final-reply call', () => {
  it('spends the unused recovery on a final reply refused as too long', async () => {
    const loopWork: ModelMessage[] = [
      { role: 'assistant', content: [{ type: 'tool-call', toolCallId: 'f1', toolName: 'read_page', input: { pageId: 'a' } }] },
      { role: 'tool', content: [{ type: 'tool-result', toolCallId: 'f1', toolName: 'read_page', output: { type: 'text', value: BIG } }] },
    ];
    const { result, chunks, calls } = await runScripted([
      // The loop ends cleanly with no reply text, so the shell asks for a text-only reply…
      { finishReason: 'stop', stepText: '', responseMessages: loopWork },
      // …which the provider refuses as too long, before writing anything…
      { streamError: anthropicOverflow() },
      // …and the recovered reply call answers.
      { finishReason: 'stop', stepText: 'Here is the summary.' },
    ]);
    assert({
      given: 'a final-reply call refused as too long with the recovery still unused',
      should: 'retry the reply once on a cut context, text only, and end clean with no error',
      actual: {
        calls: calls.length,
        retryOptions: { toolChoice: calls[2]?.callOptions?.toolChoice, budgeted: typeof calls[2]?.callOptions?.contextBudgetTokens === 'number' },
        finalOutcome: result.finalOutcome,
        replied: result.finalReplyCall?.replied,
        errors: chunks.filter((c) => c.type === 'error').length,
      },
      expected: { calls: 3, retryOptions: { toolChoice: 'none', budgeted: true }, finalOutcome: 'clean', replied: true, errors: 0 },
    });
  });

  it('reports the overflow when the recovery was already spent', async () => {
    const { result, calls } = await runScripted([
      { streamError: anthropicOverflow() },
      { finishReason: 'stop', stepText: '' },
      { streamError: anthropicOverflow() },
    ]);
    assert({
      given: 'an overflow before content, a silent clean loop, then a refused final reply',
      should: 'not retry the reply a second time, and end as a context overflow',
      actual: { calls: calls.length, terminalReason: result.terminalReason },
      expected: { calls: 3, terminalReason: 'context-overflow' },
    });
  });
});

describe('runAgentWithRetry — context overflow between steps', () => {
  it('continues from the finished steps on a cut context instead of giving up', async () => {
    const finished: ModelMessage[] = [
      { role: 'assistant', content: [{ type: 'tool-call', toolCallId: 's1', toolName: 'read_page', input: { pageId: 'a' } }] },
      { role: 'tool', content: [{ type: 'tool-result', toolCallId: 's1', toolName: 'read_page', output: { type: 'text', value: BIG } }] },
    ];
    const onOverflow = vi.fn();
    const { result, chunks, calls } = await runScripted(
      [{ streamError: anthropicOverflow(), contentBeforeError: true, finishReason: 'other', responseMessages: finished }, { finishReason: 'stop' }],
      { onOverflow },
    );
    assert({
      given: 'a step refused as too long after an earlier step streamed',
      should: 'run one more call continuing from the finished steps, under one envelope, and end clean',
      actual: {
        attempts: result.attempts,
        finalOutcome: result.finalOutcome,
        continuation: calls[1].messages.map((m) => m.role),
        budgeted: typeof calls[1].callOptions?.contextBudgetTokens === 'number',
        remainingSteps: calls[1].callOptions?.maxSteps,
        onOverflow: onOverflow.mock.calls.length,
        starts: chunks.filter((c) => c.type === 'start').length,
        finishes: chunks.filter((c) => c.type === 'finish').length,
        errors: chunks.filter((c) => c.type === 'error').length,
      },
      expected: {
        attempts: 2,
        finalOutcome: 'clean',
        continuation: ['user', 'assistant', 'tool'],
        budgeted: true,
        remainingSteps: 99,
        onOverflow: 1,
        starts: 1,
        finishes: 1,
        errors: 0,
      },
    });
  });
});

// ── The real path: streamText, a provider that refuses long prompts, the route's prepareStep ──

/** The parts a mock model streams (not re-exported by `ai`). */
type StreamPart = Awaited<ReturnType<MockLanguageModelV3['doStream']>>['stream'] extends ReadableStream<infer P> ? P : never;

/**
 * A model with a hard context limit, measured on the prompt it is actually sent. Over the limit
 * it fails the call the way Anthropic does. Under it, it reads a page until it has three results
 * in front of it, then answers.
 */
const limitedModel = (limitChars: number, onCall: (promptChars: number) => void) =>
  new MockLanguageModelV3({
    doStream: async ({ prompt }) => {
      const promptChars = JSON.stringify(prompt).length;
      onCall(promptChars);
      if (promptChars > limitChars) throw anthropicOverflow();
      const results = prompt.flatMap((m) => (m.role === 'tool' ? m.content : [])).filter((p) => p.type === 'tool-result').length;
      const usage = { inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 5, text: 5, reasoning: 0 } };
      return {
        stream: convertArrayToReadableStream<StreamPart>(
          results >= 3
            ? [
                { type: 'stream-start' as const, warnings: [] },
                { type: 'text-start' as const, id: 't' },
                { type: 'text-delta' as const, id: 't', delta: 'All done.' },
                { type: 'text-end' as const, id: 't' },
                { type: 'finish' as const, finishReason: { unified: 'stop' as const, raw: 'end_turn' }, usage },
              ]
            : [
                { type: 'stream-start' as const, warnings: [] },
                { type: 'tool-call' as const, toolCallId: `r${results}`, toolName: 'read', input: `{"n":${results}}` },
                { type: 'finish' as const, finishReason: { unified: 'tool-calls' as const, raw: 'tool_use' }, usage },
              ],
        ),
      };
    },
  });

const runReal = (params: { limitChars: number; baseMessages: ModelMessage[]; contextWindowTokens: number; resultChars: number }) => {
  const { writer, chunks } = makeWriter();
  const promptSizes: number[] = [];
  const model = limitedModel(params.limitChars, (chars) => promptSizes.push(chars));
  const tools: ToolSet = { read: tool({ inputSchema: z.object({ n: z.number() }), execute: async () => 'r'.repeat(params.resultChars) }) };
  const onOverflow = vi.fn();
  return runAgentWithRetry({
    writer,
    abortSignal: new AbortController().signal,
    baseMessages: params.baseMessages,
    buildStreamText: (messages, opts) =>
      streamText({
        model,
        messages,
        tools,
        // As both routes do: a continuation runs only the steps the turn has left.
        stopWhen: stepCountIs(opts?.maxSteps ?? 10),
        maxRetries: 0,
        onError: () => {},
        // Exactly what both chat routes pass: the shell's call options flow into the per-step seam.
        prepareStep: agentLoopPrepareStep(0, { finishToolName: 'finish', ...opts }),
      }),
    finishToolName: 'finish',
    maxSteps: 10,
    startTimeMs: Date.now(),
    backoffMs: () => 0,
    logger: noopLogger,
    contextOverflow: { contextWindowTokens: params.contextWindowTokens, overheadTokens: 0, onOverflow },
  }).then((result) => ({ result, chunks, promptSizes, onOverflow }));
};

const text = (chunks: UIMessageChunk[]) => chunks.flatMap((c) => (c.type === 'text-delta' ? [c.delta] : [])).join('');

describe('runAgentWithRetry — context overflow through streamText (real path)', () => {
  it('recovers a conversation whose history no longer fits before the first step', async () => {
    const history: ModelMessage[] = [
      ...[1, 2, 3, 4, 5].flatMap((n): ModelMessage[] => [
        { role: 'user', content: `question ${n}` },
        { role: 'assistant', content: [{ type: 'text', text: 'h'.repeat(60_000) }] },
      ]),
      { role: 'user', content: 'read three pages and tell me' },
    ];
    // ~300k chars of history against a 150k-char provider limit. Our window says 50k tokens,
    // so the cut aims at 20k tokens (~80k chars) — well inside what the provider accepts.
    const { result, chunks, promptSizes, onOverflow } = await runReal({ limitChars: 150_000, baseMessages: history, contextWindowTokens: 50_000, resultChars: 4_000 });
    assert({
      given: 'a history over the provider limit and a new question',
      should: 'be refused once, then answer on the cut context, scheduling compaction, with no error to the user',
      actual: {
        finalOutcome: result.finalOutcome,
        firstRefused: promptSizes[0] > 150_000,
        laterUnderLimit: promptSizes.slice(1).every((size) => size <= 150_000),
        answer: text(chunks),
        onOverflow: onOverflow.mock.calls.length,
        errors: chunks.filter((c) => c.type === 'error').length,
      },
      expected: { finalOutcome: 'clean', firstRefused: true, laterUnderLimit: true, answer: 'All done.', onOverflow: 1, errors: 0 },
    });
  });

  it('recovers a run that outgrows the window between steps, keeping the work already done', async () => {
    // Each page read returns 20k chars (under the 24k per-step cap, so nothing else trims it).
    // The 3rd step's prompt carries two results (~40k) and fits the 50k limit; the 4th carries
    // three (~60k) and is refused — after the first three steps already streamed.
    const { result, chunks, promptSizes, onOverflow } = await runReal({
      limitChars: 50_000,
      baseMessages: [{ role: 'user', content: 'read three pages and tell me' }],
      contextWindowTokens: 25_000,
      resultChars: 20_000,
    });
    const toolOutputs = chunks.filter((c) => c.type === 'tool-output-available').length;
    assert({
      given: 'an agent whose own tool results push a later step over the provider limit',
      should: 'continue on the cut context and finish the answer, without re-running the reads it already did',
      actual: {
        finalOutcome: result.finalOutcome,
        attempts: result.attempts,
        refusedMidRun: promptSizes.some((size) => size > 50_000) && promptSizes[0] <= 50_000,
        toolOutputs,
        answer: text(chunks),
        onOverflow: onOverflow.mock.calls.length,
        envelope: [chunks.filter((c) => c.type === 'start').length, chunks.filter((c) => c.type === 'finish').length],
        errors: chunks.filter((c) => c.type === 'error').length,
      },
      expected: { finalOutcome: 'clean', attempts: 2, refusedMidRun: true, toolOutputs: 3, answer: 'All done.', onOverflow: 1, envelope: [1, 1], errors: 0 },
    });
  });

  it('ends with the specific outcome when even the cut context is too long', async () => {
    // A provider limit below the newest user message alone: nothing the cut keeps can fit.
    const { result, chunks } = await runReal({
      limitChars: 100,
      baseMessages: [{ role: 'user', content: 'q'.repeat(500) }],
      contextWindowTokens: 50_000,
      resultChars: 10,
    });
    assert({
      given: 'a prompt the provider refuses however it is cut',
      should: 'end as a context overflow with the specific part, and no generic error',
      actual: {
        terminalReason: result.terminalReason,
        part: chunks.some((c) => c.type === TURN_ERROR_PART_TYPE),
        errorTexts: chunks.flatMap((c) => (c.type === 'error' ? [c.errorText] : [])),
      },
      expected: { terminalReason: 'context-overflow', part: true, errorTexts: [turnErrorMessage({ code: 'context-overflow', compacting: false })] },
    });
  });
});

describe('runAgentWithRetry — tool errors are not provider failures (real path)', () => {
  const usage = { inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 5, text: 5, reasoning: 0 } };
  const toolCallStream = (id: string): StreamPart[] => [
    { type: 'stream-start', warnings: [] },
    { type: 'tool-call', toolCallId: id, toolName: 'boom', input: '{}' },
    { type: 'finish', finishReason: { unified: 'tool-calls', raw: 'tool_use' }, usage },
  ];
  const textStream = (text: string): StreamPart[] => [
    { type: 'stream-start', warnings: [] },
    { type: 'text-start', id: 't' },
    { type: 'text-delta', id: 't', delta: text },
    { type: 'text-end', id: 't' },
    { type: 'finish', finishReason: { unified: 'stop', raw: 'end_turn' }, usage },
  ];

  /** Scripted model calls: a stream to return, or an error to throw. */
  const run = (script: Array<StreamPart[] | Error>) => {
    const { writer, chunks } = makeWriter();
    let call = 0;
    const model = new MockLanguageModelV3({
      doStream: async () => {
        const next = script[Math.min(call++, script.length - 1)];
        if (next instanceof Error) throw next;
        return { stream: convertArrayToReadableStream<StreamPart>(next) };
      },
    });
    // A tool that fails: the SDK turns it into a tool-output-error the model can recover from.
    const tools: ToolSet = { boom: tool({ inputSchema: z.object({}), execute: async (): Promise<string> => { throw new Error('page not found'); } }) };
    const onOverflow = vi.fn();
    return runAgentWithRetry({
      writer,
      abortSignal: new AbortController().signal,
      baseMessages: [{ role: 'user', content: 'read it' }],
      buildStreamText: (messages, opts) =>
        streamText({ model, messages, tools, stopWhen: stepCountIs(opts?.maxSteps ?? 10), maxRetries: 0, onError: () => {}, prepareStep: agentLoopPrepareStep(0, { finishToolName: 'finish', ...opts }) }),
      finishToolName: 'finish',
      maxSteps: 10,
      startTimeMs: Date.now(),
      backoffMs: () => 0,
      logger: noopLogger,
      contextOverflow: { contextWindowTokens: 50_000, overheadTokens: 0, onOverflow },
    }).then((result) => ({ result, chunks, onOverflow }));
  };

  it('finishes cleanly when a tool fails and the model recovers', async () => {
    const { result, chunks } = await run([toolCallStream('b1'), textStream('That page does not exist.')]);
    assert({
      given: 'a tool call that throws, then a reply from the model',
      should: 'end clean, with the tool error on the tool part and no turn-level error',
      actual: {
        finalOutcome: result.finalOutcome,
        terminalReason: result.terminalReason,
        toolError: chunks.some((c) => c.type === 'tool-output-error'),
        errors: chunks.filter((c) => c.type === 'error').length,
        answer: text(chunks),
      },
      expected: { finalOutcome: 'clean', terminalReason: undefined, toolError: true, errors: 0, answer: 'That page does not exist.' },
    });
  });

  it('still recognises a context overflow that follows a tool error', async () => {
    const { result, chunks, onOverflow } = await run([toolCallStream('b1'), anthropicOverflow(), textStream('Done.')]);
    assert({
      given: 'a tool error, then the next step refused as too long',
      should: 'recover from the overflow instead of reporting the earlier tool error',
      actual: { finalOutcome: result.finalOutcome, attempts: result.attempts, onOverflow: onOverflow.mock.calls.length, answer: text(chunks) },
      expected: { finalOutcome: 'clean', attempts: 2, onOverflow: 1, answer: 'Done.' },
    });
  });

  it('never sends the internal error token to the client', async () => {
    const { chunks } = await run([toolCallStream('b1'), textStream('ok')]);
    const toolError = chunks.find((c) => c.type === 'tool-output-error') as { errorText?: string } | undefined;
    assert({
      given: 'a tool error routed through the error observer',
      should: "carry the SDK's redacted text, as before",
      actual: toolError?.errorText,
      expected: 'An error occurred.',
    });
  });
});

describe('agentRunSucceeded', () => {
  it('counts every give-up the person sees as an error as a failure', () => {
    assert({
      given: 'clean, terminal context-overflow, exhausted, a content-bearing terminal, a provider error after content, and no run',
      should: 'report success only for real completions',
      actual: [
        agentRunSucceeded({ finalOutcome: 'clean' }),
        agentRunSucceeded({ finalOutcome: 'terminal', terminalReason: 'context-overflow' }),
        agentRunSucceeded({ finalOutcome: 'exhausted', terminalReason: 'provider-error' }),
        agentRunSucceeded({ finalOutcome: 'terminal', terminalReason: 'step-budget' }),
        agentRunSucceeded({ finalOutcome: 'terminal', terminalReason: 'provider-error' }),
        agentRunSucceeded(undefined),
      ],
      expected: [true, false, false, true, false, true],
    });
  });
});

