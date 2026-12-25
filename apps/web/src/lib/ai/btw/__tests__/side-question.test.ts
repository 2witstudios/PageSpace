import { beforeEach, describe, expect, it, vi } from 'vitest';

const closed = vi.hoisted(() => vi.fn());
vi.mock('@/lib/ai/core/drive-model-reach', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/ai/core/drive-model-reach')>()),
  closedCalls: closed,
}));

import { RESULT_NOT_SHOWN } from '@/lib/ai/core/drive-model-reach';
import { buildSideQuestionSnapshot, createSideQuestionStream, messagesForSideQuestion } from '../side-question';

describe('detached side questions', () => {
  it('snapshots only already-complete transcript/tool results and never writes or starts a primary lifecycle', async () => {
    const readMessages = vi.fn().mockResolvedValue([
      { role: 'user', status: 'complete', content: 'Main question', toolResults: null },
      { role: 'assistant', status: 'complete', content: 'Completed answer', toolResults: [{ output: 'done' }] },
      { role: 'assistant', status: 'streaming', content: 'must not leak', toolResults: [{ output: 'partial' }] },
    ]);
    const snapshot = await buildSideQuestionSnapshot({ conversationId: 'conv_1', readMessages, readPlan: vi.fn().mockResolvedValue('Current plan') });
    expect(snapshot).toContain('Completed answer');
    expect(snapshot).toContain('tool results: [{"output":"done"}]');
    expect(snapshot).toContain('Current plan');
    expect(snapshot).not.toContain('must not leak');
    expect(snapshot).not.toContain('partial');
  });

  it('keeps the newest completed messages and the plan when the transcript overflows the budget', async () => {
    const old = { role: 'user', status: 'complete', content: 'oldest message '.repeat(2000) };
    const newest = { role: 'assistant', status: 'complete', content: 'brand new answer', toolResults: null };
    const filler = (n: number) => ({ role: 'user', status: 'complete', content: `filler ${n} `.repeat(300) });
    const snapshot = await buildSideQuestionSnapshot({
      conversationId: 'conv_1',
      readMessages: vi.fn().mockResolvedValue([old, filler(1), filler(2), filler(3), filler(4), filler(5), filler(6), filler(7), filler(8), filler(9), filler(10), newest]),
      readPlan: vi.fn().mockResolvedValue('Current plan'),
    });
    expect(snapshot.length).toBeLessThanOrEqual(24_000);
    expect(snapshot).toContain('PLAN: Current plan');
    expect(snapshot).toContain('brand new answer');
    expect(snapshot).not.toContain('oldest message');
    expect(snapshot).not.toContain('filler 1 ');
  });

  it('uses a separate abort signal and a tool-free, system-policy model call without persistence hooks', async () => {
    const controller = new AbortController();
    const streamText = vi.fn().mockReturnValue({ toTextStreamResponse: () => new Response('answer') });
    const response = await createSideQuestionStream({
      model: {} as never,
      question: 'What changed?',
      snapshot: 'safe context',
      abortSignal: controller.signal,
      onSettle: vi.fn().mockResolvedValue(undefined),
      streamText,
    });
    expect(await response.text()).toBe('answer');
    expect(streamText).toHaveBeenCalledWith(expect.objectContaining({
      abortSignal: controller.signal,
      tools: undefined,
      system: expect.stringContaining('detached side question'),
      prompt: expect.stringContaining('<conversation_snapshot>\nsafe context\n</conversation_snapshot>'),
    }));
    expect(streamText.mock.calls[0][0].prompt).toContain('<side_question>\nWhat changed?\n</side_question>');
  });
});

describe('stored results a side question judges for its model', () => {
  const PAGE = 'a'.repeat(24);
  const row = (toolResults: unknown, toolCalls: unknown = null) => ({ role: 'assistant', status: 'complete', content: 'Read.', toolCalls, toolResults });
  const shown = async (...rows: ReturnType<typeof row>[]) =>
    (await messagesForSideQuestion(rows, { aiProvider: 'openai', aiModel: 'm' })).map((message) => message.toolResults);
  const left = (toolCallId?: string, toolName?: string) => ({ toolCallId, toolName, output: { note: RESULT_NOT_SHOWN } });
  beforeEach(() => {
    // Every call that names the page is closed to the model.
    closed.mockImplementation(async (calls: Array<{ content: unknown }>) => calls.map(({ content }) => JSON.stringify(content).includes(PAGE)));
  });

  it('keeps the results of each message with that message', async () => {
    const result = (toolCallId: string, output: string) => ({ toolCallId, toolName: 'read_page', output });
    const first = [result('1', 'one'), result('2', PAGE)];
    const second = [result('3', PAGE), result('4', 'four')];
    expect(await shown(row(first), row(null), row(second))).toEqual([[first[0], left('2', 'read_page')], null, [left('3', 'read_page'), second[1]]]);
  });

  it('judges a result by what its call was given, or by every call when it names none', async () => {
    const calls = JSON.stringify([{ toolCallId: '1', input: { pageId: PAGE } }, { toolCallId: '2', input: {} }]);
    const results = [{ toolCallId: '1', output: 'x' }, { toolCallId: '2', output: 'y' }, { output: 'z' }];
    expect(await shown(row(JSON.stringify(results), calls))).toEqual([[left('1'), results[1], left()]]);
  });

  it('judges results that are not a list as one', async () => {
    const other = { output: 'text' };
    expect(await shown(row({ output: PAGE }), row(other))).toEqual([[left()], other]);
  });

  it('leaves out what does not parse, as it cannot be judged', async () => {
    const results = [{ toolCallId: '1', output: 'x' }];
    expect(await shown(row('[{"output":"cut of'), row(results, '[{"input":'))).toEqual([[left()], [left('1')]]);
  });
});
