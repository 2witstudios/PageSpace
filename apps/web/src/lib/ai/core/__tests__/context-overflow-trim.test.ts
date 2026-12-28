import { describe, it } from 'vitest';
import type { ModelMessage } from 'ai';
import { assert } from '@/test/riteway';
import {
  estimateModelMessagesTokens,
  overflowRecoveryBudget,
  trimModelMessagesToBudget,
} from '../context-overflow-trim';

const BIG = 'x'.repeat(8000); // ~2,000 tokens

const user = (text: string): ModelMessage => ({ role: 'user', content: [{ type: 'text', text }] });

/** One agent step: an assistant tool call and the tool message with its result. */
const step = (n: number, toolName = 'read_page'): ModelMessage[] => [
  { role: 'assistant', content: [{ type: 'tool-call', toolCallId: `c${n}`, toolName, input: { pageId: `p${n}`, body: BIG } }] },
  { role: 'tool', content: [{ type: 'tool-result', toolCallId: `c${n}`, toolName, output: { type: 'text', value: BIG } }] },
];

const reply = (text: string): ModelMessage => ({ role: 'assistant', content: [{ type: 'text', text }] });

const callIds = (messages: ModelMessage[]) =>
  messages.flatMap((m) =>
    Array.isArray(m.content)
      ? m.content.flatMap((p) => (p.type === 'tool-call' || p.type === 'tool-result' ? [`${p.type}:${p.toolCallId}`] : []))
      : [],
  );

describe('trimModelMessagesToBudget', () => {
  it('returns the same array when it already fits', () => {
    const messages = [user('hi'), ...step(1)];
    assert({
      given: 'messages under the budget',
      should: 'return them untouched',
      actual: trimModelMessagesToBudget(messages, 100_000) === messages,
      expected: true,
    });
  });

  it('stubs the oldest steps of the running turn first, keeping the newest step whole', () => {
    // The mid-run shape: the turn's user message, then the steps this turn has run.
    const messages = [user('do the job'), ...step(1), ...step(2), ...step(3), ...step(4)];
    const trimmed = trimModelMessagesToBudget(messages, 10_000);
    const firstResult = trimmed[2].content as Array<{ type: string; output?: { value?: unknown } }>;
    assert({
      given: 'a turn of four large steps over budget',
      should: 'keep every message and call/result pair, stub the oldest result, keep the newest step whole, and fit',
      actual: {
        count: trimmed.length,
        pairs: callIds(trimmed),
        oldestStubbed: String(firstResult[0].output?.value).includes('elided'),
        newestWhole: trimmed.at(-1) === messages.at(-1) && trimmed.at(-2) === messages.at(-2),
        fits: estimateModelMessagesTokens(trimmed) <= 10_000,
      },
      expected: {
        count: 9,
        pairs: callIds(messages),
        oldestStubbed: true,
        newestWhole: true,
        fits: true,
      },
    });
  });

  it('uses the write-tool stub for an edit, so the model never re-applies it', () => {
    const messages = [user('edit it'), ...step(1, 'replace_lines'), ...step(2)];
    const trimmed = trimModelMessagesToBudget(messages, 5_000);
    const result = (trimmed[2].content as Array<{ output?: { value?: unknown } }>)[0].output?.value;
    assert({
      given: 'an old replace_lines step that has to be stubbed',
      should: 'say the call already succeeded and must not be re-run',
      actual: String(result).includes('must NOT be re-run'),
      expected: true,
    });
  });

  it('drops the oldest steps when stubs are not enough, keeping the latest user message and newest step', () => {
    const messages = [user('old question'), reply('old answer'), user('do the job'), ...step(1), ...step(2), ...step(3), ...step(4)];
    const trimmed = trimModelMessagesToBudget(messages, 2_200);
    assert({
      given: 'a budget the stubbed steps still exceed',
      should: 'drop the earlier turn and the oldest steps, start with the latest user message, and keep the newest step whole',
      actual: {
        first: trimmed[0],
        newestWhole: trimmed.at(-1) === messages.at(-1),
        pairsIntact: callIds(trimmed).length % 2 === 0,
        fewerSteps: callIds(trimmed).length < callIds(messages).length,
      },
      expected: { first: messages[2], newestWhole: true, pairsIntact: true, fewerSteps: true },
    });
  });

  it('cuts history from an earlier huge turn before a new question (the pre-stream case)', () => {
    const messages = [user('first job'), ...step(1), ...step(2), ...step(3), reply('done'), user('next question')];
    const trimmed = trimModelMessagesToBudget(messages, 3_000);
    assert({
      given: 'an earlier autonomous turn and the new question over budget',
      should: 'keep the new question last and fit the budget',
      actual: { last: trimmed.at(-1), fits: estimateModelMessagesTokens(trimmed) <= 3_000, firstRole: trimmed[0].role },
      expected: { last: messages.at(-1), fits: true, firstRole: 'user' },
    });
  });
  it('keeps the completed-write warning when a cut context is cut again (execute_tool dispatcher)', () => {
    // An edit dispatched through execute_tool: the write is named only in the call's input.
    const dispatched: ModelMessage[] = [
      { role: 'assistant', content: [{ type: 'tool-call', toolCallId: 'w1', toolName: 'execute_tool', input: { tool_name: 'replace_lines', args: { body: BIG } } }] },
      { role: 'tool', content: [{ type: 'tool-result', toolCallId: 'w1', toolName: 'execute_tool', output: { type: 'text', value: BIG } }] },
    ];
    const messages = [user('edit it'), ...dispatched, ...step(2), ...step(3)];
    // prepareStep re-cuts the already-cut messages on every later step of the recovered call.
    const once = trimModelMessagesToBudget(messages, 6_000);
    const twice = trimModelMessagesToBudget([...once, ...step(4)], 6_000);
    const resultOf = (ms: ModelMessage[]) =>
      String((ms.find((m) => m.role === 'tool' && (m.content as Array<{ toolCallId: string }>)[0].toolCallId === 'w1')?.content as Array<{ output: { value: unknown } }> | undefined)?.[0].output.value);
    assert({
      given: 'a stubbed execute_tool write cut a second time',
      should: 'still tell the model the write must not be re-run',
      actual: [resultOf(once).includes('must NOT be re-run'), resultOf(twice).includes('must NOT be re-run')],
      expected: [true, true],
    });
  });

  it('never cuts the newest load of a skill: its instructions are the agent\'s active rules', () => {
    const skill: ModelMessage[] = [
      { role: 'assistant', content: [{ type: 'tool-call', toolCallId: 'k1', toolName: 'load_skill', input: { name: 'writing' } }] },
      { role: 'tool', content: [{ type: 'tool-result', toolCallId: 'k1', toolName: 'load_skill', output: { type: 'text', value: `<skill_instructions name="writing">\n${'writing rules '.repeat(600)}\n</skill_instructions>` } }] },
    ];
    const messages = [user('write it'), ...skill, ...step(2), ...step(3), ...step(4)];
    const trimmed = trimModelMessagesToBudget(messages, 500);
    const body = (trimmed.find((m) => m.role === 'tool' && (m.content as Array<{ toolCallId: string }>)[0].toolCallId === 'k1')?.content as Array<{ output: { value: unknown } }> | undefined)?.[0].output.value;
    assert({
      given: 'a skill load among large steps and a budget nothing can meet',
      should: 'keep the skill body whole',
      actual: String(body).startsWith('<skill_instructions'),
      expected: true,
    });
  });

  it('never drops a write the running turn already made, so the model does not repeat it', () => {
    // The running turn: its user message, then a page edit, then large reads.
    const messages = [user('edit then read'), ...step(1, 'replace_lines'), ...step(2), ...step(3), ...step(4)];
    const trimmed = trimModelMessagesToBudget(messages, 300);
    const ids = callIds(trimmed);
    assert({
      given: 'a budget nothing but the newest step can meet, mid-turn',
      should: 'keep the write call and its (stubbed) result while dropping older reads',
      actual: { writeCall: ids.includes('tool-call:c1'), writeResult: ids.includes('tool-result:c1'), olderReadDropped: !ids.includes('tool-call:c2') },
      expected: { writeCall: true, writeResult: true, olderReadDropped: true },
    });
  });

  it('protects a skill loaded through the execute_tool dispatcher too', () => {
    const skill: ModelMessage[] = [
      { role: 'assistant', content: [{ type: 'tool-call', toolCallId: 'k1', toolName: 'execute_tool', input: { tool_name: 'load_skill', parameters: { name: 'writing' } } }] },
      { role: 'tool', content: [{ type: 'tool-result', toolCallId: 'k1', toolName: 'execute_tool', output: { type: 'text', value: `<skill_instructions name="writing">\n${'writing rules '.repeat(600)}\n</skill_instructions>` } }] },
    ];
    const trimmed = trimModelMessagesToBudget([user('write it'), ...skill, ...step(2), ...step(3), ...step(4)], 500);
    const body = (trimmed.find((m) => m.role === 'tool' && (m.content as Array<{ toolCallId: string }>)[0].toolCallId === 'k1')?.content as Array<{ output: { value: unknown } }> | undefined)?.[0].output.value;
    assert({
      given: 'a dispatched skill load (execute_tool { tool_name, parameters }) and a budget nothing can meet',
      should: 'keep the skill body whole',
      actual: String(body).startsWith('<skill_instructions'),
      expected: true,
    });
  });

  it('keeps a system message where it was', () => {
    const messages: ModelMessage[] = [user('old'), reply(BIG), user('latest'), { role: 'system', content: 'mid-turn note' }, ...step(1)];
    const trimmed = trimModelMessagesToBudget(messages, 2_100);
    assert({
      given: 'a system message inside the running turn and a cut that drops the oldest turn',
      should: 'keep it after the latest user message, not move it to the front',
      actual: trimmed.map((m) => m.role),
      expected: ['user', 'system', 'assistant', 'tool'],
    });
  });
});

describe('overflowRecoveryBudget', () => {
  it('targets the compaction ratio of the smaller of our window and the reported limit, less the overhead', () => {
    assert({
      given: 'a 200k window, a reported 100k limit and 10k of system prompt and tools',
      should: 'return 40% of 100k minus 10k',
      actual: [
        overflowRecoveryBudget({ contextWindowTokens: 200_000, overheadTokens: 10_000, reportedLimitTokens: 100_000 }),
        overflowRecoveryBudget({ contextWindowTokens: 200_000, overheadTokens: 10_000 }),
        overflowRecoveryBudget({ contextWindowTokens: 8_000, overheadTokens: 10_000 }),
      ],
      expected: [30_000, 70_000, 0],
    });
  });
});
