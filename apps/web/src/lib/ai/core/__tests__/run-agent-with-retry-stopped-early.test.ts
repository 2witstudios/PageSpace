// @vitest-environment node
/**
 * #3317: a turn cut short at the step cap (`step-budget`) or on tool calls the loop could not
 * carry on from (`tool-calls-no-finish`) must still end with text and a marker the UI renders.
 * Driven through the real ai@6 stream, so what each request carries is what a provider gets.
 */
import { describe, it, vi } from 'vitest';
import { z } from 'zod';
import { APICallError, hasToolCall, stepCountIs, streamText, tool, type ToolSet, type UIMessageChunk, type UIMessageStreamWriter } from 'ai';
import { MockLanguageModelV3, convertArrayToReadableStream } from 'ai/test';
import { assert } from '@/test/riteway';
import { TURN_ERROR_PART_TYPE } from '@/lib/ai/shared/turn-error';
import { agentLoopPrepareStep } from '../context-assembly';
import { finishWithReply } from '../final-reply';
import { runAgentWithRetry } from '../run-agent-with-retry';

type StreamPart = Awaited<ReturnType<MockLanguageModelV3['doStream']>>['stream'] extends ReadableStream<infer P> ? P : never;

const usage = {
  inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 5, text: 5, reasoning: 0 },
};
const finish = (unified: 'stop' | 'tool-calls' | 'length' | 'content-filter' | 'other'): StreamPart => ({
  type: 'finish',
  finishReason: { unified, raw: unified },
  usage,
});
const start: StreamPart = { type: 'stream-start', warnings: [] };
const text = (delta: string): StreamPart[] => [
  { type: 'text-start', id: 't' },
  { type: 'text-delta', id: 't', delta },
  { type: 'text-end', id: 't' },
];
const call = (toolName: string, id: string, ...before: StreamPart[]): StreamPart[] => [
  start,
  ...before,
  { type: 'tool-call', toolCallId: id, toolName, input: '{}' },
  finish('tool-calls'),
];
const reply = (delta: string): StreamPart[] => [start, ...text(delta), finish('stop')];

const run = async (
  script: Array<StreamPart[] | Error | 'hang'>,
  options: { maxSteps?: number; startTimeMs?: number; modelId?: string; onCall?: (index: number) => void; signal?: AbortSignal; closingStallMs?: number } = {},
) => {
  const chunks: UIMessageChunk[] = [];
  const readPage = vi.fn(async () => ({ ok: true }));
  let index = 0;
  const model = new MockLanguageModelV3({
    modelId: options.modelId,
    doStream: async ({ abortSignal: callSignal }) => {
      const next = script[Math.min(index, script.length - 1)];
      options.onCall?.(index);
      index++;
      if (next instanceof Error) throw next;
      if (next === 'hang') {
        return new Promise<never>((_, reject) => callSignal?.addEventListener('abort', () => reject(callSignal.reason)));
      }
      return { stream: convertArrayToReadableStream<StreamPart>(next) };
    },
  });
  const tools: ToolSet = {
    read_page: tool({ inputSchema: z.object({}), execute: readPage }),
    // Nothing on the server answers these: the loop halts on them.
    client_only: tool({ inputSchema: z.object({}) }),
    ask_user: tool({ inputSchema: z.object({}) }),
  };
  const maxSteps = options.maxSteps ?? 50;
  const abortSignal = options.signal ?? new AbortController().signal;
  const result = await runAgentWithRetry({
    writer: { write: (chunk: UIMessageChunk) => chunks.push(chunk) } as unknown as UIMessageStreamWriter,
    abortSignal,
    baseMessages: [{ role: 'user', content: 'build the video' }],
    buildStreamText: (messages, opts) =>
      streamText({
        model,
        messages,
        // As both routes wire them.
        abortSignal: opts?.abortSignal ?? abortSignal,
        tools,
        stopWhen: [finishWithReply('finish'), hasToolCall('ask_user'), stepCountIs(opts?.maxSteps ?? maxSteps)],
        maxRetries: opts?.maxRetries ?? 0,
        onError: () => {},
        prepareStep: agentLoopPrepareStep(0, { finishToolName: 'finish', maxSteps, ...opts }),
      }),
    finishToolName: 'finish',
    pauseToolNames: ['ask_user'],
    maxSteps,
    startTimeMs: options.startTimeMs ?? Date.now(),
    backoffMs: () => 0,
    closingStallMs: options.closingStallMs,
    logger: { info: () => {}, warn: () => {} },
  });
  return {
    result,
    requests: model.doStreamCalls,
    readPageRuns: readPage.mock.calls.length,
    text: chunks.flatMap((c) => (c.type === 'text-delta' ? [c.delta] : [])).join(''),
    markers: chunks.flatMap((c) => (c.type === TURN_ERROR_PART_TYPE ? [(c as { data: unknown }).data] : [])),
    errors: chunks.filter((c) => c.type === 'error').length,
    aborts: chunks.filter((c) => c.type === 'abort').length,
    tail: chunks.slice(-2).map((c) => c.type),
  };
};

const promptText = (request: { prompt: unknown } | undefined) => JSON.stringify(request?.prompt ?? null);

describe('runAgentWithRetry — a turn cut short (#3317)', () => {
  it('given a loop that hits a 3-step cap, should end with a summary and a step-limit marker', async () => {
    const turn = await run(
      [call('read_page', 'c1'), call('read_page', 'c2'), call('read_page', 'c3'), reply('Read three pages. Next: file it.')],
      { maxSteps: 3 },
    );
    assert({
      given: 'tool calls on every step up to a cap of 3',
      should: 'make one tool-free call, stream its summary, then write the marker and no error',
      actual: {
        text: turn.text,
        markers: turn.markers,
        errors: turn.errors,
        tail: turn.tail,
        toolChoices: turn.requests.map((r) => r.toolChoice?.type),
        readPageRuns: turn.readPageRuns,
        attempts: turn.result.attempts,
        terminalReason: turn.result.terminalReason,
        finalReplyCall: turn.result.finalReplyCall,
        billedSteps: turn.result.accumulatedSteps.length,
      },
      expected: {
        text: 'Read three pages. Next: file it.',
        markers: [{ code: 'step-budget' }],
        errors: 0,
        tail: [TURN_ERROR_PART_TYPE, 'finish'],
        toolChoices: ['auto', 'auto', 'auto', 'none'],
        readPageRuns: 3,
        attempts: 1,
        terminalReason: 'step-budget',
        finalReplyCall: { replied: true },
        billedSteps: 4,
      },
    });
    assert({
      given: 'the closing call',
      should: 'say why the turn stopped and ask for progress and next steps',
      actual: [/step limit/i, /done so far/i, /next/i].map((p) => p.test(promptText(turn.requests[3]))),
      expected: [true, true, true],
    });
  });

  it('given a step-capped loop whose last step had text beside its tool call, should still summarise', async () => {
    const turn = await run([call('read_page', 'c1', ...text('Checking. ')), reply('Checked one page.')], { maxSteps: 1 });
    assert({
      given: 'narration, not a reply, on the last step',
      should: 'run the closing call',
      actual: { text: turn.text, markers: turn.markers },
      expected: { text: 'Checking. Checked one page.', markers: [{ code: 'step-budget' }] },
    });
  });

  it('given a tool call nothing answered, should summarise and mark the turn stopped', async () => {
    const turn = await run([call('read_page', 'c1'), call('client_only', 'c2'), reply('Read one page.')]);
    assert({
      given: 'a loop halted under the cap by a call with no result',
      should: 'close with text and the tool-calls-no-finish marker',
      actual: { text: turn.text, markers: turn.markers, reason: turn.result.terminalReason, errors: turn.errors },
      expected: {
        text: 'Read one page.',
        markers: [{ code: 'tool-calls-no-finish' }],
        reason: 'tool-calls-no-finish',
        errors: 0,
      },
    });
    const results = turn.requests[2]?.prompt.flatMap((m) =>
      m.role === 'tool' ? m.content.flatMap((p) => (p.type === 'tool-result' ? [p.toolCallId] : [])) : [],
    );
    assert({
      given: 'the closing request',
      should: 'carry a result for every tool call, which providers require',
      actual: results,
      expected: ['c1', 'c2'],
    });
  });

  it('given a provider that says tool-calls but sends none, should summarise', async () => {
    const turn = await run([call('read_page', 'c1'), [start, finish('tool-calls')], reply('Read one page.')]);
    assert({
      given: 'an empty step finishing as tool-calls',
      should: 'close with text and the marker',
      actual: { text: turn.text, markers: turn.markers },
      expected: { text: 'Read one page.', markers: [{ code: 'tool-calls-no-finish' }] },
    });
  });

  it('given a plain-text reply mislabelled tool-calls, should leave it as the reply', async () => {
    const turn = await run([call('read_page', 'c1'), [start, ...text('All done.'), finish('tool-calls')]]);
    assert({
      given: 'a last step with text and no tool call',
      should: 'make no closing call and write no marker',
      actual: { text: turn.text, markers: turn.markers, requests: turn.requests.length },
      expected: { text: 'All done.', markers: [], requests: 2 },
    });
  });

  it('given a turn longer than the retry clock, should still close with text', async () => {
    const longAgo = Date.now() - 20 * 60_000;
    const capped = await run([call('read_page', 'c1'), reply('Summary.')], { maxSteps: 1, startTimeMs: longAgo });
    const silent = await run([call('read_page', 'c1'), [start, finish('stop')], reply('Done.')], { startTimeMs: longAgo });
    assert({
      given: 'a 20-minute turn that hit the cap, and one that ended on an empty stop',
      should: 'close both: the clock limits retries, not the reply',
      actual: [capped.text, silent.text],
      expected: ['Summary.', 'Done.'],
    });
  });

  it('given a closing call that fails or writes nothing, should still leave the marker', async () => {
    const failed = await run([call('read_page', 'c1'), new Error('502')], { maxSteps: 1 });
    const empty = await run([call('read_page', 'c1'), [start, finish('stop')]], { maxSteps: 1 });
    assert({
      given: 'no summary',
      should: 'keep the stop reason and one marker, so the person can still continue',
      actual: [failed, empty].map((t) => ({ markers: t.markers, reason: t.result.terminalReason, requests: t.requests.length })),
      expected: [
        { markers: [{ code: 'step-budget' }], reason: 'step-budget', requests: 2 },
        { markers: [{ code: 'step-budget' }], reason: 'step-budget', requests: 2 },
      ],
    });
  });

  it('given a provider that ignores toolChoice none, should stop after one closing step', async () => {
    const turn = await run([call('read_page', 'c1')], { maxSteps: 2 });
    assert({
      given: 'tool calls even on the closing call',
      should: 'not loop again',
      actual: { requests: turn.requests.length, markers: turn.markers },
      expected: { requests: 3, markers: [{ code: 'step-budget' }] },
    });
  });

  it.each(['stop', 'other', 'length', 'content-filter'] as const)(
    'given a capped turn whose tool-calling step finished as %s, should still treat it as cut short',
    async (reason) => {
      const step = (id: string): StreamPart[] => [
        start,
        ...text('Checking. '),
        { type: 'tool-call', toolCallId: id, toolName: 'read_page', input: '{}' },
        finish(reason),
      ];
      const turn = await run([step('c1'), step('c2'), reply('Read two pages.')], { maxSteps: 2 });
      assert({
        given: 'a cap reached on a step that called a tool',
        should: 'summarise and mark it',
        actual: { text: turn.text, markers: turn.markers },
        expected: { text: 'Checking. Checking. Read two pages.', markers: [{ code: 'step-budget' }] },
      });
    },
  );

  it('given a provider that goes quiet on the closing call, should give up and leave the marker', async () => {
    const turn = await run([call('read_page', 'c1'), 'hang'], { maxSteps: 1, closingStallMs: 30 });
    assert({
      given: 'a closing call that never answers',
      should: 'end as a turn cut short, not as one the user aborted',
      actual: { markers: turn.markers, reason: turn.result.terminalReason, aborts: turn.aborts, tail: turn.tail },
      expected: { markers: [{ code: 'step-budget' }], reason: 'step-budget', aborts: 0, tail: [TURN_ERROR_PART_TYPE, 'finish'] },
    });
  });

  it('given a refusing provider, should retry the closing call only twice, within the same limit', async () => {
    const outage = new APICallError({ message: 'down', url: 'x', requestBodyValues: {}, statusCode: 503, isRetryable: true, responseHeaders: { 'retry-after-ms': '1' } });
    const turn = await run([call('read_page', 'c1'), outage], { maxSteps: 1 });
    assert({
      given: 'a 503 on every try',
      should: 'make three tries and leave the marker',
      actual: { requests: turn.requests.length, markers: turn.markers },
      expected: { requests: 4, markers: [{ code: 'step-budget' }] },
    });
  });

  it('given an empty stop and a provider that ignores toolChoice none, should not spend a second step budget', async () => {
    const turn = await run([call('read_page', 'c1'), [start, finish('stop')], call('read_page', 'c2')]);
    assert({
      given: 'tool calls on the final-reply call of a clean loop',
      should: 'stop after that one step',
      actual: turn.requests.length,
      expected: 3,
    });
  });

  it('given a user stop during the closing call, should end aborted with no marker', async () => {
    const stop = new AbortController();
    const turn = await run([call('read_page', 'c1'), reply('Never seen.')], {
      maxSteps: 1,
      signal: stop.signal,
      onCall: (index) => { if (index === 1) stop.abort(); },
    });
    assert({
      given: 'Stop pressed while summarising',
      should: 'be an abort like any other',
      actual: { reason: turn.result.terminalReason, markers: turn.markers },
      expected: { reason: 'aborted', markers: [] },
    });
  });

  it('given the other terminal reasons, should make no closing call', async () => {
    const length = await run([[start, ...text('Cut o'), finish('length')]]);
    const filtered = await run([[start, finish('content-filter')]]);
    const paused = await run([call('ask_user', 'q')]);
    assert({
      given: 'length, content-filter and an ask_user pause',
      should: 'leave each exactly as it was',
      actual: [length, filtered, paused].map((t) => [t.result.terminalReason, t.requests.length, t.markers.length]),
      expected: [['length', 1, 0], ['content-filter', 1, 0], ['awaiting-user-input', 1, 0]],
    });
  });
});

describe('remaining step budget shown to the agent (#3317)', () => {
  const remaining = (requests: Array<{ prompt: unknown }>) =>
    requests.map((r) => promptText(r).match(/(\d+) steps? left/)?.[1]);

  it('given a turn nearing its cap, should count the remaining steps down, each note replacing the last', async () => {
    const turn = await run([call('read_page', 'c1')], { maxSteps: 22 });
    assert({
      given: 'a 22-step cap',
      should: 'stay quiet for two steps, count 20 to 1, and leave the count out of the closing call',
      actual: remaining(turn.requests),
      expected: [undefined, undefined, ...Array.from({ length: 20 }, (_, i) => String(20 - i)), undefined],
    });
    assert({
      given: 'the last working step',
      should: 'carry one note only',
      actual: promptText(turn.requests[21]).match(/steps? left/g)?.length,
      expected: 1,
    });
  });

  it('given a cache breakpoint on the last message, should put the note after it', async () => {
    const turn = await run([call('read_page', 'c1')], { maxSteps: 2 });
    const [result, note] = turn.requests[1].prompt.slice(-2);
    assert({
      given: 'the second step of a two-step turn',
      should: 'keep the breakpoint on the tool result, so the changing note never enters the cached prefix',
      actual: {
        roles: [result.role, note.role],
        cached: [JSON.stringify(result).includes('cacheControl'), JSON.stringify(note).includes('cacheControl')],
      },
      expected: { roles: ['tool', 'user'], cached: [true, false] },
    });
  });

  it('given a Mistral model, should not put a user message straight after a tool result', async () => {
    const turn = await run([call('read_page', 'c1')], { maxSteps: 2, modelId: 'mistralai/mistral-large-2512' });
    assert({
      given: 'an API that refuses role user after role tool',
      should: 'bridge the two with an assistant message',
      actual: turn.requests.slice(1).map((r) => r.prompt.slice(-3).map((m) => m.role)),
      expected: [['tool', 'assistant', 'user'], ['tool', 'assistant', 'user']],
    });
  });
});
