// @vitest-environment node
/**
 * Prompt-cache breakpoints AS SENT — counted in the request body the provider
 * is handed, not in the messages we build.
 *
 * Anthropic refuses a request that carries more than four `cache_control`
 * blocks ("A maximum of 4 blocks with cache_control may be provided"), and the
 * unit tests in prompt-assembly.test.ts cannot see that number. A breakpoint is
 * one `providerOptions` entry there; what it becomes on the wire is the
 * OpenRouter provider's decision, and it turns one marked tool MESSAGE into one
 * block per result. That is how a step of four parallel tool calls came to be
 * refused outright, and why the model's tool results were lost with it.
 *
 * So this drives the real `streamText` loop through the real provider — the
 * same `openrouter.chat` surface provider-factory.ts builds — with the turn's
 * own wiring (call-site marking, `agentLoopPrepareStep`, the system breakpoint)
 * and reads what leaves.
 */
import { describe, it, expect, vi } from 'vitest';
import { streamText, stepCountIs, type ModelMessage, type Tool, type ToolSet } from 'ai';
import { createOpenRouter } from '@openrouter/ai-sdk-provider';
import { z } from 'zod';

// The same leaves context-assembly.test.ts replaces: agentLoopPrepareStep needs
// none of them, and the real ones drag the tool registry into the test graph.
vi.mock('@/lib/ai/core/message-utils', () => ({
  sanitizeMessagesForModel: vi.fn((msgs: unknown[]) => msgs),
}));
vi.mock('@/lib/ai/core/compaction/prepare-context', () => ({
  prepareConversationContext: vi.fn(),
}));
vi.mock('@/lib/ai/core/tool-filtering', () => ({
  WRITE_TOOLS: new Set(['create_page']),
}));

import { withCacheBreakpoints, withSystemCacheBreakpoint } from '../prompt-assembly';
import { agentLoopPrepareStep } from '../context-assembly';

const MODEL = 'anthropic/claude-sonnet-5.5';
const SYSTEM = 'You are a test agent.';

const createPage: Tool = {
  description: 'Create a page',
  inputSchema: z.object({ title: z.string() }),
  execute: async () => ({ success: true }),
};
const tools: ToolSet = { create_page: createPage };

const user = (text: string): ModelMessage => ({ role: 'user', content: text });
const assistant = (text: string): ModelMessage => ({ role: 'assistant', content: text });

// ─── A stand-in for OpenRouter's streaming endpoint ──────────────────────────

const USAGE = { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 };

const sse = (chunks: object[]): Response =>
  new Response(
    [...chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`), 'data: [DONE]\n\n'].join(''),
    { status: 200, headers: { 'content-type': 'text/event-stream' } },
  );

/** One model turn that calls `create_page` `width` times in parallel. */
const parallelCalls = (step: number, width: number): Response =>
  sse([
    {
      id: `gen-${step}`,
      model: MODEL,
      choices: [
        {
          index: 0,
          finish_reason: null,
          delta: {
            role: 'assistant',
            content: null,
            tool_calls: Array.from({ length: width }, (_, index) => ({
              index,
              id: `call_${step}_${index}`,
              type: 'function',
              function: { name: 'create_page', arguments: JSON.stringify({ title: `Page ${index}` }) },
            })),
          },
        },
      ],
    },
    { id: `gen-${step}`, model: MODEL, choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }], usage: USAGE },
  ]);

/** The model turn that ends the loop. */
const finalText = (step: number): Response =>
  sse([
    {
      id: `gen-${step}`,
      model: MODEL,
      choices: [{ index: 0, finish_reason: null, delta: { role: 'assistant', content: 'Done.' } }],
    },
    { id: `gen-${step}`, model: MODEL, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: USAGE },
  ]);

// ─── What was sent ───────────────────────────────────────────────────────────

interface WireMessage {
  role: string;
  content?: unknown;
  cache_control?: unknown;
}
interface WireRequest {
  messages: WireMessage[];
  tools?: unknown[];
  cache_control?: unknown;
}

/**
 * One entry per `cache_control` block in a request: `'0:system'` is a block on
 * wire message 0, a system message. A request-level `cache_control` (Anthropic's
 * automatic breakpoint) and one on a tool definition spend one of the four as
 * well, so they are listed too — the limit counts system, tools and messages.
 */
function breakpoints(request: WireRequest): string[] {
  const hasBlock = (target: unknown): boolean =>
    typeof target === 'object' && target !== null && (target as WireMessage).cache_control != null;

  return [
    ...(hasBlock(request) ? ['request'] : []),
    ...(request.tools ?? []).flatMap((tool, index) =>
      hasBlock(tool) || hasBlock((tool as { function?: unknown }).function) ? [`tool-def:${index}`] : [],
    ),
    ...request.messages.flatMap((message, index) => {
      const parts: unknown[] = Array.isArray(message.content) ? message.content : [];
      const blocks = (hasBlock(message) ? 1 : 0) + parts.filter(hasBlock).length;
      return Array.from({ length: blocks }, () => `${index}:${message.role}`);
    }),
  ];
}

/**
 * Run one turn the way the chat pipelines do and return every request body.
 * `stepWidths` is the number of parallel tool calls the model makes in each
 * step before it answers in text.
 */
async function runTurn(params: {
  history: ModelMessage[];
  stableBoundaryIndex: number;
  stepWidths: number[];
}): Promise<WireRequest[]> {
  const { history, stableBoundaryIndex, stepWidths } = params;
  const sent: WireRequest[] = [];
  const errors: unknown[] = [];

  const fakeFetch = async (_input: unknown, init?: { body?: unknown }): Promise<Response> => {
    const step = sent.length;
    sent.push(JSON.parse(String(init?.body)) as WireRequest);
    return step < stepWidths.length ? parallelCalls(step, stepWidths[step]) : finalText(step);
  };
  const openrouter = createOpenRouter({ apiKey: 'test-key', fetch: fakeFetch as typeof fetch });

  const result = streamText({
    model: openrouter.chat(MODEL),
    system: withSystemCacheBreakpoint(SYSTEM),
    messages: withCacheBreakpoints(history, stableBoundaryIndex),
    tools,
    stopWhen: stepCountIs(stepWidths.length + 1),
    prepareStep: agentLoopPrepareStep(stableBoundaryIndex),
    onError: ({ error }) => {
      errors.push(error);
    },
  });
  await result.consumeStream();

  expect(errors, 'the loop ran clean against the stand-in provider').toEqual([]);
  return sent;
}

describe('prompt-cache breakpoints on the wire', () => {
  it.each([1, 3, 4, 5, 12])(
    'sends a step of %i parallel tool calls with two breakpoints: system and the last result',
    async (width) => {
      const sent = await runTurn({
        history: [user('Create the pages.')],
        stableBoundaryIndex: 0,
        stepWidths: [width],
      });

      // Wire layout of the second request: system, user, assistant, then one
      // tool message per result — so the last result sits at index width + 2.
      expect(sent.map(breakpoints)).toEqual([
        ['0:system', '1:user'],
        ['0:system', `${width + 2}:tool`],
      ]);
    },
  );

  it('adds the summary boundary as a third breakpoint, and no more', async () => {
    const sent = await runTurn({
      history: [
        user('Summary of the conversation so far.'),
        user('An earlier question.'),
        assistant('An earlier answer.'),
        user('Create the pages.'),
      ],
      stableBoundaryIndex: 1,
      stepWidths: [5],
    });

    expect(sent.map(breakpoints)).toEqual([
      ['0:system', '2:user', '4:user'],
      ['0:system', '2:user', '10:tool'],
    ]);
  });

  it('moves the last breakpoint forward each step instead of accumulating them', async () => {
    const sent = await runTurn({
      history: [user('Create the pages.')],
      stableBoundaryIndex: 0,
      stepWidths: [2, 5, 3],
    });

    expect(sent.map(breakpoints)).toEqual([
      ['0:system', '1:user'],
      ['0:system', '4:tool'],
      ['0:system', '10:tool'],
      ['0:system', '14:tool'],
    ]);
  });

  it('sends the system prompt text unchanged inside its marked block', async () => {
    const [first] = await runTurn({
      history: [user('Hello.')],
      stableBoundaryIndex: 0,
      stepWidths: [],
    });

    expect(first.messages[0]).toEqual({
      role: 'system',
      content: [{ type: 'text', text: SYSTEM, cache_control: { type: 'ephemeral' } }],
    });
  });

  it('never sends more than four blocks, however wide or long the steps run', async () => {
    // The worst case the pipelines can build: a summary boundary (third
    // breakpoint), a last user message with several parts, and step after step
    // of four or more parallel calls.
    const sent = await runTurn({
      history: [
        user('Summary of the conversation so far.'),
        user('An earlier question.'),
        assistant('An earlier answer.'),
        {
          role: 'user',
          content: [
            { type: 'text', text: 'Create the pages from these.' },
            { type: 'file', data: 'aGVsbG8=', mediaType: 'image/png' },
            { type: 'file', data: 'aGVsbG8=', mediaType: 'image/png' },
            { type: 'text', text: '<turn-context>now</turn-context>' },
          ],
        },
      ],
      stableBoundaryIndex: 1,
      stepWidths: [4, 6, 4, 12, 5],
    });

    expect(sent).toHaveLength(6);
    for (const request of sent) {
      const blocks = breakpoints(request);
      expect(blocks.length, JSON.stringify(blocks)).toBeLessThanOrEqual(4);
      // Exactly one block on a tool result at most: the moving breakpoint.
      expect(blocks.filter((block) => block.endsWith(':tool')).length).toBeLessThanOrEqual(1);
      expect(blocks.filter((block) => block.startsWith('tool-def') || block === 'request')).toEqual([]);
    }
    // Nothing accumulates: every request after the first carries the same three.
    expect(sent.slice(1).map((request) => breakpoints(request).length)).toEqual([3, 3, 3, 3, 3]);
  });

  // Not our code: the provider behaviour the "last result only" rule exists for.
  // If this ever stops holding, the rule is merely unnecessary, not wrong — but
  // the comment explaining it would be, and this is what says so.
  it('pins why: a tool message marked as a whole fans out to one block per result', async () => {
    const sent: WireRequest[] = [];
    const fakeFetch = async (_input: unknown, init?: { body?: unknown }): Promise<Response> => {
      sent.push(JSON.parse(String(init?.body)) as WireRequest);
      return finalText(0);
    };
    const openrouter = createOpenRouter({ apiKey: 'test-key', fetch: fakeFetch as typeof fetch });
    const calls = [0, 1, 2, 3].map((index) => `call_${index}`);

    const result = streamText({
      model: openrouter.chat(MODEL),
      messages: [
        user('Create the pages.'),
        {
          role: 'assistant',
          content: calls.map((toolCallId) => ({
            type: 'tool-call' as const,
            toolCallId,
            toolName: 'create_page',
            input: { title: toolCallId },
          })),
        },
        {
          role: 'tool',
          content: calls.map((toolCallId) => ({
            type: 'tool-result' as const,
            toolCallId,
            toolName: 'create_page',
            output: { type: 'json' as const, value: { success: true } },
          })),
          providerOptions: { openrouter: { cacheControl: { type: 'ephemeral' } } },
        },
      ],
      tools,
    });
    await result.consumeStream();

    expect(breakpoints(sent[0])).toEqual(['2:tool', '3:tool', '4:tool', '5:tool']);
  });
});
