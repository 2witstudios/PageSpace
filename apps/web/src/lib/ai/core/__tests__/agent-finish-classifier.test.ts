import { describe, it } from 'vitest';
import { APICallError, RetryError, type ModelMessage } from 'ai';
import { assert } from '@/test/riteway';
import {
  classifyAttempt,
  calledFinishTool,
  type ClassifyAttemptArgs,
} from '../agent-finish-classifier';

const FINISH = 'finish';

const assistantText = (text: string): ModelMessage => ({
  role: 'assistant',
  content: [{ type: 'text', text }],
});

const assistantToolCall = (toolName: string, toolCallId = 'c1'): ModelMessage => ({
  role: 'assistant',
  content: [{ type: 'tool-call', toolCallId, toolName, input: {} }],
});

const base = (over: Partial<ClassifyAttemptArgs>): ClassifyAttemptArgs => ({
  finishReason: 'stop',
  caughtError: undefined,
  responseMessages: [],
  stepCount: 1,
  maxSteps: 100,
  finishToolName: FINISH,
  aborted: false,
  emittedContent: false,
  ...over,
});

describe('calledFinishTool', () => {
  it('detects the finish tool among parallel tool calls', () => {
    assert({
      given: 'an assistant turn calling the finish tool alongside another tool',
      should: 'return true',
      actual: calledFinishTool(
        [
          {
            role: 'assistant',
            content: [
              { type: 'tool-call', toolCallId: 'a', toolName: 'search', input: {} },
              { type: 'tool-call', toolCallId: 'b', toolName: FINISH, input: {} },
            ],
          },
        ],
        FINISH,
      ),
      expected: true,
    });
  });

  it('returns false when no finish tool call is present', () => {
    assert({
      given: 'an assistant turn calling only a non-finish tool',
      should: 'return false',
      actual: calledFinishTool([assistantToolCall('search')], FINISH),
      expected: false,
    });
  });
});

describe('classifyAttempt', () => {
  it('aborted is always terminal, even with a retryable error', () => {
    assert({
      given: 'a user abort during a provider error',
      should: 'be terminal:aborted (never retry a user stop)',
      actual: classifyAttempt(base({ aborted: true, caughtError: new Error('boom') })),
      expected: { kind: 'terminal', reason: 'aborted' },
    });
  });

  it('a thrown stream error with NO content streamed is retryable', () => {
    assert({
      given: 'an exception caught before any content reached the client',
      should: 'retry as provider-error (safe — nothing to duplicate)',
      actual: classifyAttempt(
        base({ caughtError: new Error('disconnected'), finishReason: undefined, emittedContent: false }),
      ),
      expected: { kind: 'retry', reason: 'provider-error' },
    });
  });

  it('a thrown stream error AFTER content was streamed is terminal (no duplication)', () => {
    assert({
      given: 'a mid-stream drop after partial content already reached the client',
      should: 'be terminal:provider-error (a from-scratch retry would duplicate / re-run tools)',
      actual: classifyAttempt(
        base({ caughtError: new Error('disconnected'), finishReason: undefined, emittedContent: true }),
      ),
      expected: { kind: 'terminal', reason: 'provider-error' },
    });
  });

  it('finishReason error with no content streamed is retryable', () => {
    assert({
      given: 'a provider error finish before any content',
      should: 'retry as provider-error',
      actual: classifyAttempt(base({ finishReason: 'error', emittedContent: false })),
      expected: { kind: 'retry', reason: 'provider-error' },
    });
  });

  it('finishReason stop is clean', () => {
    assert({
      given: 'a natural stop with final text',
      should: 'be clean',
      actual: classifyAttempt(base({ finishReason: 'stop', responseMessages: [assistantText('done')] })),
      expected: { kind: 'clean' },
    });
  });

  it('tool-calls ending with the finish tool is clean', () => {
    assert({
      given: 'a tool-calls finish where the finish tool was called',
      should: 'be clean',
      actual: classifyAttempt(
        base({ finishReason: 'tool-calls', responseMessages: [assistantToolCall(FINISH)] }),
      ),
      expected: { kind: 'clean' },
    });
  });

  it('tool-calls without finish at the step cap is terminal:step-budget', () => {
    assert({
      given: 'a tool-calls finish with no finish tool and step budget exhausted',
      should: 'be terminal:step-budget (retry would not help)',
      actual: classifyAttempt(
        base({
          finishReason: 'tool-calls',
          responseMessages: [assistantToolCall('search')],
          stepCount: 100,
          maxSteps: 100,
        }),
      ),
      expected: { kind: 'terminal', reason: 'step-budget' },
    });
  });

  it('tool-calls without finish below the cap is terminal (anomalous, not retried)', () => {
    assert({
      given: 'a tool-calls finish with no finish tool, budget left (unreachable under normal stopWhen)',
      should: 'be terminal:tool-calls-no-finish — the SDK auto-continues tool steps, so a retry cannot help',
      actual: classifyAttempt(
        base({
          finishReason: 'tool-calls',
          responseMessages: [assistantToolCall('search')],
          stepCount: 12,
          maxSteps: 100,
        }),
      ),
      expected: { kind: 'terminal', reason: 'tool-calls-no-finish' },
    });
  });

  it('length is terminal (truncation repeats)', () => {
    assert({
      given: 'an output token cap',
      should: 'be terminal:length',
      actual: classifyAttempt(base({ finishReason: 'length' })),
      expected: { kind: 'terminal', reason: 'length' },
    });
  });

  it('content-filter is terminal (deterministic)', () => {
    assert({
      given: 'a content filter stop',
      should: 'be terminal:content-filter',
      actual: classifyAttempt(base({ finishReason: 'content-filter' })),
      expected: { kind: 'terminal', reason: 'content-filter' },
    });
  });

  it('other finish reasons with no content are ambiguous retries', () => {
    assert({
      given: "an 'other' finishReason before any content",
      should: 'retry as ambiguous',
      actual: classifyAttempt(base({ finishReason: 'other', emittedContent: false })),
      expected: { kind: 'retry', reason: 'ambiguous' },
    });
  });

  it('other finish reasons AFTER content are terminal', () => {
    assert({
      given: "an 'other' finishReason after content was streamed",
      should: 'be terminal:ambiguous (restarting would duplicate)',
      actual: classifyAttempt(base({ finishReason: 'other', emittedContent: true })),
      expected: { kind: 'terminal', reason: 'ambiguous' },
    });
  });

  it('tool-calls ending with a pause tool (ask_user) is terminal:awaiting-user-input', () => {
    assert({
      given: 'a tool-calls finish where an execute-less pause tool was called, no finish tool',
      should: 'be terminal:awaiting-user-input (a deliberate pause, never retried)',
      actual: classifyAttempt(
        base({
          finishReason: 'tool-calls',
          responseMessages: [assistantToolCall('ask_user')],
          pauseToolNames: ['ask_user'],
        }),
      ),
      expected: { kind: 'terminal', reason: 'awaiting-user-input' },
    });
  });

  it('finish tool wins over a pause tool called in the same turn', () => {
    assert({
      given: 'a tool-calls finish where both the finish tool and a pause tool were called',
      should: 'be clean (finish is checked first)',
      actual: classifyAttempt(
        base({
          finishReason: 'tool-calls',
          responseMessages: [
            {
              role: 'assistant',
              content: [
                { type: 'tool-call', toolCallId: 'a', toolName: 'ask_user', input: {} },
                { type: 'tool-call', toolCallId: 'b', toolName: FINISH, input: {} },
              ],
            },
          ],
          pauseToolNames: ['ask_user'],
        }),
      ),
      expected: { kind: 'clean' },
    });
  });

  it('a pause tool call is only recognized when its name is in pauseToolNames', () => {
    assert({
      given: 'a tool-calls finish calling ask_user, but pauseToolNames not configured',
      should: 'fall through to terminal:tool-calls-no-finish',
      actual: classifyAttempt(
        base({
          finishReason: 'tool-calls',
          responseMessages: [assistantToolCall('ask_user')],
          stepCount: 5,
        }),
      ),
      expected: { kind: 'terminal', reason: 'tool-calls-no-finish' },
    });
  });
});

describe('classifyAttempt — context overflow (CHAT-7)', () => {
  const overflow = new APICallError({
    message: 'prompt is too long: 208310 tokens > 200000 maximum',
    url: 'https://api.anthropic.com/v1/messages',
    requestBodyValues: {},
    statusCode: 400,
    responseBody: '{"type":"error","error":{"type":"invalid_request_error","message":"prompt is too long: 208310 tokens > 200000 maximum"}}',
    isRetryable: false,
  });

  it('gives a context-length error before any content its own outcome', () => {
    assert({
      given: 'the first step was refused as too long and nothing streamed',
      should: 'classify it as a context overflow, not a provider error to retry as is',
      actual: classifyAttempt(base({ finishReason: undefined, caughtError: overflow })),
      expected: { kind: 'context-overflow' },
    });
  });

  it('gives a context-length error between steps the same outcome', () => {
    assert({
      given: 'a later step was refused as too long after earlier steps streamed (finishReason other)',
      should: 'classify it as a context overflow rather than a terminal provider error',
      actual: classifyAttempt(base({ finishReason: 'other', caughtError: overflow, emittedContent: true, stepCount: 7 })),
      expected: { kind: 'context-overflow' },
    });
  });

  it('never treats a stopped run as an overflow', () => {
    assert({
      given: 'a context-length error on a run the user stopped',
      should: 'stay an abort',
      actual: classifyAttempt(base({ caughtError: overflow, aborted: true })),
      expected: { kind: 'terminal', reason: 'aborted' },
    });
  });

  it('leaves other provider errors as they were', () => {
    assert({
      given: 'a provider error that is not about the context length',
      should: 'still retry it before content and end it after content',
      actual: [
        classifyAttempt(base({ finishReason: 'error', caughtError: new Error('overloaded') })),
        classifyAttempt(base({ finishReason: 'error', caughtError: new Error('overloaded'), emittedContent: true })),
      ],
      expected: [
        { kind: 'retry', reason: 'provider-error' },
        { kind: 'terminal', reason: 'provider-error' },
      ],
    });
  });
});

describe('classifyAttempt — a request the provider calls invalid (#3399)', () => {
  const refused = (statusCode: number) =>
    new APICallError({ message: 'refused', url: 'x', requestBodyValues: {}, statusCode, isRetryable: false });
  const betweenSteps = {
    finishReason: 'error' as const,
    emittedContent: true,
    inFlightStepEmittedContent: false,
    stepCount: 1,
    responseMessages: [{ role: 'assistant' as const, content: 'step one' }],
  };

  it('is not sent again unchanged', () => {
    assert({
      given: 'a 400 on the first step, and a 400 between steps',
      should: 'end the turn with a provider error both times',
      actual: [
        classifyAttempt(base({ finishReason: 'error', caughtError: refused(400) })),
        classifyAttempt(base({ ...betweenSteps, caughtError: refused(400) })),
      ],
      expected: [
        { kind: 'terminal', reason: 'provider-error' },
        { kind: 'terminal', reason: 'provider-error' },
      ],
    });
  });

  it('is recognised behind the failures the SDK retried first', () => {
    const afterRetries = (...statusCodes: number[]) => {
      const errors = statusCodes.map(refused);
      return new RetryError({ message: 'failed after retries', reason: 'errorNotRetryable', errors });
    };
    assert({
      given: 'a 503 then a 400, and two 503s, each wrapped in a RetryError',
      should: 'end the turn on the 400 and try again after the 503s',
      actual: [afterRetries(503, 400), afterRetries(503, 503)].map((caughtError) =>
        classifyAttempt(base({ finishReason: 'error', caughtError })),
      ),
      expected: [
        { kind: 'terminal', reason: 'provider-error' },
        { kind: 'retry', reason: 'provider-error' },
      ],
    });
  });

  it('is recognised when OpenRouter reports it inside the stream', () => {
    // After its 200 OK, OpenRouter sends the status as `code` on a plain object.
    assert({
      given: 'an in-stream error with code 400, one with code 502, and one with a word for a code',
      should: 'end the turn only on the 400',
      actual: [400, 502, 'server_error'].map((code) =>
        classifyAttempt(base({ finishReason: 'error', caughtError: { code, message: 'refused' } })),
      ),
      expected: [
        { kind: 'terminal', reason: 'provider-error' },
        { kind: 'retry', reason: 'provider-error' },
        { kind: 'retry', reason: 'provider-error' },
      ],
    });
  });

  it('does not cover failures that can pass on another try', () => {
    assert({
      given: 'a 503 between steps',
      should: 'still continue from the finished steps',
      actual: classifyAttempt(base({ ...betweenSteps, caughtError: refused(503) })),
      expected: { kind: 'continue', reason: 'provider-error' },
    });
  });
});

describe('classifyAttempt — mid-loop continuation at clean step boundaries', () => {
  const completedStep: ModelMessage[] = [
    assistantToolCall('read_page', 'c1'),
    {
      role: 'tool',
      content: [{ type: 'tool-result', toolCallId: 'c1', toolName: 'read_page', output: { type: 'text', value: 'ok' } }],
    },
  ];

  it('continues from finished steps when a provider error happens before the next step emits content', () => {
    assert({
      given: 'earlier steps streamed tool results, and the next step failed with a provider error before emitting anything',
      should: 'classify as continue:provider-error rather than giving up',
      actual: classifyAttempt(
        base({
          finishReason: 'error',
          caughtError: { code: 502, message: 'Network connection lost.', metadata: { error_type: 'provider_unavailable' } },
          responseMessages: completedStep,
          stepCount: 2,
          maxSteps: 100,
          emittedContent: true,
          inFlightStepEmittedContent: false,
        }),
      ),
      expected: { kind: 'continue', reason: 'provider-error' },
    });
  });

  it('continues from finished steps when an ambiguous finish happens before the next step emits content', () => {
    assert({
      given: 'earlier steps streamed tool results, and the next step ended with finishReason other without emitting content',
      should: 'classify as continue:ambiguous',
      actual: classifyAttempt(
        base({
          finishReason: 'other',
          responseMessages: completedStep,
          stepCount: 2,
          maxSteps: 100,
          emittedContent: true,
          inFlightStepEmittedContent: false,
        }),
      ),
      expected: { kind: 'continue', reason: 'ambiguous' },
    });
  });

  it('stays terminal when the failing step itself already streamed content', () => {
    assert({
      given: 'the failing step emitted partial text before dropping',
      should: 'stay terminal:provider-error so partial output is never duplicated',
      actual: classifyAttempt(
        base({
          finishReason: 'error',
          caughtError: new Error('502'),
          responseMessages: [...completedStep, assistantText('Partial ')],
          stepCount: 2,
          maxSteps: 100,
          emittedContent: true,
          inFlightStepEmittedContent: true,
        }),
      ),
      expected: { kind: 'terminal', reason: 'provider-error' },
    });
  });

  it('stays terminal when the step budget is already exhausted', () => {
    assert({
      given: 'a provider error at a clean step boundary when stepCount has reached maxSteps',
      should: 'stay terminal:provider-error rather than exceeding maxSteps',
      actual: classifyAttempt(
        base({
          finishReason: 'error',
          caughtError: new Error('502'),
          responseMessages: completedStep,
          stepCount: 100,
          maxSteps: 100,
          emittedContent: true,
          inFlightStepEmittedContent: false,
        }),
      ),
      expected: { kind: 'terminal', reason: 'provider-error' },
    });
  });

  it('stays terminal when emittedContent is true but responseMessages has no completed step to continue from', () => {
    assert({
      given: 'content was emitted but responseMessages is empty',
      should: 'stay terminal:provider-error (retrying without completed messages would duplicate work)',
      actual: classifyAttempt(
        base({
          finishReason: 'error',
          caughtError: new Error('502'),
          responseMessages: [],
          stepCount: 1,
          maxSteps: 100,
          emittedContent: true,
          inFlightStepEmittedContent: false,
        }),
      ),
      expected: { kind: 'terminal', reason: 'provider-error' },
    });
  });
});
