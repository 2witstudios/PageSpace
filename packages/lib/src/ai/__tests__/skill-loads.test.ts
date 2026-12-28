/**
 * #3539: only a successful load is in force. A success followed by a failed reload, called
 * directly and through execute_tool, at every step in this package that shortens a transcript.
 */
import { describe, expect, it } from 'vitest';
import {
  buildModelContext,
  capToolResultSize,
  trimTailSteps,
  type CompactionMessage,
  type CompactionMessagePart,
} from '../context-window';
import { estimateMessageTokens } from '../../monitoring/ai-context-calculator';
import { newestSkillLoads, skillLoad, skillLoadsIn } from '../skill-loads';
import { DEFAULT_ELIDABLE_TOOLS, elideStaleToolOutputs, type ElisionMessage } from '../tool-result-eliding';

const skillText = (name: string, chars: number) =>
  `<skill_instructions name="${name}">\n${'step\n'.repeat(Math.ceil(chars / 5))}</skill_instructions>\n\n` +
  `Follow these instructions for the current task.`;
const BODY = skillText('writing', 12_000);
/** Longer than the 200 characters under which a payload is never stubbed. */
const FAILURE = `Loading "writing" failed unexpectedly. Proceed without it or try again. ${'detail '.repeat(40)}`;

type Load = (id: string, output: unknown) => CompactionMessagePart[];
const sdk = (toolName: string, input: unknown): Load => (id, output) => [
  { type: `tool-${toolName}`, toolCallId: id, input, output },
];
const canonical = (toolName: string, args: unknown): Load => (id, result) => [
  { type: 'tool-call', toolCallId: id, toolName, args },
  { type: 'tool-result', toolCallId: id, toolName, result },
];
const DISPATCH = { tool_name: 'load_skill', parameters: { name: 'writing' } };
const LOADS: Array<[string, Load]> = [
  ['direct', sdk('load_skill', { name: 'writing' })],
  ['through execute_tool', sdk('execute_tool', DISPATCH)],
  ['canonical, direct', canonical('load_skill', { name: 'writing' })],
  ['canonical, through execute_tool', canonical('execute_tool', DISPATCH)],
];
const PAIRS = LOADS.flatMap(([successLabel, success]) =>
  LOADS.map(([failureLabel, failure]) => [successLabel, failureLabel, success, failure] as const),
);

const user = (id: string): CompactionMessage => ({ id, role: 'user', parts: [{ type: 'text', text: 'go' }] });
const assistant = (id: string, ...parts: CompactionMessagePart[]): CompactionMessage => ({ id, role: 'assistant', parts });
const read = (id: string) => sdk('read_page', { pageId: id })(id, 'x'.repeat(8_000));

const outputOf = (messages: ReadonlyArray<{ parts?: ReadonlyArray<Record<string, unknown> | CompactionMessagePart> }>, id: string): unknown => {
  for (const message of messages) {
    for (const part of (message.parts ?? []) as CompactionMessagePart[]) {
      if (part.toolCallId === id && part.type !== 'tool-call') return part.result ?? part.output;
    }
  }
  return undefined;
};

const elide = (messages: CompactionMessage[], boundary: number) =>
  elideStaleToolOutputs(messages as ElisionMessage[], {
    elisionBoundaryTurnIndex: boundary,
    minOutputChars: 100,
    elidableTools: new Set(DEFAULT_ELIDABLE_TOOLS),
    writeTools: new Set(),
  });

describe.each(PAIRS)('a success (%s), then a failed reload (%s)', (_s, _f, success, failure) => {
  const steps = [...success('ok', BODY), ...read('r1'), ...failure('bad', FAILURE), ...read('r2'), ...read('r3')];
  const history = [user('u1'), assistant('a1', ...steps, { type: 'text', text: 'done' }), user('u2')];

  it('capToolResultSize leaves the success whole', () => {
    expect(outputOf(capToolResultSize(history), 'ok')).toBe(BODY);
  });

  it.each([true, false])('trimTailSteps leaves the success whole and gives up the failure (dropWholeMessages: %s)', (dropWholeMessages) => {
    const trimmed = trimTailSteps(history, 100, { dropWholeMessages });
    expect(outputOf(trimmed, 'ok')).toBe(BODY);
    expect(outputOf(trimmed, 'bad')).not.toBe(FAILURE);
  });

  it('the forced cut in buildModelContext leaves the success whole', () => {
    const { tailMessages } = buildModelContext({
      messages: history,
      compaction: null,
      model: 'gpt-4o',
      systemPromptTokens: 0,
      toolTokens: 0,
      forceHardCut: true,
      contextWindowOverride: 8_000,
    });
    expect(outputOf(tailMessages, 'ok')).toBe(BODY);
    expect(outputOf(tailMessages, 'r1')).not.toBe('x'.repeat(8_000));
  });

  it('elideStaleToolOutputs leaves the success whole', () => {
    const turns = [user('u1'), assistant('a1', ...success('ok', BODY)), user('u2'), assistant('a2', ...failure('bad', FAILURE)), user('u3')];
    expect(outputOf(elide(turns, 2), 'ok')).toBe(BODY);
  });
});

describe('a failed load is ordinary tool output', () => {
  it('is elided like any stale read, even as the only load', () => {
    const turns = [user('u1'), assistant('a1', ...LOADS[0][1]('bad', FAILURE)), user('u2')];
    expect(outputOf(elide(turns, 1), 'bad')).toContain('[output elided');
  });

  it('is not described as skill instructions when the trim stubs it', () => {
    const turn = assistant('a1', ...LOADS[0][1]('bad', FAILURE), ...read('r1'));
    const tail = [user('u1'), turn];
    // Just over budget, so stubbing the failure is enough and nothing is dropped.
    const budget = tail.reduce((sum, m) => sum + estimateMessageTokens(m as Parameters<typeof estimateMessageTokens>[0]), 0) - 10;
    const stub = String(outputOf(trimTailSteps(tail, budget, { dropWholeMessages: false }), 'bad'));
    expect(stub).toContain('load_skill output removed');
  });
});

describe('a superseded load', () => {
  it.each(LOADS)('is stubbed by the trim with the call that restores it (%s)', (_label, load) => {
    const turn = assistant('a1', ...load('old', BODY), ...load('new', BODY), ...read('r1'));
    const trimmed = trimTailSteps([user('u1'), turn], 6_000, { dropWholeMessages: false });
    expect(String(outputOf(trimmed, 'old'))).toContain('call load_skill again');
    expect(outputOf(trimmed, 'new')).toBe(BODY);
  });

  it('is elided when the newer load came through execute_tool', () => {
    const turns = [user('u1'), assistant('a1', ...LOADS[0][1]('old', BODY)), user('u2'), assistant('a2', ...LOADS[1][1]('new', BODY))];
    const elided = elide(turns, 2);
    expect(outputOf(elided, 'old')).toContain('[output elided');
    expect(outputOf(elided, 'new')).toBe(BODY);
  });
});

describe('a load whose text was already cut or stubbed', () => {
  const direct = LOADS[0][1];
  /** What the history cap leaves of a superseded load. */
  const cut = outputOf(capToolResultSize([assistant('a', ...direct('old', BODY), ...direct('new', BODY))]), 'old') as string;
  const stubs: Array<[string, unknown]> = [
    ['elision', outputOf(elide([assistant('a', ...direct('old', BODY), ...direct('new', BODY))], 1), 'old')],
    ['the trim', outputOf(trimTailSteps([user('u'), assistant('a', ...direct('old', BODY), ...direct('new', BODY), ...read('r'))], 6_000, { dropWholeMessages: false }), 'old')],
  ];

  it('is recognised as a load, but not a whole one, when the history cap cut it', () => {
    expect(cut).toContain('Only the start of this skill');
    expect(skillLoad('load_skill', { name: 'writing' }, cut)).toEqual({ name: 'writing', whole: false });
    expect(skillLoad('load_skill', { name: 'writing' }, BODY)).toEqual({ name: 'writing', whole: true });
  });

  it.each(stubs)('is no load at all once stubbed by %s', (_label, stub) => {
    expect(stub).not.toBe(BODY);
    expect(skillLoad('load_skill', { name: 'writing' }, stub)).toBeUndefined();
  });

  it('never replaces an earlier whole one, and is still the one kept when there is no whole one', () => {
    const active = (...outputs: string[]) =>
      newestSkillLoads(skillLoadsIn([assistant('a', ...outputs.flatMap((output, i) => direct(`c${i}`, output)))]));
    expect(active(BODY, cut)).toEqual(['0:0']);
    expect(active(cut, BODY)).toEqual(['0:1']);
    expect(active(cut, cut)).toEqual(['0:1']);
  });
});
