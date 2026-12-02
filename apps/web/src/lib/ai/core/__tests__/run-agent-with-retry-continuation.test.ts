// @vitest-environment node
import { describe, it, vi } from 'vitest';
import { z } from 'zod';
import {
  streamText,
  stepCountIs,
  tool,
  type ModelMessage,
  type ToolSet,
  type UIMessageChunk,
  type UIMessageStreamWriter,
} from 'ai';
import { MockLanguageModelV3, convertArrayToReadableStream } from 'ai/test';
import { assert } from '@/test/riteway';
import { agentLoopPrepareStep } from '../context-assembly';
import { agentRunSucceeded, createStreamErrorHandler, runAgentWithRetry, type AgentCallOptions } from '../run-agent-with-retry';
import { TURN_ERROR_PART_TYPE, turnErrorMessage } from '@/lib/ai/shared/turn-error';

type StreamPart = Awaited<ReturnType<MockLanguageModelV3['doStream']>>['stream'] extends ReadableStream<infer P>
  ? P
  : never;

const usage = {
  inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 5, text: 5, reasoning: 0 },
};

const toolCallStream = (id: string, name = 'read_page'): StreamPart[] => [
  { type: 'stream-start', warnings: [] },
  { type: 'tool-call', toolCallId: id, toolName: name, input: '{}' },
  { type: 'finish', finishReason: { unified: 'tool-calls', raw: 'tool_use' }, usage },
];

const textStream = (text: string): StreamPart[] => [
  { type: 'stream-start', warnings: [] },
  { type: 'text-start', id: 't' },
  { type: 'text-delta', id: 't', delta: text },
  { type: 'text-end', id: 't' },
  { type: 'finish', finishReason: { unified: 'stop', raw: 'end_turn' }, usage },
];

const sseProvider502 = (): StreamPart[] => [
  { type: 'stream-start', warnings: [] },
  {
    type: 'error',
    error: {
      code: 502,
      message: 'Network connection lost.',
      metadata: { error_type: 'provider_unavailable' },
    },
  },
];

const partialTextThen502 = (delta: string): StreamPart[] => [
  { type: 'stream-start', warnings: [] },
  { type: 'text-start', id: 't' },
  { type: 'text-delta', id: 't', delta },
  {
    type: 'error',
    error: {
      code: 502,
      message: 'Network connection lost.',
      metadata: { error_type: 'provider_unavailable' },
    },
  },
];

const emptyOtherStream = (): StreamPart[] => [
  { type: 'stream-start', warnings: [] },
  { type: 'finish', finishReason: { unified: 'other', raw: 'other' }, usage },
];

const partialTextThenOther = (delta: string): StreamPart[] => [
  { type: 'stream-start', warnings: [] },
  { type: 'text-start', id: 't' },
  { type: 'text-delta', id: 't', delta },
  { type: 'text-end', id: 't' },
  { type: 'finish', finishReason: { unified: 'other', raw: 'other' }, usage },
];

const reasoningOnlyStop = (): StreamPart[] => [
  { type: 'stream-start', warnings: [] },
  { type: 'reasoning-start', id: 'r' },
  { type: 'reasoning-delta', id: 'r', delta: 'Let me think about this.' },
  { type: 'reasoning-end', id: 'r' },
  { type: 'finish', finishReason: { unified: 'stop', raw: 'end_turn' }, usage },
];

const emptyStop = (): StreamPart[] => [
  { type: 'stream-start', warnings: [] },
  { type: 'finish', finishReason: { unified: 'stop', raw: 'end_turn' }, usage },
];

const textOf = (chunks: UIMessageChunk[]) =>
  chunks.flatMap((c) => (c.type === 'text-delta' ? [c.delta] : [])).join('');

const runReal = (
  script: Array<StreamPart[] | Error>,
  options: { maxSteps?: number; maxRetries?: number } = {},
) => {
  const chunks: UIMessageChunk[] = [];
  const writer = { write: (c: UIMessageChunk) => chunks.push(c) } as unknown as UIMessageStreamWriter;
  const toolExec = vi.fn(async () => ({ ok: true }));
  const calls: Array<{ messages: ModelMessage[]; callOptions?: AgentCallOptions }> = [];
  let modelCall = 0;

  const model = new MockLanguageModelV3({
    doStream: async () => {
      const next = script[Math.min(modelCall++, script.length - 1)];
      if (next instanceof Error) throw next;
      return { stream: convertArrayToReadableStream<StreamPart>(next) };
    },
  });

  const tools: ToolSet = {
    read_page: tool({
      inputSchema: z.object({}),
      execute: toolExec,
    }),
  };

  const maxSteps = options.maxSteps ?? 10;
  return runAgentWithRetry({
    writer,
    abortSignal: new AbortController().signal,
    baseMessages: [{ role: 'user', content: 'read the page and summarize' }],
    buildStreamText: (messages, opts) => {
      calls.push({ messages, callOptions: opts });
      return streamText({
        model,
        messages,
        tools,
        stopWhen: stepCountIs(opts?.maxSteps ?? maxSteps),
        maxRetries: 0,
        onError: () => {},
        prepareStep: agentLoopPrepareStep(0, { finishToolName: 'finish', ...opts }),
      });
    },
    finishToolName: 'finish',
    maxSteps,
    maxRetries: options.maxRetries ?? 2,
    startTimeMs: Date.now(),
    maxDurationMs: Number.MAX_SAFE_INTEGER,
    backoffMs: () => 0,
    logger: { info: () => {}, warn: () => {} },
  }).then((result) => ({ result, chunks, calls, toolExec }));
};

describe('runAgentWithRetry — mid-loop continuation on transient failures (real ai@6 stream)', () => {
  it('continues from completed tool results when the next step hits an SSE 502 error', async () => {
    const { result, chunks, calls, toolExec } = await runReal([
      toolCallStream('c1'),
      sseProvider502(),
      textStream('Summary complete.'),
    ]);

    assert({
      given: 'step 1 executes a tool and step 2 receives an OpenRouter SSE 502 before emitting content',
      should: 'continue from step 1 tool results without re-running the tool, finish clean, and emit zero errors',
      actual: {
        finalOutcome: result.finalOutcome,
        attempts: result.attempts,
        toolRuns: toolExec.mock.calls.length,
        continuationRoles: calls[1]?.messages.map((m) => m.role),
        remainingSteps: calls[1]?.callOptions?.maxSteps,
        answer: textOf(chunks),
        errors: chunks.filter((c) => c.type === 'error').length,
        turnErrors: chunks.filter((c) => c.type === TURN_ERROR_PART_TYPE).length,
        envelope: [chunks.filter((c) => c.type === 'start').length, chunks.filter((c) => c.type === 'finish').length],
      },
      expected: {
        finalOutcome: 'clean',
        attempts: 2,
        toolRuns: 1,
        continuationRoles: ['user', 'assistant', 'tool'],
        remainingSteps: 8,
        answer: 'Summary complete.',
        errors: 0,
        turnErrors: 0,
        envelope: [1, 1],
      },
    });
  });

  it('continues from completed tool results when the next step throws an HTTP error before start-step', async () => {
    const { result, chunks, calls, toolExec } = await runReal([
      toolCallStream('c1'),
      new Error('502 Bad Gateway'),
      textStream('Recovered after HTTP 502.'),
    ]);

    assert({
      given: 'step 1 executes a tool and step 2 throws before streaming starts',
      should: 'continue from step 1 tool results without re-running the tool and finish clean',
      actual: {
        finalOutcome: result.finalOutcome,
        attempts: result.attempts,
        toolRuns: toolExec.mock.calls.length,
        continuationRoles: calls[1]?.messages.map((m) => m.role),
        answer: textOf(chunks),
        errors: chunks.filter((c) => c.type === 'error').length,
      },
      expected: {
        finalOutcome: 'clean',
        attempts: 2,
        toolRuns: 1,
        continuationRoles: ['user', 'assistant', 'tool'],
        answer: 'Recovered after HTTP 502.',
        errors: 0,
      },
    });
  });

  it('continues from completed tool results when the next step ends ambiguous with no content', async () => {
    const { result, chunks, toolExec } = await runReal([
      toolCallStream('c1'),
      emptyOtherStream(),
      textStream('Recovered from ambiguous step.'),
    ]);

    assert({
      given: 'step 1 executes a tool and step 2 ends with finishReason other and no content',
      should: 'continue from step 1 without re-running the tool and finish clean',
      actual: {
        finalOutcome: result.finalOutcome,
        attempts: result.attempts,
        toolRuns: toolExec.mock.calls.length,
        answer: textOf(chunks),
      },
      expected: {
        finalOutcome: 'clean',
        attempts: 2,
        toolRuns: 1,
        answer: 'Recovered from ambiguous step.',
      },
    });
  });

  it('does NOT continue when the failing step already streamed partial text, and persists a provider-error part', async () => {
    const { result, chunks, toolExec } = await runReal([
      toolCallStream('c1'),
      partialTextThen502('Partial '),
      textStream('Should never run.'),
    ]);

    assert({
      given: 'step 2 streams partial text and then hits an SSE 502',
      should: 'stop without duplicating partial text, mark terminal:provider-error, and persist a data-turn-error part',
      actual: {
        finalOutcome: result.finalOutcome,
        terminalReason: result.terminalReason,
        attempts: result.attempts,
        toolRuns: toolExec.mock.calls.length,
        answer: textOf(chunks),
        turnError: chunks.find((c) => c.type === TURN_ERROR_PART_TYPE),
        errorTexts: chunks.flatMap((c) => (c.type === 'error' ? [c.errorText] : [])),
        succeeded: agentRunSucceeded(result),
      },
      expected: {
        finalOutcome: 'terminal',
        terminalReason: 'provider-error',
        attempts: 1,
        toolRuns: 1,
        answer: 'Partial ',
        turnError: { type: TURN_ERROR_PART_TYPE, data: { code: 'provider-error' } },
        errorTexts: [turnErrorMessage({ code: 'provider-error' })],
        succeeded: false,
      },
    });
  });

  it('does NOT continue when an ambiguous step already streamed partial text, and persists a provider-error part', async () => {
    const { result, chunks } = await runReal([
      toolCallStream('c1'),
      partialTextThenOther('Halfway '),
      textStream('Should never run.'),
    ]);

    assert({
      given: 'step 2 streams partial text and then ends with finishReason other',
      should: 'stay terminal:ambiguous, persist a provider-error part, and count as failed in monitoring',
      actual: {
        finalOutcome: result.finalOutcome,
        terminalReason: result.terminalReason,
        attempts: result.attempts,
        answer: textOf(chunks),
        turnError: chunks.find((c) => c.type === TURN_ERROR_PART_TYPE),
        succeeded: agentRunSucceeded(result),
      },
      expected: {
        finalOutcome: 'terminal',
        terminalReason: 'ambiguous',
        attempts: 1,
        answer: 'Halfway ',
        turnError: { type: TURN_ERROR_PART_TYPE, data: { code: 'provider-error' } },
        succeeded: false,
      },
    });
  });

  it('exhausts retries on repeated mid-loop 502s without re-running tools and persists a provider-error part', async () => {
    const { result, chunks, toolExec } = await runReal(
      [toolCallStream('c1'), sseProvider502(), sseProvider502(), sseProvider502()],
      { maxRetries: 2 },
    );

    assert({
      given: 'step 1 executes a tool and every continuation attempt fails with SSE 502',
      should: 'cap at maxRetries+1 attempts, run the tool only once, end exhausted, and persist data-turn-error',
      actual: {
        finalOutcome: result.finalOutcome,
        terminalReason: result.terminalReason,
        attempts: result.attempts,
        toolRuns: toolExec.mock.calls.length,
        turnError: chunks.find((c) => c.type === TURN_ERROR_PART_TYPE),
        errorChunks: chunks.filter((c) => c.type === 'error').length,
      },
      expected: {
        finalOutcome: 'exhausted',
        terminalReason: 'provider-error',
        attempts: 3,
        toolRuns: 1,
        turnError: { type: TURN_ERROR_PART_TYPE, data: { code: 'provider-error' } },
        errorChunks: 1,
      },
    });
  });

  it('strips a trailing reasoning-only assistant message before the forced final-reply call', async () => {
    const { result, chunks, calls } = await runReal([
      toolCallStream('c1'),
      reasoningOnlyStop(),
      textStream('Here is the summary.'),
    ]);

    assert({
      given: 'step 2 stops with reasoning only and no visible text',
      should: 'strip the reasoning-only assistant message so final-reply ends on the tool result and succeeds',
      actual: {
        finalOutcome: result.finalOutcome,
        finalReplyCall: result.finalReplyCall,
        replyMessageRoles: calls[1]?.messages.map((m) => m.role),
        answer: textOf(chunks),
        turnErrors: chunks.filter((c) => c.type === TURN_ERROR_PART_TYPE).length,
      },
      expected: {
        finalOutcome: 'clean',
        finalReplyCall: { replied: true },
        replyMessageRoles: ['user', 'assistant', 'tool'],
        answer: 'Here is the summary.',
        turnErrors: 0,
      },
    });
  });

  it('continues across two consecutive mid-loop 502s without re-running tools and succeeds on attempt 3', async () => {
    const { result, chunks, toolExec } = await runReal(
      [toolCallStream('c1'), sseProvider502(), sseProvider502(), textStream('Third time is the charm.')],
      { maxRetries: 2 },
    );

    assert({
      given: 'step 1 executes a tool and the next step hits SSE 502 twice before succeeding on attempt 3',
      should: 'recover cleanly without re-running the tool',
      actual: {
        finalOutcome: result.finalOutcome,
        attempts: result.attempts,
        toolRuns: toolExec.mock.calls.length,
        answer: textOf(chunks),
        errors: chunks.filter((c) => c.type === 'error').length,
        turnErrors: chunks.filter((c) => c.type === TURN_ERROR_PART_TYPE).length,
      },
      expected: {
        finalOutcome: 'clean',
        attempts: 3,
        toolRuns: 1,
        answer: 'Third time is the charm.',
        errors: 0,
        turnErrors: 0,
      },
    });
  });

  it('persists an empty-response turn error when even the forced final-reply call writes nothing', async () => {
    const { result, chunks } = await runReal([
      toolCallStream('c1'),
      emptyStop(),
      emptyStop(),
    ]);

    assert({
      given: 'the loop ends silently and the forced text-only reply also writes nothing',
      should: 'persist an empty-response data-turn-error part instead of ending silently',
      actual: {
        finalOutcome: result.finalOutcome,
        finalReplyCall: result.finalReplyCall,
        turnError: chunks.find((c) => c.type === TURN_ERROR_PART_TYPE),
      },
      expected: {
        finalOutcome: 'clean',
        finalReplyCall: { replied: false },
        turnError: { type: TURN_ERROR_PART_TYPE, data: { code: 'empty-response' } },
      },
    });
  });
});

describe('createStreamErrorHandler', () => {
  it('logs stream step errors through the structured logger with turn metadata', () => {
    const logged: Array<{ msg: string; meta?: Record<string, unknown> }> = [];
    const onError = createStreamErrorHandler(
      { warn: (msg, meta) => logged.push({ msg, meta }) },
      'AI Chat API: Stream step error',
      { conversationId: 'conv-1', model: 'google/gemini-4-neon' },
    );

    onError({ error: { code: 502, message: 'Network connection lost.', metadata: { error_type: 'provider_unavailable' } } });
    onError({ error: new Error('socket hang up') });

    assert({
      given: 'both a provider error object and an Error instance',
      should: 'log structured warnings carrying the turn metadata and normalized error field',
      actual: logged,
      expected: [
        {
          msg: 'AI Chat API: Stream step error',
          meta: {
            conversationId: 'conv-1',
            model: 'google/gemini-4-neon',
            error: { code: 502, message: 'Network connection lost.', metadata: { error_type: 'provider_unavailable' } },
          },
        },
        {
          msg: 'AI Chat API: Stream step error',
          meta: {
            conversationId: 'conv-1',
            model: 'google/gemini-4-neon',
            error: 'socket hang up',
          },
        },
      ],
    });
  });
});
