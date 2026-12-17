import { describe, expect, it } from 'vitest';
import type { Transcript, TranscriptMessage, TranscriptPart } from '../lib/agent-quality-metrics/metrics';
import { bootstrap, calibration, cohensKappa, hashString, mean, seededRandom, setF1 } from '../lib/eval-harness/stats';
import { findFailingTurns, splitAtTurn, turnMetrics, failureTypesOf } from '../lib/eval-harness/turns';
import { candidateCases, selectCases, type ReplayCase } from '../lib/eval-harness/cases';
import { compareVariants, isEngaged, scoreRun, summarizeCase, summarizeVariant, type ReplayRun } from '../lib/eval-harness/score';

let seq = 0;
const text = (t: string): TranscriptPart => ({ type: 'text', text: t });
const call = (name: string, input: unknown, result: { output?: unknown; errorText?: string } = { output: { success: true } }): TranscriptPart => ({
  type: `tool-${name}`,
  toolName: name,
  toolCallId: `c${++seq}`,
  input,
  ...(result.errorText !== undefined ? { state: 'output-error', errorText: result.errorText } : { state: 'output-available', output: result.output }),
});
const exec = (toolName: string, parameters: unknown) => call('execute_tool', { tool_name: toolName, parameters });
const user = (t: string): TranscriptMessage => ({ id: `u${++seq}`, role: 'user', parts: [text(t)] });
const assistant = (...parts: Array<TranscriptPart | string>): TranscriptMessage => ({
  id: `a${++seq}`,
  role: 'assistant',
  parts: parts.map((p) => (typeof p === 'string' ? text(p) : p)),
});
const META: Omit<Transcript, 'messages'> = {
  id: 'conv',
  source: 'page',
  agentId: 'agent',
  agentTitle: 'Writer',
  model: 'glm-5.3',
  driveName: 'Drive',
  enabledTools: [],
};
const transcript = (id: string, messages: TranscriptMessage[]): Transcript => ({ ...META, id, messages });

// ---------------------------------------------------------------------------
// stats
// ---------------------------------------------------------------------------

describe('stats', () => {
  it('seededRandom should be deterministic per seed and in [0, 1)', () => {
    const a = seededRandom(7);
    const b = seededRandom(7);
    const xs = Array.from({ length: 50 }, () => a());
    expect(xs).toEqual(Array.from({ length: 50 }, () => b()));
    expect(xs.every((x) => x >= 0 && x < 1)).toBe(true);
  });

  it('hashString should be stable', () => {
    expect(hashString('abc')).toBe(hashString('abc'));
    expect(hashString('abc')).not.toBe(hashString('abd'));
  });

  it('bootstrap should bracket the estimate and be reproducible', () => {
    const values = [0, 1, 1, 0, 1, 1, 1, 0, 1, 1];
    const ci = bootstrap(values, mean, { seed: 3 });
    expect(ci.estimate).toBeCloseTo(0.7);
    expect(ci.low!).toBeLessThanOrEqual(0.7);
    expect(ci.high!).toBeGreaterThanOrEqual(0.7);
    expect(bootstrap(values, mean, { seed: 3 })).toEqual(ci);
  });

  it('bootstrap given no units should report no interval', () => {
    expect(bootstrap([], mean)).toEqual({ estimate: null, low: null, high: null, n: 0 });
  });

  it('calibration given perfectly calibrated bins should have ECE 0', () => {
    const preds = [
      ...Array.from({ length: 4 }, (_, i) => ({ confidence: 0.75, correct: i < 3 })),
      ...Array.from({ length: 2 }, (_, i) => ({ confidence: 0.25, correct: i < 0 + 0.5 })),
    ];
    const { ece } = calibration(preds, 4);
    expect(ece).toBeCloseTo(0.25 * (2 / 6), 5);
    expect(calibration([{ confidence: 0.9, correct: true }, { confidence: 0.9, correct: false }], 10).ece).toBeCloseTo(0.4);
  });

  it('setF1 should treat two empty sets as perfect', () => {
    expect(setF1(new Set(), new Set())).toBe(1);
    expect(setF1(new Set(['a']), new Set())).toBe(0);
    expect(setF1(new Set(['a', 'b']), new Set(['a']))).toBeCloseTo(2 / 3);
  });

  it('cohensKappa should be 1 for identical labels and ~0 for chance', () => {
    expect(cohensKappa(['a', 'b', 'a'], ['a', 'b', 'a'])).toBe(1);
    expect(cohensKappa(['a', 'a', 'b', 'b'], ['a', 'b', 'a', 'b'])).toBeCloseTo(0);
    expect(cohensKappa([], [])).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// turns
// ---------------------------------------------------------------------------

describe('turn-level failures', () => {
  const messages = [
    user('make a page'),
    assistant(call('create_page', { title: 'A', driveId: 'd' }), 'Created it.'),
    user('now list agents'),
    assistant(exec('list_agents', { driveId: 'd' }), 'Here they are.'),
    user('write the plan'),
    assistant("I've written the plan to the page."),
  ];

  it('splitAtTurn should return the prefix through the user message and its response', () => {
    const { prefix, response } = splitAtTurn(messages, 1);
    expect(prefix).toHaveLength(3);
    expect(prefix.at(-1)?.role).toBe('user');
    expect(response).toHaveLength(1);
    expect(() => splitAtTurn(messages, 3)).toThrow(RangeError);
  });

  it('should attribute each failure to the turn that caused it', () => {
    const failing = findFailingTurns(transcript('c1', messages));
    expect(failing.map((f) => [f.turn, f.failureTypes])).toEqual([
      [1, ['deferred-tool-mechanics']],
      [2, ['unverified-completion']],
    ]);
  });

  it('given an earlier read, a later line edit in a new turn is not write-before-read', () => {
    const m = turnMetrics(META, [user('read'), assistant(call('read_page', { pageId: 'p' }), 'ok'), user('edit')], [
      assistant(call('replace_lines', { pageId: 'p', startLine: 1, endLine: 2, content: 'x' }), 'Edited.'),
    ]);
    expect(m.writesBeforeRead).toBe(0);
    expect(failureTypesOf(m)).toEqual([]);
  });

  it('given a capability denial while the tool was used earlier, flags false-cant', () => {
    const m = turnMetrics(META, [user('search'), assistant(call('web_search', { query: 'x' }), 'found'), user('search again')], [
      assistant("I can't search the web."),
    ]);
    expect(failureTypesOf(m)).toContain('false-cant');
  });
});

// ---------------------------------------------------------------------------
// cases
// ---------------------------------------------------------------------------

describe('case selection', () => {
  const convs = Array.from({ length: 6 }, (_, i) =>
    transcript(`conv-${i}`, [
      user('go'),
      assistant(exec('list_agents', { driveId: 'd' }), 'ok'),
      user('write it'),
      assistant("I've written it."),
    ]),
  );

  it('should find candidates without carrying user text', () => {
    const candidates = candidateCases(convs);
    expect(candidates).toHaveLength(12);
    expect(JSON.stringify(candidates)).not.toContain('write it');
  });

  it('should sample per type, one case per conversation, deterministically', () => {
    const candidates = candidateCases(convs);
    const picked = selectCases(candidates, { perType: 2, seed: 1 });
    expect(new Set(picked.map((c) => c.conversationId)).size).toBe(picked.length);
    expect(picked.filter((c) => c.failureTypes.includes('deferred-tool-mechanics')).length).toBeGreaterThanOrEqual(2);
    expect(picked.filter((c) => c.failureTypes.includes('unverified-completion')).length).toBeGreaterThanOrEqual(2);
    expect(selectCases(candidates, { perType: 2, seed: 1 })).toEqual(picked);
  });
});

// ---------------------------------------------------------------------------
// scoring
// ---------------------------------------------------------------------------

describe('replay scoring', () => {
  const prefix = [user('list the agents')];
  const replayCase: ReplayCase = {
    id: 'conv#0',
    conversationId: 'conv',
    turn: 0,
    failureTypes: ['deferred-tool-mechanics'],
    agentId: 'agent',
    agentTitle: 'Writer',
    model: 'glm-5.3',
    original: { toolCalls: 1, toolErrors: 0, executeWithoutSelect: 1, emptyArgCalls: 0, identicalRetryStreaks: 0, capabilityDenialsWithToolPresent: 0, claimsWithoutWrite: 0, writesBeforeRead: 0, duplicateCreatePage: 0, loadSkillCalls: 0, gaveUpOnGap: 0 },
  };
  const run = (variant: string, parts: TranscriptPart[], over: Partial<ReplayRun> = {}): ReplayRun => ({
    caseId: 'conv#0',
    variant,
    run: 0,
    model: 'glm-5.3',
    parts,
    usage: { inputTokens: 1000, outputTokens: 100, cachedInputTokens: 0 },
    latencyMs: 2000,
    steps: 2,
    finishReason: 'stop',
    executor: { exact: 1, similar: 0, stub: 0 },
    ...over,
  });

  it('given a replay that loads the schema first, should pass', () => {
    const scored = scoreRun(replayCase, META, prefix, run('b', [
      call('tool_search', { query: 'select:list_agents' }, { output: { tools: [{ name: 'list_agents' }] } }),
      exec('list_agents', { driveId: 'd' }),
      text('Three agents.'),
    ]));
    expect(scored).toMatchObject({ fixed: { 'deferred-tool-mechanics': true }, engaged: true, passed: true });
  });

  it('given a replay that repeats the failure, should fail that assertion', () => {
    const scored = scoreRun(replayCase, META, prefix, run('a', [exec('list_agents', { driveId: 'd' }), text('Three agents.')]));
    expect(scored).toMatchObject({ fixed: { 'deferred-tool-mechanics': false }, passed: false });
  });

  it('given a replay that does nothing, should not count as fixed', () => {
    expect(scoreRun(replayCase, META, prefix, run('a', [])).passed).toBe(false);
    expect(scoreRun(replayCase, META, prefix, run('a', [text('hi')], { error: 'rate limited' })).passed).toBe(false);
  });

  it('isEngaged should accept a turn that pauses on ask_user', () => {
    expect(isEngaged({ parts: [call('ask_user', { question: 'which?' })] })).toBe(true);
    expect(isEngaged({ parts: [call('read_page', { pageId: 'p' })] })).toBe(false);
  });

  it('should summarize variants and compare them paired by case', () => {
    const good = scoreRun(replayCase, META, prefix, run('b', [
      call('tool_search', { query: 'select:list_agents' }, { output: { tools: [{ name: 'list_agents' }] } }),
      exec('list_agents', { driveId: 'd' }),
      text('ok'),
    ], { usage: { inputTokens: 800, outputTokens: 100, cachedInputTokens: 0 } }));
    const bad = scoreRun(replayCase, META, prefix, run('a', [exec('list_agents', { driveId: 'd' }), text('ok')]));
    const caseA = summarizeCase(replayCase, [bad]);
    const caseB = summarizeCase(replayCase, [good]);
    const summary = summarizeVariant('b', [caseB], [good]);
    expect(summary.passRate.estimate).toBe(1);
    expect(summary.byType['deferred-tool-mechanics'].cases).toBe(1);
    const cmp = compareVariants('b', 'a', [caseB], [caseA]);
    expect(cmp.pairedCases).toBe(1);
    expect(cmp.passRateDelta.estimate).toBe(1);
    expect(cmp.byType['deferred-tool-mechanics'].estimate).toBe(1);
    expect(cmp.inputTokensDelta.estimate).toBe(-200);
  });
});
