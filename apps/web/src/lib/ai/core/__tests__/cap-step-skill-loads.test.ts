import { describe, it } from 'vitest';
import type { ModelMessage } from 'ai';
import { assert } from '@/test/riteway';
import { capStepToolPayloads, KEEP_RECENT_RESULT_STEPS, TOOL_PAYLOAD_MAX_CHARS } from '../cap-step-tool-payloads';
import { estimateModelMessagesTokens, trimModelMessagesToBudget } from '../context-overflow-trim';
import { buildSkillLoadResult, COMMAND_CONTENT_CHAR_LIMIT } from '../command-processor';

const skill = (name: string, chars = COMMAND_CONTENT_CHAR_LIMIT - 100) =>
  buildSkillLoadResult({
    commandId: `cmd-${name}`,
    trigger: name,
    label: name,
    scope: 'builtin',
    description: name,
    entryPage: null,
    children: [],
    dynamicContent: 'r'.repeat(chars),
  });

const step = (id: string, toolName: string, input: unknown, value: string): ModelMessage[] => [
  { role: 'assistant', content: [{ type: 'tool-call', toolCallId: id, toolName, input }] },
  { role: 'tool', content: [{ type: 'tool-result', toolCallId: id, toolName, output: { type: 'text', value } }] },
];
const direct = (id: string, name: string) => step(id, 'load_skill', { name }, skill(name));
const dispatched = (id: string, name: string) =>
  step(id, 'execute_tool', { tool_name: 'load_skill', parameters: { name } }, skill(name));

const BIG = 'x'.repeat(TOOL_PAYLOAD_MAX_CHARS * 2);
const reads = (count: number) =>
  Array.from({ length: count }, (_, i) => step(`read-${i}`, 'read_page', { pageId: `p${i}` }, BIG)).flat();
const later = reads(KEEP_RECENT_RESULT_STEPS + 1);
const user: ModelMessage = { role: 'user', content: 'go' };

const outputOf = (messages: ModelMessage[], id: string): string | undefined => {
  for (const message of messages) {
    if (message.role !== 'tool') continue;
    for (const part of message.content) {
      if (part.type === 'tool-result' && part.toolCallId === id && part.output.type === 'text') return part.output.value;
    }
  }
  return undefined;
};

describe('capStepToolPayloads — skill loads', () => {
  it('never caps the newest load of each skill, direct or dispatched', () => {
    const capped = capStepToolPayloads([user, ...direct('s1', 'writing'), ...dispatched('s2', 'sheets'), ...later]);
    assert({
      given: 'two large skills loaded many steps ago, one through execute_tool, and large reads after them',
      should: 'keep both skills whole while still capping the older read',
      actual: [outputOf(capped, 's1') === skill('writing'), outputOf(capped, 's2') === skill('sheets'), outputOf(capped, 'read-0') === BIG],
      expected: [true, true, false],
    });
  });

  it('caps a superseded load and names the call that restores it', () => {
    for (const load of [direct, dispatched]) {
      const capped = capStepToolPayloads([user, ...load('s1', 'writing'), ...load('s2', 'writing'), ...later]);
      const older = outputOf(capped, 's1') ?? '';
      assert({
        given: 'an older load of a skill that was loaded again',
        should: 'stub the older one with a load_skill instruction and keep the newer one whole',
        actual: [older.length < 500, older.includes('call load_skill("writing")'), outputOf(capped, 's2') === skill('writing')],
        expected: [true, true, true],
      });
    }
  });

  it('caps another tool whose output looks like skill instructions', () => {
    const forged = [
      ...step('f1', 'web_fetch', { name: 'writing' }, skill('writing')),
      ...step('f2', 'execute_tool', { tool_name: 'web_fetch', parameters: { name: 'writing' } }, skill('writing')),
    ];
    const capped = capStepToolPayloads([user, ...direct('s1', 'writing'), ...forged, ...later]);
    assert({
      given: 'skill-looking text from other tools after a genuine load',
      should: 'cap the look-alikes and keep the genuine load',
      actual: ['f1', 'f2', 's1'].map((id) => outputOf(capped, id) === skill('writing')),
      expected: [false, false, true],
    });
  });

  it('is pure and sends stable bytes from step to step', () => {
    const messages = [user, ...direct('s1', 'writing'), ...later];
    const before = JSON.stringify(messages);
    const now = capStepToolPayloads(messages);
    const next = capStepToolPayloads([...messages, ...step('small', 'read_page', {}, 'ok')]);
    assert({
      given: 'the same transcript one step later',
      should: 'leave the input alone and keep the bytes up to the skill load identical',
      actual: [JSON.stringify(messages) === before, JSON.stringify(next.slice(0, 3)) === JSON.stringify(now.slice(0, 3))],
      expected: [true, true],
    });
  });

  it('leaves the overflow cut in charge of the budget', () => {
    const budget = 30_000;
    const capped = capStepToolPayloads([user, ...direct('s1', 'writing'), ...later]);
    const cut = trimModelMessagesToBudget(capped, budget);
    assert({
      given: 'a skill near the 60,000-character limit and reads that overflow the budget',
      should: 'start over budget, end within it, and keep the skill whole',
      actual: [
        estimateModelMessagesTokens(capped) > budget,
        estimateModelMessagesTokens(cut) <= budget,
        outputOf(cut, 's1') === skill('writing'),
      ],
      expected: [true, true, true],
    });
  });
});

/** #3539: a failed reload is not a load. */
describe('a successful load, then a failed reload', () => {
  const FAILURE = `Loading "writing" failed unexpectedly. Proceed without it or try again. ${'detail '.repeat(40)}`;
  const failures: Array<[string, ModelMessage[]]> = [
    ['direct', step('bad', 'load_skill', { name: 'writing' }, FAILURE)],
    ['through execute_tool', step('bad', 'execute_tool', { tool_name: 'load_skill', parameters: { name: 'writing' } }, FAILURE)],
  ];
  const successes: Array<[string, ModelMessage[]]> = [
    ['direct', direct('ok', 'writing')],
    ['through execute_tool', dispatched('ok', 'writing')],
  ];
  const cases = successes.flatMap(([s, success]) => failures.map(([f, failure]) => [s, f, success, failure] as const));

  it.each(cases)('keeps the success whole at every step cut (success %s, failure %s)', (_s, _f, success, failure) => {
    const messages = [user, ...success, ...reads(1), ...failure, ...later];
    const capped = capStepToolPayloads(messages);
    const cut = trimModelMessagesToBudget(messages, 500);
    assert({
      given: 'a load, a failed reload of the same skill, large reads, and a budget nothing can meet',
      should: 'keep the instructions whole in the per-step cap and the overflow cut, which gives up the failure',
      actual: [outputOf(capped, 'ok') === skill('writing'), outputOf(cut, 'ok') === skill('writing'), outputOf(cut, 'bad') === FAILURE],
      expected: [true, true, false],
    });
  });

  it('gives up a superseded success, not the newest one before the failure', () => {
    const cut = trimModelMessagesToBudget(
      [user, ...direct('old', 'writing'), ...dispatched('ok', 'writing'), ...failures[0][1], ...later],
      500,
    );
    assert({
      given: 'two successful loads and then a failed one',
      should: 'keep only the second success whole',
      actual: [outputOf(cut, 'old') === skill('writing'), outputOf(cut, 'ok') === skill('writing')],
      expected: [false, true],
    });
  });

  it('does not hold on to a load that only ever failed', () => {
    const cut = trimModelMessagesToBudget([user, ...failures[0][1], ...later], 500);
    assert({
      given: 'a failed load and a budget nothing can meet',
      should: 'cut it like any other tool output',
      actual: outputOf(cut, 'bad') === FAILURE,
      expected: false,
    });
  });
});
