// @vitest-environment node
import { describe, it } from 'vitest';
import { z } from 'zod';
import { streamText, stepCountIs, type ModelMessage, type Tool, type UIMessageChunk, type UIMessageStreamWriter } from 'ai';
import { MockLanguageModelV3 } from 'ai/test';
import { assert } from '@/test/riteway';
import { finishTool, FINISH_TOOL_NAME } from '@/lib/ai/tools/finish-tool';
import {
  finishWithReply,
  forceReplyStep,
  needsFinalReply,
  stepHasReplyText,
  type ReplyStep,
} from '../final-reply';
import { agentLoopPrepareStep } from '../context-assembly';
import { runAgentWithRetry } from '../run-agent-with-retry';

const step = (text: string, ...toolNames: string[]): ReplyStep => ({
  text,
  toolCalls: toolNames.map((toolName) => ({ toolName })),
});

describe('stepHasReplyText', () => {
  it('given whitespace-only text, should not count it as a reply', () => {
    assert({
      given: 'text of spaces and newlines',
      should: 'be false',
      actual: stepHasReplyText(step(' \n ')),
      expected: false,
    });
  });
});

describe('finishWithReply', () => {
  const stop = finishWithReply('finish');

  it('given finish called alongside reply text, should stop', () => {
    assert({
      given: 'a step with text and a finish call',
      should: 'stop the loop',
      actual: stop({ steps: [step('Created the page.', 'create_page', 'finish')] }),
      expected: true,
    });
  });

  it('given finish called with no text, should keep the loop going for a reply step', () => {
    assert({
      given: 'a silent finish',
      should: 'not stop',
      actual: stop({ steps: [step('', 'create_page'), step('', 'finish')] }),
      expected: false,
    });
  });

  it('given finish called in parallel with other tools and no text, should keep going', () => {
    assert({
      given: 'a step calling create_page and finish together, silently',
      should: 'not stop',
      actual: stop({ steps: [step('', 'create_page', 'finish')] }),
      expected: false,
    });
  });

  it('given a second silent finish in a row, should stop rather than loop to the step cap', () => {
    assert({
      given: 'a provider that ignored the forced reply step',
      should: 'stop',
      actual: stop({ steps: [step('', 'finish'), step('', 'finish')] }),
      expected: true,
    });
  });

  it('given a step that did not call finish, should not stop', () => {
    assert({
      given: 'an ordinary tool step',
      should: 'not stop',
      actual: stop({ steps: [step('Looking it up', 'search')] }),
      expected: false,
    });
  });
});

describe('forceReplyStep', () => {
  it('given the previous step was a silent finish, should disable tools for the next step', () => {
    assert({
      given: 'a silent finish',
      should: 'force toolChoice none',
      actual: forceReplyStep([step('', 'search'), step('', 'finish')], 'finish'),
      expected: { toolChoice: 'none' },
    });
  });

  it('given the previous step was an ordinary tool step, should change nothing', () => {
    assert({
      given: 'a search step',
      should: 'return no override',
      actual: forceReplyStep([step('', 'search')], 'finish'),
      expected: {},
    });
  });

  it('given no steps yet, should change nothing', () => {
    assert({
      given: 'the first step',
      should: 'return no override',
      actual: forceReplyStep([], 'finish'),
      expected: {},
    });
  });
});

describe('needsFinalReply', () => {
  it('given a last step with no text, should need a reply', () => {
    assert({
      given: 'an empty stop after a tool step',
      should: 'be true',
      actual: needsFinalReply([step('', 'create_page'), step('')]),
      expected: true,
    });
  });

  it('given a last step with text, should not need a reply', () => {
    assert({
      given: 'a closing message',
      should: 'be false',
      actual: needsFinalReply([step('', 'create_page'), step('Done.')]),
      expected: false,
    });
  });

  it('given no steps, should not need a reply', () => {
    assert({ given: 'an empty run', should: 'be false', actual: needsFinalReply([]), expected: false });
  });
});

// ─── The real loop ───────────────────────────────────────────────────────────

type DoStream = MockLanguageModelV3['doStream'];
type StreamPart =
  Awaited<ReturnType<DoStream>>['stream'] extends ReadableStream<infer Part> ? Part : never;
type CallOptions = Parameters<DoStream>[0];

const finishPart = (unified: 'stop' | 'tool-calls'): StreamPart => ({
  type: 'finish',
  finishReason: { unified, raw: unified },
  usage: {
    inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 },
    outputTokens: { total: 5, text: 5, reasoning: 0 },
  },
});

const toolCallParts = (...calls: Array<{ id: string; name: string }>): StreamPart[] => [
  { type: 'stream-start', warnings: [] },
  ...calls.map((c): StreamPart => ({ type: 'tool-call', toolCallId: c.id, toolName: c.name, input: '{}' })),
  finishPart('tool-calls'),
];

const textParts = (text: string): StreamPart[] => [
  { type: 'stream-start', warnings: [] },
  ...(text
    ? ([
        { type: 'text-start', id: 't' },
        { type: 'text-delta', id: 't', delta: text },
        { type: 'text-end', id: 't' },
      ] as StreamPart[])
    : []),
  finishPart('stop'),
];

const streamOf = (parts: StreamPart[]): ReadableStream<StreamPart> =>
  new ReadableStream<StreamPart>({
    start(controller) {
      for (const part of parts) controller.enqueue(part);
      controller.close();
    },
  });

/** A model that plays `script` one step per call and records what each call was sent. */
const scriptedModel = (script: StreamPart[][]) => {
  const calls: CallOptions[] = [];
  const model = new MockLanguageModelV3({
    doStream: async (options) => {
      calls.push(options);
      return { stream: streamOf(script[Math.min(calls.length - 1, script.length - 1)]) };
    },
  });
  return { model, calls };
};

const createPage: Tool = {
  description: 'create a page',
  inputSchema: z.object({}),
  execute: async () => ({ ok: true }),
};

const baseMessages: ModelMessage[] = [{ role: 'user', content: 'create a page called Plans' }];
const loopTools: Record<string, Tool> = { create_page: createPage, ...finishTool };

/** Drives the loop wired the way the chat turns wire it. */
const driveChatLoop = async (model: MockLanguageModelV3) => {
  const chunks: UIMessageChunk[] = [];
  const writer = { write: (c: UIMessageChunk) => chunks.push(c) } as unknown as UIMessageStreamWriter;
  const result = await runAgentWithRetry({
    writer,
    abortSignal: new AbortController().signal,
    baseMessages,
    buildStreamText: (messages, callOptions) =>
      streamText({
        model,
        messages,
        tools: loopTools,
        stopWhen: [finishWithReply(FINISH_TOOL_NAME), stepCountIs(10)],
        prepareStep: agentLoopPrepareStep(0, { finishToolName: FINISH_TOOL_NAME, ...callOptions }),
      }),
    finishToolName: FINISH_TOOL_NAME,
    maxSteps: 10,
    startTimeMs: Date.now(),
    backoffMs: () => 0,
    logger: { info: () => {}, warn: () => {} },
  });
  const streamedText = chunks
    .filter((c): c is Extract<UIMessageChunk, { type: 'text-delta' }> => c.type === 'text-delta')
    .map((c) => c.delta)
    .join('');
  return { result, streamedText };
};

describe('agent loop final reply (real ai@6 stream)', () => {
  it('given a model that calls finish without writing anything, should run a text-only step and stream its reply', async () => {
    const { model, calls } = scriptedModel([
      toolCallParts({ id: 'c1', name: 'create_page' }),
      toolCallParts({ id: 'c2', name: 'finish' }),
      textParts('Created the Plans page.'),
    ]);

    const { result, streamedText } = await driveChatLoop(model);

    assert({
      given: 'a silent finish',
      should: 'disable tools only on the step after it',
      actual: calls.map((c) => c.toolChoice?.type),
      expected: ['auto', 'auto', 'none'],
    });
    assert({
      given: 'the forced reply step',
      should: 'stream its text and end clean without a second call',
      actual: { streamedText, finalOutcome: result.finalOutcome, finalReplyCall: result.finalReplyCall },
      expected: { streamedText: 'Created the Plans page.', finalOutcome: 'clean', finalReplyCall: undefined },
    });
  });

  it('given a model that writes its reply alongside finish, should stop there', async () => {
    const { model, calls } = scriptedModel([
      [
        { type: 'stream-start', warnings: [] },
        { type: 'text-start', id: 't' },
        { type: 'text-delta', id: 't', delta: 'Done.' },
        { type: 'text-end', id: 't' },
        { type: 'tool-call', toolCallId: 'c1', toolName: 'finish', input: '{}' },
        finishPart('tool-calls'),
      ],
    ]);

    const { streamedText } = await driveChatLoop(model);

    assert({
      given: 'finish with reply text',
      should: 'make one call and keep the reply',
      actual: { calls: calls.length, streamedText },
      expected: { calls: 1, streamedText: 'Done.' },
    });
  });

  it('given a model that stops empty after a tool, should ask once more with tools disabled', async () => {
    const { model, calls } = scriptedModel([
      toolCallParts({ id: 'c1', name: 'create_page' }),
      textParts(''),
      textParts('The Plans page is ready.'),
    ]);

    const { result, streamedText } = await driveChatLoop(model);

    assert({
      given: 'an empty stop after tool results',
      should: 'make a final text-only call that continues from the tool results',
      actual: {
        toolChoices: calls.map((c) => c.toolChoice?.type),
        lastPromptRoles: calls[2].prompt.map((m) => m.role),
      },
      expected: {
        toolChoices: ['auto', 'auto', 'none'],
        lastPromptRoles: ['user', 'assistant', 'tool'],
      },
    });
    assert({
      given: 'the final reply call',
      should: 'stream its reply',
      actual: { streamedText, finalReplyCall: result.finalReplyCall },
      expected: { streamedText: 'The Plans page is ready.', finalReplyCall: { replied: true } },
    });
  });
});
