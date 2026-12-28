import { describe, expect, it } from 'vitest';
import {
  buildModelContext,
  planOldestFirstTrim,
  trimTailSteps,
  type CompactionMessage,
  type CompactionMessagePart,
  type TrimUnit,
} from '../context-window';
import { estimateMessageTokens } from '../../monitoring/ai-context-calculator';

/** given/should/actual/expected inside an existing `it` (the shared shim declares its own `it`). */
const assert = <T>({ given, should, actual, expected }: { given: string; should: string; actual: T; expected: T }) =>
  expect(actual, `Given ${given}: should ${should}`).toEqual(expected);

/** Last element (the lib's TS target predates Array.prototype.at). */
const last = <T>(items: readonly T[] | undefined): T | undefined => (items ? items[items.length - 1] : undefined);

const unit = (role: TrimUnit['role'], tokens: number, stubbedTokens = tokens, droppable = true): TrimUnit => ({
  role,
  tokens,
  stubbedTokens,
  droppable,
});

/** A genuine load_skill result (buildSkillLoadResult in apps/web). */
const skillBody = (name: string) =>
  `<skill_instructions name="${name}">\n${`${name} rules `.repeat(400)}\n</skill_instructions>`;

describe('planOldestFirstTrim', () => {
  it('keeps everything when nothing needs to go', () => {
    assert({
      given: 'no excess',
      should: 'keep every unit',
      actual: planOldestFirstTrim([unit('user', 10), unit('assistant', 100, 5)], 0),
      expected: ['keep', 'keep'],
    });
  });

  it('stubs the oldest step payloads before dropping anything', () => {
    // u0 a1 a2 a3 u4 a5 — u4 is the latest user message, a5 the newest step.
    const units = [unit('user', 10), unit('assistant', 100, 5), unit('assistant', 100, 5), unit('assistant', 100, 5), unit('user', 10), unit('assistant', 100, 5)];
    assert({
      given: 'an excess two stubs can cover',
      should: 'stub the two oldest steps and keep the rest',
      actual: planOldestFirstTrim(units, 150),
      expected: ['keep', 'stub', 'stub', 'keep', 'keep', 'keep'],
    });
  });

  it('drops the oldest units once stubbing is not enough, and keeps a user message first', () => {
    const units = [unit('user', 10), unit('assistant', 100, 50), unit('assistant', 100, 50), unit('user', 10), unit('assistant', 100, 50), unit('assistant', 100, 50)];
    assert({
      given: 'an excess larger than every possible stub',
      should: 'stub, then drop oldest first — never leaving an assistant step ahead of every user message',
      actual: planOldestFirstTrim(units, 230),
      expected: ['drop', 'drop', 'drop', 'keep', 'stub', 'keep'],
    });
  });

  it('never touches the latest user message or the newest step, even when the excess cannot be met', () => {
    const units = [unit('user', 10), unit('assistant', 1000, 900), unit('user', 5000), unit('assistant', 5000, 10)];
    assert({
      given: 'an excess nothing removable can cover',
      should: 'drop all it may and leave the latest user message and newest step as they are',
      actual: planOldestFirstTrim(units, 1_000_000),
      expected: ['drop', 'drop', 'keep', 'keep'],
    });
  });

  it('restores the user message ahead of an undroppable step, so a user message still comes first', () => {
    // u0 a1(active skill, undroppable) a2 u3(latest) a4(newest)
    const units = [unit('user', 100), unit('assistant', 50, 50, false), unit('assistant', 500, 400), unit('user', 10), unit('assistant', 10)];
    assert({
      given: 'an excess that would drop the first user message ahead of an undroppable step',
      should: 'keep that user message so the context never starts with an assistant step',
      actual: planOldestFirstTrim(units, 10_000),
      expected: ['keep', 'keep', 'drop', 'keep', 'keep'],
    });
  });

  it('after restoring that user message, keeps cutting so the reduction is still met', () => {
    // u0 a1(active skill, undroppable) a2(text-only, nothing to stub) u3(latest) a4(newest)
    const units = [unit('user', 1000), unit('assistant', 50, 50, false), unit('assistant', 500), unit('user', 10), unit('assistant', 10)];
    assert({
      given: 'an excess of 500 that dropping the first user message would meet, were it not needed ahead of the skill',
      should: 'restore the user message and drop the text-only step instead',
      actual: planOldestFirstTrim(units, 500),
      expected: ['keep', 'keep', 'drop', 'keep', 'keep'],
    });
  });

  it('stubs but never drops a unit marked not droppable', () => {
    const units = [unit('user', 10, 10, false), unit('assistant', 100, 50, false), unit('assistant', 100, 50), unit('user', 10, 10, false), unit('assistant', 100, 50)];
    assert({
      given: 'non-droppable units and an excess beyond stubbing',
      should: 'stub them but drop only droppable ones',
      actual: planOldestFirstTrim(units, 1000),
      expected: ['keep', 'stub', 'drop', 'keep', 'keep'],
    });
  });
});

// ── UI-message (CompactionMessage) dialect ────────────────────────────────────

const BIG = 'x'.repeat(4000); // ~1000 tokens

const toolStep = (n: number): CompactionMessagePart[] => [
  { type: 'step-start' },
  { type: 'tool-read_page', toolCallId: `c${n}`, toolName: 'read_page', input: { pageId: `p${n}`, filler: BIG }, output: { content: BIG } } as CompactionMessagePart,
];

const autonomousTurn = (id: string, steps: number, finalText: string): CompactionMessage => ({
  id,
  role: 'assistant',
  parts: [...Array.from({ length: steps }, (_, i) => toolStep(i)).flat(), { type: 'step-start' }, { type: 'text', text: finalText }],
});

const user = (id: string, text: string): CompactionMessage => ({ id, role: 'user', parts: [{ type: 'text', text }] });

const tokensOf = (messages: CompactionMessage[]) =>
  messages.reduce((sum, m) => sum + estimateMessageTokens(m as Parameters<typeof estimateMessageTokens>[0]), 0);

const toolParts = (message: CompactionMessage) => (message.parts ?? []).filter((p) => p.type.startsWith('tool-'));

describe('trimTailSteps', () => {
  it('trims inside a single autonomous assistant turn, oldest steps first', () => {
    const tail = [user('u1', 'do the big job'), autonomousTurn('a1', 10, 'all done'), user('u2', 'and now?')];
    const trimmed = trimTailSteps(tail, 6000, { dropWholeMessages: false });
    const a1 = trimmed[1];
    const firstTool = toolParts(a1)[0] as { input?: unknown; output?: unknown };
    assert({
      given: 'one user message, one 10-step tool turn, and a new user message over budget',
      should: 'keep all three messages, stub the oldest steps, keep the final reply text, and fit the budget',
      actual: {
        ids: trimmed.map((m) => m.id),
        oldestStubbed: typeof firstTool.output === 'string' && String(firstTool.output).includes('context window'),
        finalText: last(a1.parts),
        fits: tokensOf(trimmed) <= 6000,
        lastUserUntouched: trimmed[2] === tail[2],
      },
      expected: {
        ids: ['u1', 'a1', 'u2'],
        oldestStubbed: true,
        finalText: { type: 'text', text: 'all done' },
        fits: true,
        lastUserUntouched: true,
      },
    });
  });

  it('drops the oldest steps of the turn when stubbing is not enough, keeping its newest step', () => {
    const tail = [user('u1', 'go'), autonomousTurn('a1', 10, 'done')];
    const trimmed = trimTailSteps(tail, 400, { dropWholeMessages: false });
    assert({
      given: 'a budget too small for even the stubbed steps',
      should: 'drop the oldest steps, keep the user message and the newest step, and pair every result with its call',
      actual: {
        ids: trimmed.map((m) => m.id),
        newestKept: last(trimmed[1].parts),
        stepsLeft: (trimmed[1].parts ?? []).filter((p) => p.type === 'step-start').length < 11,
      },
      expected: { ids: ['u1', 'a1'], newestKept: { type: 'text', text: 'done' }, stepsLeft: true },
    });
  });

  it('stubs canonical tool-call args and tool-result results too', () => {
    const tail: CompactionMessage[] = [
      user('u1', 'go'),
      {
        id: 'a1',
        role: 'assistant',
        parts: [
          { type: 'step-start' },
          { type: 'tool-call', toolCallId: 'c1', toolName: 'read_page', args: { body: BIG } },
          { type: 'tool-result', toolCallId: 'c1', toolName: 'read_page', result: BIG },
          { type: 'step-start' },
          { type: 'text', text: 'done' },
        ],
      },
    ];
    const trimmed = trimTailSteps(tail, 1500, { dropWholeMessages: false });
    const [call, result] = (trimmed[1].parts ?? []).filter((p) => p.type === 'tool-call' || p.type === 'tool-result');
    assert({
      given: 'a canonical-dialect step with large args and result',
      should: 'replace both payloads with short stubs and keep the pair',
      actual: {
        argsShort: JSON.stringify(call.args).length < 300,
        resultShort: typeof result.result === 'string' && (result.result as string).length < 300,
        ids: [call.toolCallId, result.toolCallId],
      },
      expected: { argsShort: true, resultShort: true, ids: ['c1', 'c1'] },
    });
  });

  it('may drop whole older messages only when allowed to', () => {
    const tail = [user('u1', BIG), { id: 'a1', role: 'assistant', parts: [{ type: 'text', text: BIG }] } as CompactionMessage, user('u2', 'latest')];
    assert({
      given: 'old text-only messages over budget',
      should: 'leave them when whole messages may not be dropped, and drop them when they may',
      actual: [
        trimTailSteps(tail, 1500, { dropWholeMessages: false }).map((m) => m.id),
        trimTailSteps(tail, 1500, { dropWholeMessages: true }).map((m) => m.id),
      ],
      expected: [['u1', 'a1', 'u2'], ['u2']],
    });
  });
});

describe('buildModelContext — step-level hard cut (CHAT-7)', () => {
  it('cuts inside one huge autonomous turn at the hard threshold', () => {
    // gpt-3.5 → 16,385-token window. 30 steps × ~2,000 tokens ≈ 60k tokens: far over 0.95,
    // with only three messages, so the whole-turn cut (minTailMessages 6) cannot run.
    const messages = [user('u1', 'do the big job'), autonomousTurn('a1', 30, 'all done'), user('u2', 'continue')];
    const result = buildModelContext({ messages, compaction: null, model: 'gpt-3.5', provider: 'openai', systemPromptTokens: 0, toolTokens: 0 });
    assert({
      given: 'one user message, one 30-step tool turn and the active user message, far over the window',
      should: 'trim inside the assistant turn to the target ratio, keeping every message and the active turn',
      actual: {
        ids: result.tailMessages.map((m) => m.id),
        emergencyTruncated: result.emergencyTruncated,
        underTarget: result.usageRatio <= 0.4,
        lastUser: last(result.tailMessages) === messages[2],
      },
      expected: { ids: ['u1', 'a1', 'u2'], emergencyTruncated: true, underTarget: true, lastUser: true },
    });
  });

  it('leaves a conversation under the hard threshold untouched', () => {
    const messages = [user('u1', 'hi'), autonomousTurn('a1', 2, 'done'), user('u2', 'again')];
    const result = buildModelContext({ messages, compaction: null, model: 'claude-sonnet-4-5', provider: 'anthropic', systemPromptTokens: 0, toolTokens: 0 });
    assert({
      given: 'a small conversation',
      should: 'pass it through unchanged',
      actual: { same: result.tailMessages[1] === messages[1], emergencyTruncated: result.emergencyTruncated },
      expected: { same: true, emergencyTruncated: false },
    });
  });

  it('forces the hard cut below the thresholds and to the window the provider reported', () => {
    const messages = [
      user('u1', BIG),
      { id: 'a1', role: 'assistant', parts: [{ type: 'text', text: BIG }] } as CompactionMessage,
      user('u2', 'second'),
      autonomousTurn('a2', 6, 'done'),
      user('u3', 'latest'),
    ];
    // ~10k tokens: a fraction of the 200k window, so nothing would trigger on its own.
    const unforced = buildModelContext({ messages, compaction: null, model: 'claude-sonnet-4-5', provider: 'anthropic', systemPromptTokens: 0, toolTokens: 0 });
    const forced = buildModelContext({
      messages,
      compaction: null,
      model: 'claude-sonnet-4-5',
      provider: 'anthropic',
      systemPromptTokens: 0,
      toolTokens: 0,
      forceHardCut: true,
      contextWindowOverride: 8000,
    });
    assert({
      given: 'a provider that refused a prompt our estimate thought fit, with an 8k reported window',
      should: 'cut to the target ratio of the reported window, keep the active turn, and plan a compaction of the earlier turns',
      actual: {
        unforcedTouched: unforced.emergencyTruncated,
        forcedTruncated: forced.emergencyTruncated,
        fits: tokensOf(forced.tailMessages) <= 8000 * 0.4,
        last: last(forced.tailMessages)?.id,
        firstRole: forced.tailMessages[0]?.role,
        planReason: forced.compactionPlan?.reason,
        planCoversFirstTurn: forced.compactionPlan?.messagesToSummarize.map((m) => m.id).slice(0, 2),
      },
      expected: {
        unforcedTouched: false,
        forcedTruncated: true,
        fits: true,
        last: 'u3',
        firstRole: 'user',
        planReason: 'over-soft-threshold',
        planCoversFirstTurn: ['u1', 'a1'],
      },
    });
  });

  it('plans no compaction when the only turn is the active one', () => {
    const messages = [user('u1', 'go'), autonomousTurn('a1', 10, 'done')];
    const forced = buildModelContext({ messages, compaction: null, model: 'gpt-3.5', provider: 'openai', systemPromptTokens: 0, toolTokens: 0, forceHardCut: true });
    assert({
      given: 'a forced cut of a conversation that is a single turn',
      should: 'trim inside it and plan nothing to summarize',
      actual: { plan: forced.compactionPlan, ids: forced.tailMessages.map((m) => m.id) },
      expected: { plan: null, ids: ['u1', 'a1'] },
    });
  });
});

describe('trimTailSteps — history reloaded from the database (no step-start parts)', () => {
  // reconstructFromStructuredContent drops step-start parts, so a stored autonomous turn
  // arrives as one flat list of tool parts and text. Steps are inferred from the tool parts.
  const storedTurn = (id: string, steps: number, finalText: string): CompactionMessage => ({
    id,
    role: 'assistant',
    parts: [
      ...Array.from({ length: steps }, (_, i) => toolStep(i)[1]),
      { type: 'text', text: finalText },
    ],
  });

  it('still trims inside the turn, dropping its oldest tool steps and keeping the reply', () => {
    const tail = [user('u1', 'go'), storedTurn('a1', 10, 'done'), user('u2', 'next')];
    const trimmed = trimTailSteps(tail, 400, { dropWholeMessages: false });
    const kept = toolParts(trimmed[1]);
    assert({
      given: 'a stored 10-tool turn with no step boundaries and a tiny budget',
      should: 'keep every message, keep the reply text, and drop the oldest tool steps rather than none',
      actual: {
        ids: trimmed.map((m) => m.id),
        reply: last(trimmed[1].parts),
        fewerTools: kept.length < 10,
        newestToolKept: kept.length === 0 || (kept[kept.length - 1] as { toolCallId?: string }).toolCallId === 'c9',
      },
      expected: { ids: ['u1', 'a1', 'u2'], reply: { type: 'text', text: 'done' }, fewerTools: true, newestToolKept: true },
    });
  });

  it('never splits a canonical call from its result, even for parallel calls', () => {
    const tail: CompactionMessage[] = [
      user('u1', 'go'),
      {
        id: 'a1',
        role: 'assistant',
        parts: [
          { type: 'tool-call', toolCallId: 'p1', toolName: 'read_page', args: { body: BIG } },
          { type: 'tool-call', toolCallId: 'p2', toolName: 'read_page', args: { body: BIG } },
          { type: 'tool-result', toolCallId: 'p1', toolName: 'read_page', result: BIG },
          { type: 'tool-result', toolCallId: 'p2', toolName: 'read_page', result: BIG },
          { type: 'tool-call', toolCallId: 'q1', toolName: 'read_page', args: {} },
          { type: 'tool-result', toolCallId: 'q1', toolName: 'read_page', result: 'small' },
          { type: 'text', text: 'done' },
        ],
      },
    ];
    const trimmed = trimTailSteps(tail, 100, { dropWholeMessages: false });
    const ids = (trimmed[1].parts ?? []).filter((p) => p.type === 'tool-call' || p.type === 'tool-result').map((p) => `${p.type}:${p.toolCallId}`);
    const calls = ids.filter((i) => i.startsWith('tool-call')).map((i) => i.split(':')[1]).sort();
    const results = ids.filter((i) => i.startsWith('tool-result')).map((i) => i.split(':')[1]).sort();
    assert({
      given: 'two parallel canonical calls and their results, then one more call, over budget',
      should: 'drop the parallel pair together and keep every remaining result paired with its call',
      actual: { calls, results },
      expected: { calls: ['q1'], results: ['q1'] },
    });
  });
});

describe('trimTailSteps — active skill instructions', () => {
  const loadSkill = (n: number, name: string): CompactionMessagePart[] => [
    { type: 'step-start' },
    { type: 'tool-load_skill', toolCallId: `s${n}`, toolName: 'load_skill', input: { name }, output: skillBody(name) } as CompactionMessagePart,
  ];

  it('never stubs or drops the newest load of a skill, and points a superseded load at load_skill', () => {
    const turn: CompactionMessage = {
      id: 'a1',
      role: 'assistant',
      parts: [...loadSkill(0, 'writing'), ...toolStep(1), ...loadSkill(2, 'writing'), ...toolStep(3), ...toolStep(4), { type: 'step-start' }, { type: 'text', text: 'done' }],
    };
    const trimmed = trimTailSteps([user('u1', 'go'), turn], 300, { dropWholeMessages: true });
    const loads = (trimmed[1].parts ?? []).filter((p) => p.type === 'tool-load_skill') as Array<{ toolCallId: string; output: unknown }>;
    const newest = loads.find((p) => p.toolCallId === 's2');
    const older = loads.find((p) => p.toolCallId === 's0');
    assert({
      given: 'two loads of the same skill among large tool steps, and a budget nothing can meet',
      should: 'keep the newest load whole and leave any older one gone or stubbed with a load_skill pointer',
      actual: {
        newestWhole: JSON.stringify(newest?.output ?? '').includes('writing rules'),
        olderPointsToLoadSkill: older === undefined || String(older.output).includes('load_skill'),
      },
      expected: { newestWhole: true, olderPointsToLoadSkill: true },
    });
  });
});

describe('trimTailSteps — a skill loaded through execute_tool', () => {
  it('protects the newest dispatched load like a direct one', () => {
    const dispatchedLoad: CompactionMessagePart[] = [
      { type: 'step-start' },
      { type: 'tool-execute_tool', toolCallId: 'd1', toolName: 'execute_tool', input: { tool_name: 'load_skill', parameters: { name: 'writing' } }, output: skillBody('writing') } as CompactionMessagePart,
    ];
    const turn: CompactionMessage = {
      id: 'a1',
      role: 'assistant',
      parts: [...dispatchedLoad, ...toolStep(1), ...toolStep(2), { type: 'step-start' }, { type: 'text', text: 'done' }],
    };
    const trimmed = trimTailSteps([user('u1', 'go'), turn], 300, { dropWholeMessages: true });
    const load = (trimmed[1].parts ?? []).find((p) => (p as { toolCallId?: string }).toolCallId === 'd1') as { output?: unknown } | undefined;
    assert({
      given: 'a load_skill dispatched through execute_tool among large steps',
      should: 'keep its body whole',
      actual: JSON.stringify(load?.output ?? '').includes('writing rules'),
      expected: true,
    });
  });
});

describe('trimTailSteps and the forced cut — edge shapes', () => {
  const canonicalSkill = (id: string, toolName: string, args: unknown): CompactionMessage => ({
    id,
    role: 'assistant',
    parts: [
      { type: 'step-start' },
      { type: 'tool-call', toolCallId: `${id}c`, toolName, args },
      { type: 'tool-result', toolCallId: `${id}c`, toolName, result: skillBody('writing') },
      ...toolStep(1),
      ...toolStep(2),
      { type: 'step-start' },
      { type: 'text', text: 'done' },
    ],
  });
  const resultOf = (messages: CompactionMessage[], callId: string) =>
    (messages[1].parts ?? []).find((p) => p.type === 'tool-result' && p.toolCallId === callId)?.result;

  it('protects a canonical load_skill call and a canonical execute_tool dispatch of one', () => {
    const direct = trimTailSteps([user('u1', 'go'), canonicalSkill('a1', 'load_skill', { name: 'writing' })], 300, { dropWholeMessages: true });
    const dispatched = trimTailSteps(
      [user('u1', 'go'), canonicalSkill('a1', 'execute_tool', { tool_name: 'load_skill', parameters: { name: 'writing' } })],
      300,
      { dropWholeMessages: true },
    );
    const otherTool = trimTailSteps(
      [user('u1', 'go'), canonicalSkill('a1', 'execute_tool', { tool_name: 'read_page', parameters: { pageId: 'p' } })],
      300,
      { dropWholeMessages: true },
    );
    assert({
      given: 'canonical-dialect skill loads, direct and dispatched, and a dispatched non-skill read',
      should: 'keep both skill bodies whole and let the read be cut',
      actual: [
        String(resultOf(direct, 'a1c')).startsWith('<skill_instructions'),
        String(resultOf(dispatched, 'a1c')).startsWith('<skill_instructions'),
        String(resultOf(otherTool, 'a1c') ?? 'cut').startsWith('<skill_instructions'),
      ],
      expected: [true, true, false],
    });
  });

  it('returns the tail itself when it already fits, and tolerates messages with no parts', () => {
    const tail: CompactionMessage[] = [user('u1', 'hi'), { id: 'a1', role: 'assistant' }, user('u2', 'again')];
    const fits = trimTailSteps(tail, 100_000, { dropWholeMessages: true });
    const cut = trimTailSteps([...tail, autonomousTurn('a2', 4, 'done')], 500, { dropWholeMessages: true });
    assert({
      given: 'a tail under budget, and the same tail with a parts-less message over budget',
      should: 'return the same array, and cut without failing on the parts-less message',
      actual: { same: fits === tail, lastId: last(cut)?.id },
      expected: { same: true, lastId: 'a2' },
    });
  });

  it('leaves a part with no payload as it is when stubbing its step', () => {
    const turn: CompactionMessage = {
      id: 'a1',
      role: 'assistant',
      parts: [
        { type: 'step-start' },
        { type: 'tool-call', toolCallId: 'n1', toolName: 'list_pages' },
        { type: 'tool-result', toolCallId: 'n1', toolName: 'list_pages', result: BIG },
        { type: 'step-start' },
        { type: 'text', text: 'done' },
      ],
    };
    const trimmed = trimTailSteps([user('u1', 'go'), turn], 100, { dropWholeMessages: false });
    const call = (trimmed[1].parts ?? []).find((p) => p.type === 'tool-call');
    assert({
      given: 'a call with no args beside a large result',
      should: 'stub the result and leave the argument-less call untouched',
      actual: { args: call?.args, resultShort: String((trimmed[1].parts ?? []).find((p) => p.type === 'tool-result')?.result).length < 300 },
      expected: { args: undefined, resultShort: true },
    });
  });

  it('forces a cut of a tail with no user message without planning a compaction', () => {
    const forced = buildModelContext({
      messages: [autonomousTurn('a1', 6, 'done')],
      compaction: null,
      model: 'gpt-3.5',
      provider: 'openai',
      systemPromptTokens: 0,
      toolTokens: 0,
      forceHardCut: true,
    });
    assert({
      given: 'a forced cut of a tail holding only an assistant turn',
      should: 'plan nothing and still return the turn',
      actual: { plan: forced.compactionPlan, ids: forced.tailMessages.map((m) => m.id) },
      expected: { plan: null, ids: ['a1'] },
    });
  });

  it('carries the existing summary into a forced plan, and keeps a summary-over-cap plan', () => {
    const messages = [user('u1', BIG), { id: 'a1', role: 'assistant', parts: [{ type: 'text', text: BIG }] } as CompactionMessage, user('u2', 'latest')];
    const state = {
      summaryVersion: 4,
      compactedUpToMessageId: null,
      compactedUpToCreatedAt: null,
      summary: 'earlier summary',
      summaryTokens: 10,
      lastCompactedAt: null,
      summarizerModel: null,
    };
    const forced = buildModelContext({ messages, compaction: state, model: 'gpt-3.5', provider: 'openai', systemPromptTokens: 0, toolTokens: 0, forceHardCut: true });
    const overCap = buildModelContext({
      messages,
      compaction: { ...state, summaryTokens: 99_999 },
      model: 'gpt-3.5',
      provider: 'openai',
      systemPromptTokens: 0,
      toolTokens: 0,
      forceHardCut: true,
    });
    assert({
      given: 'a forced cut with a stored summary, and one whose summary is over its cap',
      should: 'plan an over-threshold compaction building on the summary, and leave the over-cap plan in charge',
      actual: [
        { reason: forced.compactionPlan?.reason, version: forced.compactionPlan?.currentSummaryVersion, previous: forced.compactionPlan?.previousSummary },
        overCap.compactionPlan?.reason,
      ],
      expected: [{ reason: 'over-soft-threshold', version: 4, previous: 'earlier summary' }, 'summary-over-cap'],
    });
  });
});

