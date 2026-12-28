/**
 * #3073 end to end: a real built-in skill, loaded in one turn, through the real history
 * assembly (sanitize, compaction window, caps, elision, SDK conversion, per-step cap).
 */
import { describe, it, vi } from 'vitest';
import type { ModelMessage, ToolSet, UIMessage } from 'ai';
import { assert } from '@/test/riteway';
import { BUILTIN_COMMANDS } from '@pagespace/lib/commands/command-core';
import { getSkillBody } from '@/lib/ai/skills/skill-bodies';

vi.mock('@/lib/ai/core/compaction/compaction-repository', () => ({ getState: vi.fn() }));
vi.mock('@/lib/ai/core/compaction/compaction-service', () => ({ runCompaction: vi.fn() }));

import { agentLoopPrepareStep, finishModelRequest, prepareHistoryForModel } from '../context-assembly';
import { buildSkillLoadResult } from '../command-processor';
import { appendTurnContextToLastUserMessage } from '../prompt-assembly';

const loadResult = (name: string) =>
  buildSkillLoadResult({
    commandId: `builtin:${name}`,
    trigger: name,
    label: name,
    scope: 'builtin',
    description: name,
    entryPage: null,
    children: [],
    dynamicContent: getSkillBody(name) ?? undefined,
  });

const longSkills = BUILTIN_COMMANDS.map((c) => c.trigger).filter((name) => (getSkillBody(name)?.length ?? 0) > 8_000);

async function sentOnNextTurn(name: string): Promise<string[]> {
  const history = [
    { id: 'u1', role: 'user', parts: [{ type: 'text', text: 'start' }] },
    {
      id: 'a1',
      role: 'assistant',
      parts: [
        { type: 'tool-load_skill', toolCallId: 's1', state: 'output-available', input: { name }, output: loadResult(name) },
        { type: 'text', text: 'Loaded.' },
      ],
    },
    { id: 'u2', role: 'user', parts: [{ type: 'text', text: 'continue' }] },
  ] as unknown as UIMessage[];
  const prepared = await prepareHistoryForModel({
    history,
    conversationId: 'c1',
    source: 'page',
    pageId: 'p1',
    summaryState: null,
    model: 'claude-sonnet-4',
    provider: 'anthropic',
    user: { id: 'u' },
    spend: { kind: 'personal' },
  });
  const { modelMessages, stableBoundaryIndex } = await finishModelRequest({ prepared, tools: {} as ToolSet });
  const { messages } = agentLoopPrepareStep(stableBoundaryIndex)({ messages: modelMessages });
  return messages.flatMap((m) =>
    m.role === 'tool' ? m.content.flatMap((p) => (p.type === 'tool-result' && p.output.type === 'text' ? [p.output.value] : [])) : [],
  );
}

describe('a built-in skill on the turn after it was loaded', () => {
  it('has built-in skills longer than the 8,000-character history cap to check', () => {
    assert({ given: 'the built-in skills', should: 'include some over the cap', actual: longSkills.length > 0, expected: true });
  });

  it.each(longSkills)('sends %s whole, reload line included', async (name) => {
    const [sent] = await sentOnNextTurn(name);
    assert({
      given: `${name} (${getSkillBody(name)?.length} characters) loaded on the previous turn`,
      should: 'reach the model with its whole body and the reload line',
      actual: [sent.includes(getSkillBody(name) ?? '?'), sent.includes(`call load_skill("${name}") again to restore it.`), sent === loadResult(name)],
      expected: [true, true, true],
    });
  });
});

describe.each([
  ['directly', (name: string) => ({ type: 'tool-load_skill', input: { name } })],
  ['through execute_tool', (name: string) => ({ type: 'tool-execute_tool', input: { tool_name: 'load_skill', parameters: { name } } })],
])('a long conversation with no summary whose skill was loaded %s (#3548)', (_label, call) => {
  const text = (id: string, role: 'user' | 'assistant', body: string) => ({ id, role, parts: [{ type: 'text', text: body }] });
  const load = (id: string) => ({
    id,
    role: 'assistant',
    parts: [{ ...call('spreadsheets'), toolCallId: id, state: 'output-available', output: loadResult('spreadsheets') }],
  });
  /** `turns` turns of ~15k tokens each, on a 128k window. */
  const long = (turns: number) =>
    Array.from({ length: turns }, (_, i) => [text(`u${i}`, 'user', `question ${i}`), text(`a${i}`, 'assistant', 'word '.repeat(12_000))]).flat();
  const prepare = (history: unknown[]) =>
    prepareHistoryForModel({
      history: history as UIMessage[],
      conversationId: 'c1',
      source: 'page',
      pageId: 'p1',
      summaryState: null,
      model: 'gpt-4o',
      provider: 'openai',
      user: { id: 'u' },
      spend: { kind: 'personal' },
    });
  const convert = async (prepared: Awaited<ReturnType<typeof prepare>>) =>
    (await finishModelRequest({ prepared, tools: {} as ToolSet })).modelMessages;

  const start = [text('u', 'user', 'make a sheet'), load('l1')];
  const last = text('last', 'user', 'continue');

  it('reports the skill as lost once its turn is dropped, and as held again after a reload', async () => {
    const short = await prepare([...start, ...long(2), last]);
    const dropped = await prepare([...start, ...long(12), last]);
    const reloaded = await prepare([...start, ...long(12), last, load('l2'), text('next', 'user', 'go on')]);
    assert({
      given: 'a conversation inside the window, one past it, and that one after the agent loaded the skill again',
      should: 'report the skill lost only while its instructions are not in what is sent',
      actual: [short, dropped, reloaded].map(({ summaryText, lostSkills, wholeSkills }) => [summaryText, lostSkills, [...wholeSkills]]),
      expected: [['', [], ['spreadsheets']], ['', ['spreadsheets'], []], ['', [], ['spreadsheets']]],
    });
  });

  it('carries the notice on the last user message, where even an overflow cut leaves it', async () => {
    const messages = await convert(await prepare([...start, ...long(12), last]));
    const sent = appendTurnContextToLastUserMessage(messages, 'NOTICE');
    const step = (id: string): ModelMessage[] => [
      { role: 'assistant', content: [{ type: 'tool-call', toolCallId: id, toolName: 'read_page', input: {} }] },
      { role: 'tool', content: [{ type: 'tool-result', toolCallId: id, toolName: 'read_page', output: { type: 'text', value: 'x'.repeat(9_000) } }] },
    ];
    const { messages: cut } = agentLoopPrepareStep(0, { contextBudgetTokens: 2_000 })({ messages: [...sent, ...step('r1'), ...step('r2')] });
    assert({
      given: 'a notice for a skill lost before the turn, and an overflow cut inside it',
      should: 'leave every earlier message as it was, and keep the notice through the cut',
      actual: [JSON.stringify(sent.slice(0, -1)) === JSON.stringify(messages.slice(0, -1)), JSON.stringify(cut).includes('NOTICE'), cut.length < sent.length],
      expected: [true, true, true],
    });
  });
});

describe('a skill loaded inside the running turn (#3548)', () => {
  it.each([
    ['directly', 'load_skill', { name: 'spreadsheets' }],
    ['through execute_tool', 'execute_tool', { tool_name: 'load_skill', parameters: { name: 'spreadsheets' } }],
  ])('loaded %s, stays whole through every per-step trim', (_label, toolName, input) => {
    const step = (id: string, tool: string, args: unknown, value: string): ModelMessage[] => [
      { role: 'assistant', content: [{ type: 'tool-call', toolCallId: id, toolName: tool, input: args }] },
      { role: 'tool', content: [{ type: 'tool-result', toolCallId: id, toolName: tool, output: { type: 'text', value } }] },
    ];
    const messages: ModelMessage[] = [
      { role: 'user', content: 'go' },
      ...step('s1', toolName, input, loadResult('spreadsheets')),
      ...Array.from({ length: 6 }, (_, i) => step(`r${i}`, 'read_page', {}, 'x'.repeat(30_000))).flat(),
    ];
    const heldAt = (contextBudgetTokens?: number) =>
      JSON.stringify(agentLoopPrepareStep(0, { contextBudgetTokens })({ messages }).messages).includes(JSON.stringify(loadResult('spreadsheets')));
    assert({
      given: 'a loaded skill followed by six large reads',
      should: 'keep its instructions whole after the per-step cap, and after an overflow cut to a tiny budget',
      actual: [heldAt(), heldAt(1_000)],
      expected: [true, true],
    });
  });
});
