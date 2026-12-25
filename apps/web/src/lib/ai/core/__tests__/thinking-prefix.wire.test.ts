// @vitest-environment node
/**
 * Signed thinking AS SENT, checked the way Anthropic checks it (#3399).
 *
 * A Claude thinking block's signature records everything sent before it and the thinking block
 * before it. Send the block back after something earlier changed and the request is a 400: "The
 * block is bound to a different conversation". Inside one turn the per-step payload cap, the
 * overflow cut and the step-budget note all change what was sent before.
 *
 * So this drives the real `streamText` loop through the real providers against a stand-in API
 * that signs each thinking block with its prefix, and refuses one whose prefix changed.
 */
import { createHash } from 'node:crypto';
import { describe, it, expect, vi } from 'vitest';
import { streamText, stepCountIs, type LanguageModel, type ModelMessage, type ToolSet, type UIMessageStreamWriter } from 'ai';
import { createAnthropic } from '@ai-sdk/anthropic';
import { createOpenRouter } from '@openrouter/ai-sdk-provider';
import { z } from 'zod';

vi.mock('@/lib/ai/core/message-utils', () => ({
  sanitizeMessagesForModel: vi.fn((msgs: unknown[]) => msgs),
}));
vi.mock('@/lib/ai/core/compaction/prepare-context', () => ({
  prepareConversationContext: vi.fn(),
}));
vi.mock('@/lib/ai/core/tool-filtering', () => ({
  WRITE_TOOLS: new Set(['create_page']),
}));

import { agentLoopPrepareStep } from '../context-assembly';
import { runAgentWithRetry } from '../run-agent-with-retry';
import { TOOL_PAYLOAD_MAX_CHARS } from '../cap-step-tool-payloads';

type Json = Record<string, unknown>;

const digest = (value: unknown): string => createHash('sha256').update(JSON.stringify(value)).digest('hex').slice(0, 16);

const withoutCacheControl = ({ cache_control: _cacheControl, ...rest }: Json): Json => rest;

/** Signs thinking with its prefix, and finds the first replayed block whose prefix changed. */
class PrefixCheck {
  private before: unknown[] = [];
  private previous = 'none';
  readonly invalid: string[] = [];
  readonly replayed: string[] = [];

  content(block: unknown): void {
    this.before.push(block);
  }
  thinking(signature: string, path: string): void {
    if (signature !== this.sign()) this.invalid.push(path);
    this.replayed.push(signature);
    this.previous = signature;
  }
  sign(): string {
    return digest([this.before, this.previous]);
  }
}

const sse = (events: object[], done = false): Response =>
  new Response(
    [
      ...events.map((event) => `${'type' in event ? `event: ${String(event.type)}\n` : ''}data: ${JSON.stringify(event)}\n\n`),
      ...(done ? ['data: [DONE]\n\n'] : []),
    ].join(''),
    { status: 200, headers: { 'content-type': 'text/event-stream' } },
  );

const refusal = (path: string): Response =>
  new Response(
    JSON.stringify({
      type: 'error',
      error: {
        type: 'invalid_request_error',
        message: `${path}: Invalid \`signature\` in \`thinking\` block. The block is bound to a different conversation.`,
      },
    }),
    { status: 400, headers: { 'content-type': 'application/json' } },
  );

interface Provider {
  modelId: string;
  model: (fetchImpl: typeof fetch) => LanguageModel;
  check: (body: Json) => PrefixCheck;
  /** One step: a signed thinking block, then a tool call, or text when `callId` is absent. */
  respond: (signature: string, callId?: string) => Response;
}

const anthropicDirect: Provider = {
  modelId: 'claude-opus-5-5',
  model: (fetchImpl) => createAnthropic({ apiKey: 'test', fetch: fetchImpl })('claude-opus-5-5'),
  check: (body) => {
    const check = new PrefixCheck();
    (body.messages as { role: string; content: Json[] }[]).forEach(({ role, content }, m) =>
      content.forEach((block, c) => {
        if (block.type === 'thinking') check.thinking(String(block.signature), `messages.${m}.content.${c}`);
        else check.content([role, withoutCacheControl(block)]);
      }),
    );
    return check;
  },
  respond: (signature, callId) =>
    sse([
      { type: 'message_start', message: { id: 'msg', type: 'message', role: 'assistant', model: 'claude-opus-5-5', content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } } },
      { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '', signature: '' } },
      { type: 'content_block_delta', index: 0, delta: { type: 'signature_delta', signature } },
      { type: 'content_block_stop', index: 0 },
      ...(callId
        ? [
            { type: 'content_block_start', index: 1, content_block: { type: 'tool_use', id: callId, name: 'read_page', input: {} } },
            { type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: '{"page":"p"}' } },
          ]
        : [
            { type: 'content_block_start', index: 1, content_block: { type: 'text', text: '' } },
            { type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: 'Done.' } },
          ]),
      { type: 'content_block_stop', index: 1 },
      { type: 'message_delta', delta: { stop_reason: callId ? 'tool_use' : 'end_turn', stop_sequence: null }, usage: { output_tokens: 1 } },
      { type: 'message_stop' },
    ]),
};

const openRouter = (modelId: string, format: string): Provider => ({
  modelId,
  model: (fetchImpl) => createOpenRouter({ apiKey: 'test', fetch: fetchImpl }).chat(modelId),
  check: (body) => {
    const check = new PrefixCheck();
    (body.messages as Json[]).forEach((message, m) => {
      const { reasoning_details: details, reasoning: _reasoning, ...rest } = message;
      ((details ?? []) as { signature: string }[]).forEach(({ signature }) => check.thinking(signature, `messages.${m}`));
      // A cache breakpoint turns string content into one text part: the same content.
      const content = typeof rest.content === 'string' ? [{ type: 'text', text: rest.content }] : ((rest.content ?? []) as Json[]).map(withoutCacheControl);
      check.content(withoutCacheControl({ ...rest, content }));
    });
    return check;
  },
  respond: (signature, callId) => {
    const chunk = (delta: Json, finish_reason: string | null) => ({ id: 'gen', model: modelId, choices: [{ index: 0, delta, finish_reason }] });
    return sse(
      [
        chunk({ role: 'assistant', content: null, reasoning_details: [{ type: 'reasoning.text', text: `thought ${signature}`, signature, format, index: 0 }] }, null),
        callId
          ? chunk({ tool_calls: [{ index: 0, id: callId, type: 'function', function: { name: 'read_page', arguments: '{"page":"p"}' } }] }, null)
          : chunk({ content: 'Done.' }, null),
        { ...chunk({}, callId ? 'tool_calls' : 'stop'), usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } },
      ],
      true,
    );
  },
});

const claudeViaOpenRouter = openRouter('anthropic/claude-opus-5.5', 'anthropic-claude-v1');
const geminiViaOpenRouter = openRouter('google/gemini-3.7-flash', 'google-gemini-v1');

const BIG = 'r'.repeat(TOOL_PAYLOAD_MAX_CHARS * 2);
const SMALL = 'ok';

/** Run one turn through the retry shell, wired as the chat pipelines wire it. */
async function runTurn(provider: Provider, params: {
  /** What each step's tool returns; one more step then answers in text. */
  outputs: string[];
  maxSteps?: number;
  enforce?: boolean;
  /** Requests (0-based) answered with a 503 first. */
  outageAt?: number;
  /** From this request (0-based) on, the refusal arrives inside a 200 stream, as OpenRouter sends it. */
  refuseInStreamFrom?: number;
}) {
  const { outputs, maxSteps = 100, enforce = true, outageAt, refuseInStreamFrom = Infinity } = params;
  const statuses: number[] = [];
  const replayed: number[] = [];
  let steps = 0;
  let executed = 0;

  const fetchImpl = (async (_url: unknown, init?: { body?: unknown }) => {
    const check = provider.check(JSON.parse(String(init?.body)) as Json);
    replayed.push(check.replayed.length);
    if (enforce && check.invalid.length > 0) {
      statuses.push(400);
      return refusal(check.invalid[0]);
    }
    if (statuses.length === outageAt) {
      statuses.push(503);
      return new Response('{"error":{"message":"down"}}', { status: 503, headers: { 'content-type': 'application/json' } });
    }
    statuses.push(200);
    if (statuses.length > refuseInStreamFrom) {
      return sse([{ id: 'gen', error: { code: 400, message: 'Provider returned error' }, choices: [] }], true);
    }
    const step = steps++;
    return provider.respond(check.sign(), step < outputs.length ? `call_${step}` : undefined);
  }) as typeof fetch;

  const tools: ToolSet = {
    read_page: { description: 'Read a page', inputSchema: z.object({ page: z.string() }), execute: async () => outputs[executed++] },
  };
  const model = provider.model(fetchImpl);
  const chunks: { type: string }[] = [];
  const run = await runAgentWithRetry({
    writer: { write: (chunk: { type: string }) => chunks.push(chunk), merge: () => {}, onError: undefined } as unknown as UIMessageStreamWriter,
    abortSignal: new AbortController().signal,
    baseMessages: [{ role: 'user', content: 'go' }] satisfies ModelMessage[],
    finishToolName: 'finish',
    maxSteps,
    startTimeMs: Date.now(),
    backoffMs: () => 0,
    logger: { info: () => {}, warn: () => {} },
    buildStreamText: (messages, opts) =>
      streamText({
        model,
        messages,
        tools,
        maxRetries: 0,
        stopWhen: stepCountIs(opts?.maxSteps ?? maxSteps),
        prepareStep: agentLoopPrepareStep(0, { finishToolName: 'finish', maxSteps, ...opts }),
        onError: () => {},
      }) as never,
  });
  return { run, statuses, replayed, chunks };
}

const ALL_OK = (count: number) => Array.from({ length: count }, () => 200);

describe.each([
  ['anthropic_direct', anthropicDirect],
  ['Claude via OpenRouter', claudeViaOpenRouter],
])('signed thinking in a turn — %s', (_name, provider) => {
  it('is never sent back after the payload cap rewrote what came before it', async () => {
    const { run, statuses } = await runTurn(provider, { outputs: Array.from({ length: 7 }, () => BIG) });
    expect({ statuses, outcome: run.finalOutcome }).toEqual({ statuses: ALL_OK(8), outcome: 'clean' });
  });

  it('is all sent back while nothing before it changes', async () => {
    const { statuses, replayed } = await runTurn(provider, { outputs: Array.from({ length: 5 }, () => SMALL) });
    expect({ statuses, replayed }).toEqual({ statuses: ALL_OK(6), replayed: [0, 1, 2, 3, 4, 5] });
  });

  it('is sent back again once new thinking is written on the rewritten context', async () => {
    const { statuses, replayed } = await runTurn(provider, { outputs: [BIG, ...Array.from({ length: 6 }, () => SMALL)] });
    expect(statuses).toEqual(ALL_OK(8));
    // The fifth request caps result 0: only the thinking before that result is still valid.
    expect(replayed).toEqual([0, 1, 2, 3, 1, 2, 3, 4]);
  });

  it('survives the step-budget note, which changes on every step near the cap', async () => {
    const { run, statuses } = await runTurn(provider, { outputs: Array.from({ length: 5 }, () => SMALL), maxSteps: 22 });
    expect({ statuses, outcome: run.finalOutcome }).toEqual({ statuses: ALL_OK(6), outcome: 'clean' });
  });

  it('survives a provider outage right after the cap moved', async () => {
    const { run, statuses } = await runTurn(provider, { outputs: Array.from({ length: 6 }, () => BIG), outageAt: 5 });
    expect({ statuses, outcome: run.finalOutcome }).toEqual({ statuses: [...ALL_OK(5), 503, 200, 200], outcome: 'clean' });
  });
});

describe('a request OpenRouter refuses inside the stream', () => {
  it('is sent once, and ends the turn', async () => {
    const { run, statuses } = await runTurn(claudeViaOpenRouter, { outputs: [SMALL, SMALL], refuseInStreamFrom: 1 });
    expect({ requests: statuses.length, outcome: run.finalOutcome }).toEqual({ requests: 2, outcome: 'terminal' });
  });
});

describe('reasoning of other models', () => {
  it('is left whole: Gemini refuses a function call sent back without its signature', async () => {
    const { replayed } = await runTurn(geminiViaOpenRouter, { outputs: Array.from({ length: 6 }, () => BIG), enforce: false });
    expect(replayed).toEqual([0, 1, 2, 3, 4, 5, 6]);
  });
});
