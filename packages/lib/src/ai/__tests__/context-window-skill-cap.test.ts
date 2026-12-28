import { describe, it, expect } from 'vitest';
import { buildModelContext, capToolResultSize } from '../context-window';
import type { CompactionMessage, CompactionMessagePart } from '../context-window';

const CAP = 8_000;
const RELOAD_LINE = (name: string) => `call load_skill("${name}") again to restore it.`;

/** What buildSkillLoadResult (apps/web) returns: body first, reload line after it. */
const skillText = (name: string, chars: number) =>
  `<skill_instructions name="${name}">\n${'step\n'.repeat(Math.ceil(chars / 5))}</skill_instructions>\n\n` +
  `Follow these instructions for the current task. If this load is later elided from the conversation, ${RELOAD_LINE(name)}`;

const user = (id: string): CompactionMessage => ({ id, role: 'user', parts: [{ type: 'text', text: 'go' }] });
const assistant = (id: string, ...parts: CompactionMessagePart[]): CompactionMessage => ({ id, role: 'assistant', parts });

type Load = (id: string, name: string, output: unknown) => CompactionMessagePart[];
const sdk = (type: string, id: string, input: unknown, output: unknown) =>
  ({ type, toolCallId: id, input, output }) as CompactionMessagePart;

const DIALECTS: Record<string, Load> = {
  'tool-load_skill with output': (id, name, output) => [sdk('tool-load_skill', id, { name }, output)],
  'tool-execute_tool with output': (id, name, output) => [
    sdk('tool-execute_tool', id, { tool_name: 'load_skill', parameters: { name } }, output),
  ],
  'tool-result with result': (id, name, output) => [
    { type: 'tool-call', toolCallId: id, toolName: 'load_skill', args: { name } },
    { type: 'tool-result', toolCallId: id, result: output },
  ],
  'tool-result with result, through execute_tool': (id, name, output) => [
    { type: 'tool-call', toolCallId: id, toolName: 'execute_tool', args: { tool_name: 'load_skill', parameters: { name } } },
    { type: 'tool-result', toolCallId: id, toolName: 'execute_tool', result: output },
  ],
};
const direct = DIALECTS['tool-load_skill with output'];

const outputs = (messages: CompactionMessage[]): unknown[] =>
  messages.flatMap((m) =>
    (m.parts ?? []).flatMap((p) => ('result' in p ? [p.result] : 'output' in p ? [p.output] : [])),
  );

describe.each(Object.entries(DIALECTS))('capToolResultSize — skill loads (%s)', (_label, load) => {
  it('leaves the newest load of each skill whole', () => {
    const messages = [
      user('u1'),
      assistant('a1', ...load('c1', 'writing', skillText('writing', 12_000)), ...load('c2', 'sheets', skillText('sheets', 60_000))),
      user('u2'),
    ];
    const capped = capToolResultSize(messages);
    expect(outputs(capped)).toEqual([skillText('writing', 12_000), skillText('sheets', 60_000)]);
    expect(capped[1]).toBe(messages[1]);
  });

  it('caps an older load of the same skill and keeps a reload instruction in what is left', () => {
    const messages = [
      user('u1'),
      assistant('a1', ...load('c1', 'writing', skillText('writing', 12_000))),
      user('u2'),
      assistant('a2', ...load('c2', 'writing', skillText('writing', 13_000))),
      user('u3'),
    ];
    const [older, newest] = outputs(capToolResultSize(messages)) as string[];
    expect(newest).toBe(skillText('writing', 13_000));
    expect(JSON.stringify(older).length).toBeLessThanOrEqual(CAP);
    expect(older).toContain('[truncated: showing');
    expect(older.slice(-200)).toContain('call load_skill("writing")');
  });

  it('does not let a failed reload displace the instructions still in force', () => {
    const messages = [
      user('u1'),
      assistant('a1', ...load('c1', 'writing', skillText('writing', 12_000))),
      user('u2'),
      assistant('a2', ...load('c2', 'writing', 'Loading "writing" failed unexpectedly. Proceed without it or try again.')),
    ];
    expect(outputs(capToolResultSize(messages))[0]).toBe(skillText('writing', 12_000));
  });
});

describe('capToolResultSize — only genuine loads are exempt', () => {
  const body = skillText('writing', 12_000);

  it.each<[string, CompactionMessagePart[]]>([
    ['an SDK read', [sdk('tool-read_page', 'c1', { name: 'writing' }, body)]],
    ['a dispatched read', [sdk('tool-execute_tool', 'c1', { tool_name: 'web_fetch', parameters: { name: 'writing' } }, body)]],
    ['a canonical read', [
      { type: 'tool-call', toolCallId: 'c1', toolName: 'read_page', args: { name: 'writing' } },
      { type: 'tool-result', toolCallId: 'c1', result: body },
    ]],
    ['a read whose call id an earlier load_skill also used', [
      { type: 'tool-call', toolCallId: 'c1', toolName: 'load_skill', args: { name: 'writing' } },
      { type: 'tool-result', toolCallId: 'c1', result: 'No skill named "writing".' },
      { type: 'tool-result', toolCallId: 'c1', toolName: 'read_page', result: body },
    ]],
  ])('caps skill-looking text from %s', (_label, parts) => {
    const [last] = outputs(capToolResultSize([user('u1'), assistant('a1', ...parts)])).slice(-1);
    expect(JSON.stringify(last).length).toBeLessThanOrEqual(CAP);
  });

  it('caps a load_skill result that is not skill instructions', () => {
    const [out] = outputs(capToolResultSize([assistant('a1', ...direct('c1', 'writing', 'x'.repeat(20_000)))]));
    expect(JSON.stringify(out).length).toBeLessThanOrEqual(CAP);
  });

  it('does not count skill-looking text from another tool as a newer load', () => {
    const messages = [assistant('a1', ...direct('c1', 'writing', body), sdk('tool-read_page', 'c2', {}, body))];
    expect(outputs(capToolResultSize(messages))[0]).toBe(body);
  });
});

describe('capToolResultSize — stable and pure with skill loads', () => {
  const history = [
    user('u1'),
    assistant('a1', ...direct('c1', 'writing', skillText('writing', 12_000))),
    user('u2'),
    assistant('a2', ...direct('c2', 'writing', skillText('writing', 12_000)), sdk('tool-read_page', 'c3', {}, 'x'.repeat(20_000))),
    user('u3'),
  ];

  it('sends the same bytes for the same messages on the next turn, and does not cap twice', () => {
    const before = JSON.stringify(history);
    const now = capToolResultSize(history);
    const next = capToolResultSize([...history, assistant('a3', { type: 'text', text: 'ok' }), user('u4')]);
    expect(JSON.stringify(next.slice(0, history.length))).toBe(JSON.stringify(now));
    expect(JSON.stringify(capToolResultSize(now))).toBe(JSON.stringify(now));
    expect(JSON.stringify(history)).toBe(before);
  });
});

describe('buildModelContext — skill exemption and the token budget', () => {
  // 16,385-token window. The skill is near COMMAND_CONTENT_CHAR_LIMIT (60,000 characters, ~15k tokens).
  const small = { compaction: null, model: 'gpt-3.5', provider: 'openai', toolTokens: 0 };
  // 200,000-token window.
  const large = { compaction: null, model: 'claude-sonnet-4', provider: 'anthropic', toolTokens: 0 };
  const BIG_SKILL = skillText('writing', 59_000);
  const loadTurn = [user('u1'), assistant('a1', ...direct('c1', 'writing', BIG_SKILL), { type: 'text', text: 'done' }), user('u2')];

  it('still trims everything else when the context is too long, and keeps the skill whole', () => {
    const reads = Array.from({ length: 12 }, (_, i) => sdk('tool-read_page', `r${i}`, { pageId: `p${i}` }, 'x'.repeat(80_000)));
    const result = buildModelContext({
      ...large,
      systemPromptTokens: 1_000,
      messages: [user('u1'), assistant('a1', ...direct('c1', 'writing', BIG_SKILL), ...reads), user('u2')],
    });
    expect(result.emergencyTruncated).toBe(true);
    expect(result.usageRatio).toBeLessThan(0.45);
    expect(outputs(result.tailMessages)[0]).toBe(BIG_SKILL);
  });

  it('keeps the skill whole when it fits the window', () => {
    const result = buildModelContext({ ...large, systemPromptTokens: 1_000, messages: loadTurn });
    expect(outputs(result.tailMessages)).toEqual([BIG_SKILL]);
  });

  it('gives the exemption up when the skill alone would overflow the window, leaving a reload instruction', () => {
    const result = buildModelContext({ ...small, systemPromptTokens: 3_000, messages: loadTurn });
    const [skill] = outputs(result.tailMessages) as string[];
    expect(result.usageRatio).toBeLessThan(0.95);
    expect(JSON.stringify(skill).length).toBeLessThanOrEqual(CAP);
    expect(skill).toContain('call load_skill("writing")');
  });

  it('gives up the oldest skill first', () => {
    const messages = [
      user('u1'),
      assistant('a1', ...direct('c1', 'sheets', skillText('sheets', 40_000)), ...direct('c2', 'writing', skillText('writing', 30_000))),
      user('u2'),
    ];
    const result = buildModelContext({ ...small, systemPromptTokens: 0, messages });
    const [sheets, writing] = outputs(result.tailMessages) as string[];
    expect(JSON.stringify(sheets).length).toBeLessThanOrEqual(CAP);
    expect(writing).toBe(skillText('writing', 30_000));
    expect(result.usageRatio).toBeLessThan(0.95);
  });
});
