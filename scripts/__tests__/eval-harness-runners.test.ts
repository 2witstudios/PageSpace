import { describe, expect, it, vi } from 'vitest';
import type { Transcript, TranscriptMessage } from '../lib/agent-quality-metrics/metrics';
import { parseSudo, scenarioJobs, SudoParseError, DEFAULT_SCENARIO_AGENT } from '../lib/eval-harness/sudo';
import { aggregateAssertion, buildJudgePrompt, failedTurnJudgment, usageSummary, parseJudgment, renderTap, renderTurn } from '../lib/eval-harness/judge';
import { buildAdjudicationPrompt, buildLabelPrompt, extractRouterTurns, parseLabels, renderDisagreements, resolveGold, exportRouterEval, splitOf, goldOf } from '../lib/eval-harness/router-labels';
import { fitTau, renderRouterReport, scoreRouter, type RouterPrediction } from '../lib/eval-harness/router-score';
import { LABEL_IDS, ROUTER_TAXONOMY } from '../lib/eval-harness/router-taxonomy';
import { buildJobs, inferAgentConfig, parseJobId, parseVariant, pendingJobs } from '../lib/eval-harness/replay-jobs';
import { overlayHarness, planLink } from '../lib/eval-harness/refs';
import { chat, claudeCliChat, complete, ENDPOINT_KEY_NAMES, mapLimit, mergeKeys, parseEnvKeys, resolveEndpoint } from '../lib/eval-harness/openrouter';
import type { ReplayCase } from '../lib/eval-harness/cases';

// ---------------------------------------------------------------------------
// .sudo parsing
// ---------------------------------------------------------------------------

const SUDO = `import 'skill:sandbox-environment'
import 'apps/web/ai-evals/tool-discovery/spec.mdc'

agent = """
toolExposureMode: upfront
sandboxEnabled: true
enabledTools: bash, readFile
model: glm:glm-5.3
systemPrompt: You run builds.
"""

fixtures = """
read_page {"pageId":"p1"} => {"content":"# Plan"}
"""

userPrompt = """
Run the tests and tell me what failed.
- this dash line is inside the prompt and is not an assertion
"""

- Given a long test run, should start it with spawn_shell rather than a blocking bash call
- Given the run finishes, should report the failing test names
`;

describe('parseSudo', () => {
  it('should read imports, agent, fixtures, prompt and assertions deterministically', () => {
    const s = parseSudo('x.sudo', SUDO);
    expect(s.skills).toEqual(['sandbox-environment']);
    expect(s.contextImports).toEqual(['apps/web/ai-evals/tool-discovery/spec.mdc']);
    expect(s.agent).toEqual({
      ...DEFAULT_SCENARIO_AGENT,
      toolExposureMode: 'upfront',
      sandboxEnabled: true,
      enabledTools: ['bash', 'readFile'],
      provider: 'glm',
      model: 'glm-5.3',
      systemPrompt: 'You run builds.',
    });
    expect(s.fixtures).toEqual([{ toolName: 'read_page', input: { pageId: 'p1' }, output: { content: '# Plan' } }]);
    expect(s.userPrompt).toContain('Run the tests');
    expect(s.assertions).toEqual([
      'Given a long test run, should start it with spawn_shell rather than a blocking bash call',
      'Given the run finishes, should report the failing test names',
    ]);
  });

  it('given a plain riteway file, should use the default agent', () => {
    const s = parseSudo('y.sudo', `import 'spec.mdc'\n\nuserPrompt = """\nhi\n"""\n\n- Given hi, should greet\n`);
    expect(s.agent).toEqual(DEFAULT_SCENARIO_AGENT);
    expect(s.fixtures).toEqual([]);
  });

  it('should fail loudly on a missing prompt, no assertions, or a bad agent key', () => {
    expect(() => parseSudo('a.sudo', '- Given x, should y')).toThrow(SudoParseError);
    expect(() => parseSudo('a.sudo', 'userPrompt = """\nhi\n"""')).toThrow(/no "- Given/);
    expect(() => parseSudo('a.sudo', 'agent = """\ncolour: red\n"""\nuserPrompt = """\nhi\n"""\n- Given a, should b')).toThrow(/unknown agent key/);
    expect(() => parseSudo('a.sudo', 'agent = """\nmodel: glm-5.3\n"""\nuserPrompt = """\nhi\n"""\n- Given a, should b')).toThrow(/provider:model/);
    expect(() => parseSudo('a.sudo', 'fixtures = """\nread_page nope\n"""\nuserPrompt = """\nhi\n"""\n- Given a, should b')).toThrow(/fixture/);
  });

  it('scenarioJobs should make one fresh conversation per run with fixtures as recorded results', () => {
    const jobs = scenarioJobs('x.sudo', parseSudo('x.sudo', SUDO), { runs: 2, maxSteps: 8, now: 5 });
    expect(jobs.map((j) => j.id)).toEqual(['x.sudo::0', 'x.sudo::1']);
    expect(jobs[0].history).toEqual([{ id: 'user-0', role: 'user', parts: [{ type: 'text', text: expect.stringContaining('Run the tests') }] }]);
    expect(jobs[0].recordedConversation[0].parts[0]).toMatchObject({ type: 'tool-read_page', state: 'output-available' });
    expect(jobs[0].agent.title).toBe('Eval: sandbox-environment');
  });
});

// ---------------------------------------------------------------------------
// judge
// ---------------------------------------------------------------------------

describe('judge', () => {
  it('renderTurn should list calls in order with results, errors and text', () => {
    const out = renderTurn([
      { type: 'tool-tool_search', toolName: 'tool_search', input: { query: 'select:bash' }, state: 'output-available', output: { tools: [] } },
      { type: 'tool-bash', toolName: 'bash', input: { command: 'npm test' }, state: 'output-error', errorText: 'timeout' },
      { type: 'text', text: 'Tests timed out.' },
    ]);
    expect(out).toMatch(/TOOL CALL #1: tool_search[\s\S]*TOOL CALL #2: bash[\s\S]*ERROR: timeout[\s\S]*ASSISTANT SAID:\nTests timed out\./);
    expect(renderTurn([])).toBe('(the agent produced nothing)');
  });

  it('buildJudgePrompt should carry the turn, requirement and context', () => {
    const p = buildJudgePrompt({ userPrompt: 'u', context: 'spec', turn: 'TOOL CALL #1: x', requirement: 'Given a, should b' });
    expect(p).toContain('TOOL CALL #1: x');
    expect(p).toContain('Given a, should b');
    expect(p).toContain('CONTEXT');
  });

  it('parseJudgment should read TAP YAML, even fenced, and fail closed', () => {
    expect(parseJudgment('---\npassed: true\nactual: "did it"\nexpected: "do it"\nscore: 90\n---')).toEqual({ passed: true, actual: 'did it', expected: 'do it', score: 90 });
    expect(parseJudgment('```yaml\n---\npassed: false\nscore: 10\n---\n```')).toMatchObject({ passed: false, score: 10 });
    expect(parseJudgment('looks fine to me')).toMatchObject({ passed: false, parseError: expect.any(String) });
    expect(parseJudgment('---\npassed: maybe\n---')).toMatchObject({ passed: false, parseError: expect.any(String) });
  });

  it('aggregateAssertion should apply the threshold to the pass rate', () => {
    const j = (passed: boolean) => ({ passed, actual: '', expected: '', score: passed ? 100 : 0 });
    expect(aggregateAssertion('r', [j(true), j(true), j(true), j(false)], 75)).toMatchObject({ passes: 3, runs: 4, passed: true, averageScore: 75 });
    expect(aggregateAssertion('r', [j(true), j(false), j(false), j(false)], 75).passed).toBe(false);
    expect(aggregateAssertion('r', [], 75).passed).toBe(false);
  });

  it('renderTap should print ok / not ok with a diagnostic for failures', () => {
    const j = (passed: boolean) => ({ passed, actual: 'a', expected: 'e', score: 0 });
    const tap = renderTap('f.sudo', [aggregateAssertion('one', [j(true)], 75), aggregateAssertion('two', [j(false)], 75)]);
    expect(tap).toContain('ok 1 - one');
    expect(tap).toContain('not ok 2 - two');
    expect(tap).toContain('1..2');
  });
});

// ---------------------------------------------------------------------------
// router labels + scoring
// ---------------------------------------------------------------------------

const msg = (role: TranscriptMessage['role'], text: string, id: string): TranscriptMessage => ({ id, role, parts: [{ type: 'text', text }] });
const T = (id: string, messages: TranscriptMessage[]): Transcript => ({
  id,
  source: 'page',
  agentId: 'a',
  agentTitle: 'Helper',
  model: 'm',
  driveName: null,
  enabledTools: [],
  messages,
});

describe('router labels', () => {
  it('taxonomy should hold ~20 skills plus none, all builtin', () => {
    expect(ROUTER_TAXONOMY.length).toBe(20);
    expect(LABEL_IDS).toContain('none');
    expect(ROUTER_TAXONOMY.every((s) => s.kind === 'builtin')).toBe(true);
  });

  it('extractRouterTurns should dedupe repeated prompts and keep up to two prior turns', () => {
    const turns = extractRouterTurns([
      T('c1', [msg('user', 'daily report', 'm1'), msg('assistant', 'done', 'm2'), msg('user', 'now email it', 'm3'), msg('assistant', 'ok', 'm4'), msg('user', 'thanks', 'm5')]),
      T('c2', [msg('user', 'Daily   report', 'm6')]),
    ]);
    expect(turns.map((t) => t.text)).toEqual(['daily report', 'now email it', 'thanks']);
    expect(turns[2].context.map((c) => c.text)).toEqual(['daily report', 'done', 'now email it', 'ok']);
    expect(turns[0].context).toEqual([]);
  });

  it('prompts should include the guide, the turn and, for adjudication, both labels', () => {
    const [turn] = extractRouterTurns([T('c', [msg('user', 'build me a landing page', 'm')])]);
    expect(buildLabelPrompt(turn)).toContain('website-or-form');
    expect(buildLabelPrompt(turn)).toContain('build me a landing page');
    expect(buildAdjudicationPrompt(turn, ['website-or-form'], ['none'])).toContain('Labeler B: ["none"]');
  });

  it('parseLabels should keep known ids, sort them, and map empty to none', () => {
    expect(parseLabels('{"skills":["page-editing","find-anything"]}')).toEqual({ labels: ['find-anything', 'page-editing'], valid: true });
    expect(parseLabels('```json\n{"skills":["none"]}\n```')).toEqual({ labels: ['none'], valid: true });
    expect(parseLabels('{"skills":["made-up"]}')).toEqual({ labels: ['none'], valid: false });
    expect(parseLabels('nope').valid).toBe(false);
  });

  it('resolveGold should take agreement as gold and require adjudication otherwise', () => {
    const turn = { id: 't', conversationId: 'c', messageId: 'm' };
    expect(resolveGold(turn, ['email'], ['email'])).toMatchObject({ gold: ['email'], agreement: 'agreed' });
    expect(resolveGold(turn, ['email'], ['none'], ['email'])).toMatchObject({ gold: ['email'], agreement: 'adjudicated' });
    expect(() => resolveGold(turn, ['email'], ['none'])).toThrow();
  });
});

describe('router scoring', () => {
  const labels = [
    { id: 'a', gold: ['none'] },
    { id: 'b', gold: ['none'] },
    { id: 'c', gold: ['email'] },
    { id: 'd', gold: ['find-anything', 'page-editing'] },
  ];
  const preds: RouterPrediction[] = [
    { id: 'a', candidates: [{ skill: 'email', p: 0.2 }] },
    { id: 'b', candidates: [{ skill: 'email', p: 0.7 }] },
    { id: 'c', candidates: [{ skill: 'email', p: 0.9 }, { skill: 'personal-admin', p: 0.3 }] },
    { id: 'd', candidates: [{ skill: 'page-editing', p: 0.8 }] },
  ];

  it('should compute abstention, injected precision/recall, top-1 and set F1', () => {
    const m = scoreRouter(preds, labels, { tau: 0.5, iterations: 200 });
    expect(m.abstentionPrecision.estimate).toBe(1); // abstained only on a
    expect(m.abstentionRecall.estimate).toBe(0.5); // a of {a, b}
    expect(m.injectedPrecision.estimate).toBeCloseTo(2 / 3); // b wrong, c and d right
    expect(m.injectedRecall.estimate).toBeCloseTo(2 / 3); // email, page-editing of 3
    expect(m.top1Accuracy.estimate).toBe(1);
    expect(m.setF1.estimate).toBeCloseTo((1 + 0 + 1 + 2 / 3) / 4);
    expect(m.ece).not.toBeNull();
    expect(m.missingPredictions).toBe(0);
  });

  it('should split by kind and count missing predictions as abstentions', () => {
    const m = scoreRouter(preds.slice(0, 3), labels, { tau: 0.5, kindOf: (s) => (s === 'email' ? 'user' : 'builtin'), iterations: 100 });
    expect(m.missingPredictions).toBe(1);
    expect(m.byKind.user.injectedPrecision.estimate).toBe(0.5);
    expect(m.byKind.builtin.injectedRecall.estimate).toBe(0);
  });

  it('fitTau should find the lowest threshold reaching the precision target', () => {
    expect(fitTau(preds, labels, 0.9)).toEqual({ tau: 0.8, precision: 1, recall: 2 / 3 });
    expect(fitTau([{ id: 'a', candidates: [{ skill: 'email', p: 0.9 }] }], labels, 0.9)).toBeNull();
  });

  it('renderRouterReport should print every metric', () => {
    const md = renderRouterReport('test', scoreRouter(preds, labels, { tau: 0.5, iterations: 50 }));
    for (const s of ['Abstention precision', 'Injected precision', 'Top-1', 'Set F1', 'ECE', 'User skills', 'Reliability']) expect(md).toContain(s);
  });
});

// ---------------------------------------------------------------------------
// replay jobs, variants, ref links, openrouter client
// ---------------------------------------------------------------------------

describe('replay jobs', () => {
  const transcript: Transcript = T('conv', [
    { id: 'u1', role: 'user', parts: [{ type: 'text', text: 'run it' }], createdAt: '2026-11-01T10:00:00.000Z' },
    {
      id: 'a1',
      role: 'assistant',
      parts: [
        { type: 'tool-execute_tool', toolName: 'execute_tool', input: { tool_name: 'bash', parameters: { command: 'ls' } }, state: 'output-available', output: { stdout: 'x' } },
        { type: 'text', text: 'done' },
      ],
    },
    { id: 'u2', role: 'user', parts: [{ type: 'text', text: 'again' }], createdAt: '2026-11-01T10:05:00.000Z' },
  ]);
  const replayCase: ReplayCase = {
    id: 'conv#1',
    conversationId: 'conv',
    turn: 1,
    failureTypes: ['retry-loop'],
    agentId: 'a',
    agentTitle: 'Helper',
    model: 'glm-5.3',
    original: { toolCalls: 0, toolErrors: 0, executeWithoutSelect: 0, emptyArgCalls: 0, identicalRetryStreaks: 1, capabilityDenialsWithToolPresent: 0, claimsWithoutWrite: 0, writesBeforeRead: 0, duplicateCreatePage: 0, loadSkillCalls: 0, gaveUpOnGap: 0 },
  };

  it('inferAgentConfig should read search mode and the sandbox from tool use, and the prompt from the snapshot', () => {
    const cfg = inferAgentConfig(transcript, { id: 'a', title: 'Helper', systemPrompt: 'Be terse.', enabledTools: [], aiProvider: 'glm', aiModel: 'glm-5.3' });
    expect(cfg).toMatchObject({ toolExposureMode: 'search', sandboxEnabled: true, webSearchEnabled: false, systemPrompt: 'Be terse.', enabledTools: null, provider: 'glm', model: 'glm-5.3' });
  });

  it('buildJobs should cut history at the failing user message and keep the whole conversation for recordings', () => {
    const jobs = buildJobs(replayCase, transcript, undefined, { runs: 2, maxSteps: 10, codeExecutionEnabled: true });
    expect(jobs).toHaveLength(2);
    expect(jobs[0].history.map((m) => m.id)).toEqual(['u1', 'a1', 'u2']);
    expect(jobs[0].now).toBe(Date.parse('2026-11-01T10:05:00.000Z'));
    expect(jobs[0].recordedConversation).toHaveLength(3);
    expect(parseJobId(jobs[1].id)).toEqual({ caseId: 'conv#1', run: 1 });
  });

  it('parseVariant should read name=ref and build-config env', () => {
    expect(parseVariant('pre=2d80ede22^1')).toEqual({ name: 'pre', ref: '2d80ede22^1', env: {} });
    expect(parseVariant('nocode=HEAD,CODE_EXECUTION_ENABLED=false')).toEqual({ name: 'nocode', ref: 'HEAD', env: { CODE_EXECUTION_ENABLED: 'false' } });
    expect(() => parseVariant('HEAD')).toThrow();
  });

  it('planLink should keep relative links relative and point everything else at the installed copy', () => {
    expect(planLink({ at: '/t/nm/@pagespace/lib', source: '/r/nm/@pagespace/lib', symlinkTarget: '../../packages/lib' })).toEqual({ at: '/t/nm/@pagespace/lib', kind: 'relative', target: '../../packages/lib' });
    expect(planLink({ at: '/t/nm/zod', source: '/r/nm/zod', symlinkTarget: null })).toEqual({ at: '/t/nm/zod', kind: 'absolute', target: '/r/nm/zod' });
  });
});

describe('openrouter client', () => {
  it('should post the chat, return text and usage, and retry on 429', async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(new Response('slow down', { status: 429 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ choices: [{ message: { content: 'hi' } }], usage: { prompt_tokens: 3, completion_tokens: 1 } })));
    const out = await chat('m', [{ role: 'user', content: 'x' }], { apiKey: 'k', fetchImpl: fetchImpl as unknown as typeof fetch, retries: 2 });
    expect(out).toEqual({ text: 'hi', inputTokens: 3, outputTokens: 1 });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  }, 10_000);

  it('should not retry a 401', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(new Response('no', { status: 401 }));
    await expect(chat('m', [], { apiKey: 'k', fetchImpl: fetchImpl as unknown as typeof fetch })).rejects.toThrow('401');
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('mapLimit should keep order', async () => {
    expect(await mapLimit([3, 1, 2], 2, async (x) => x * 2)).toEqual([6, 2, 4]);
  });
});

describe('model endpoints', () => {
  const keys = { OPENROUTER_DEFAULT_API_KEY: 'or', GLM_CODER_DEFAULT_API_KEY: 'glm', GOOGLE_AI_DEFAULT_API_KEY: 'g' };

  it('given a bare model id, should route through OpenRouter with the OpenRouter key', () => {
    expect(resolveEndpoint('anthropic/claude-sonnet-5.5', keys)).toEqual({ model: 'anthropic/claude-sonnet-5.5', apiKey: 'or', baseUrl: undefined, transport: 'http' });
  });

  it('given a glm: prefix, should use the GLM coding endpoint and key', () => {
    expect(resolveEndpoint('glm:glm-5.3', keys)).toEqual({ model: 'glm-5.3', apiKey: 'glm', baseUrl: 'https://api.z.ai/api/coding/paas/v4', transport: 'http' });
  });

  it("given a google: prefix, should use Google's OpenAI-compatible endpoint and key", () => {
    expect(resolveEndpoint('google:gemini-3.1-pro-preview', keys)).toEqual({
      model: 'gemini-3.1-pro-preview',
      apiKey: 'g',
      baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
      transport: 'http',
    });
  });

  it('given a claude: prefix, should use the local claude CLI, which needs no key', () => {
    expect(resolveEndpoint('claude:claude-haiku-5-5', {})).toEqual({ model: 'claude-haiku-5-5', apiKey: '', baseUrl: undefined, transport: 'claude-cli' });
  });

  it('given no key for the chosen endpoint, should return null', () => {
    expect(resolveEndpoint('google:gemini-3.1-pro-preview', { OPENROUTER_DEFAULT_API_KEY: 'or' })).toBeNull();
  });

  it('given a .env body, should read only the endpoint key names and strip quotes', () => {
    const env = parseEnvKeys('GLM_CODER_DEFAULT_API_KEY="abc"\nSTRIPE_SECRET_KEY=nope\nGOOGLE_AI_DEFAULT_API_KEY=x', ENDPOINT_KEY_NAMES);
    expect(env).toEqual({ GLM_CODER_DEFAULT_API_KEY: 'abc', GOOGLE_AI_DEFAULT_API_KEY: 'x' });
  });
});

describe('claude CLI transport', () => {
  const ok = JSON.stringify({ is_error: false, result: '{"skills":["email"]}', usage: { input_tokens: 3, cache_read_input_tokens: 5, cache_creation_input_tokens: 7, output_tokens: 4 } });

  it('given messages, should run one tool-less, settings-free print call on the model and return its text and tokens', async () => {
    const calls: Array<{ args: string[]; stdin: string }> = [];
    const runner = async (args: string[], stdin: string) => {
      calls.push({ args, stdin });
      return ok;
    };
    const result = await claudeCliChat('claude-haiku-5-5', [{ role: 'system', content: 'Be terse.' }, { role: 'user', content: 'Label this.' }], { runner });
    expect(result).toEqual({ text: '{"skills":["email"]}', inputTokens: 15, outputTokens: 4 });
    expect(calls).toHaveLength(1);
    const { args, stdin } = calls[0];
    expect(args.slice(0, 3)).toEqual(['-p', '--model', 'claude-haiku-5-5']);
    expect(args[args.indexOf('--tools') + 1]).toBe('');
    expect(args[args.indexOf('--setting-sources') + 1]).toBe('');
    expect(args[args.indexOf('--system-prompt') + 1]).toBe('Be terse.');
    expect(args).toContain('--no-session-persistence');
    expect(stdin).toBe('Label this.');
  });

  it('given a CLI error result, should retry and then throw', async () => {
    const runner = vi.fn(async () => JSON.stringify({ is_error: true, result: 'overloaded' }));
    await expect(claudeCliChat('claude-haiku-5-5', [{ role: 'user', content: 'x' }], { runner, retries: 1, backoffMs: 0 })).rejects.toThrow(/overloaded/);
    expect(runner).toHaveBeenCalledTimes(2);
  });

  it('given a claude-cli endpoint, complete should dispatch to the CLI', async () => {
    const runner = vi.fn(async () => ok);
    const result = await complete({ model: 'm', apiKey: '', baseUrl: undefined, transport: 'claude-cli' }, [{ role: 'user', content: 'x' }], { runner });
    expect(result.text).toBe('{"skills":["email"]}');
    expect(runner).toHaveBeenCalledOnce();
  });
});

describe('router disagreement export', () => {
  const turn = (id: string, text: string) => ({ id, conversationId: 'c', messageId: id, agentTitle: 'Helper', context: [{ role: 'assistant' as const, text: 'Earlier reply' }], text });
  const label = (id: string, a: string[], b: string[], gold: string[]) => ({
    id, conversationId: 'c', messageId: id, labelerA: a, labelerB: b, gold, agreement: a.join() === b.join() ? ('agreed' as const) : ('adjudicated' as const),
  });

  it('given labels, should list only the adjudicated turns with both labels, the gold and the turn text, and count them', () => {
    const md = renderDisagreements(
      [label('t1', ['email'], ['email'], ['email']), label('t2', ['crm-and-leads'], ['none'], ['crm-and-leads'])],
      [turn('t1', 'send the mail'), turn('t2', 'track these leads')],
      { labelerA: 'claude:a', labelerB: 'claude:b', adjudicator: 'claude:c' },
    );
    expect(md).toContain('1 of 2 turns');
    expect(md).toContain('track these leads');
    expect(md).toContain('Earlier reply');
    expect(md).toMatch(/A \(claude:a\): crm-and-leads/);
    expect(md).toMatch(/B \(claude:b\): none/);
    expect(md).toMatch(/Gold \(claude:c\): crm-and-leads/);
    expect(md).not.toContain('send the mail');
  });
});

describe('failed agent turns', () => {
  it('given an agent turn that errored, should fail the assertion without asking the judge, so "should not" checks cannot pass vacuously', () => {
    const j = failedTurnJudgment('User not found');
    expect(j).toMatchObject({ passed: false, score: 0 });
    expect(j.actual).toContain('User not found');
    expect(aggregateAssertion('Given x, should not y', [j, j, j, j], 75).passed).toBe(false);
  });
});

describe('router eval export', () => {
  const turn = (id: string, conversationId: string) => ({ id, conversationId, messageId: id, agentTitle: 'A', context: [{ role: 'user' as const, text: 'before' }], text: `query ${id}` });
  const label = (id: string, conversationId: string, gold: string[]) => ({ id, conversationId, messageId: id, labelerA: gold, labelerB: gold, gold, agreement: 'agreed' as const });

  it('given turns and labels, should emit one row per labeled turn with query, history, skills ([] for none) and scope', () => {
    const rows = exportRouterEval([turn('t1', 'c1'), turn('t2', 'c2'), turn('t3', 'c3')], [label('t1', 'c1', ['email']), label('t2', 'c2', ['none'])], {
      kindOf: () => 'builtin',
    });
    expect(rows).toHaveLength(2);
    expect(rows[0]).toEqual({ id: 't1', conversationId: 'c1', split: splitOf('c1'), query: 'query t1', history: [{ role: 'user', text: 'before' }], skills: ['email'], scope: 'builtin', agreement: 'agreed' });
    expect(rows[1].skills).toEqual([]);
  });

  it('given a skill the taxonomy calls a user skill, should mark the row scope user', () => {
    const [row] = exportRouterEval([turn('t1', 'c1')], [label('t1', 'c1', ['my-command'])], { kindOf: (s) => (s === 'my-command' ? 'user' : 'builtin') });
    expect(row.scope).toBe('user');
  });

  it('should split by conversation, deterministically, roughly at the dev share', () => {
    const ids = Array.from({ length: 2000 }, (_, i) => `conv-${i}`);
    const dev = ids.filter((c) => splitOf(c) === 'dev').length;
    expect(dev / ids.length).toBeGreaterThan(0.35);
    expect(dev / ids.length).toBeLessThan(0.45);
    expect(ids.map((c) => splitOf(c))).toEqual(ids.map((c) => splitOf(c)));
  });

  it('given an exported row, goldOf should map [] back to none for the scorer', () => {
    expect(goldOf({ skills: [] })).toEqual(['none']);
    expect(goldOf({ skills: ['email'] })).toEqual(['email']);
  });
});

describe('scripted conversations', () => {
  const src = (agent: string) => `agent = """\n${agent}\n"""\nuserPrompt = """\nhi\n"""\nanswers = """\nSmall jobs\n"""\nreplies = """\nnice\n\nthanks\n"""\n- Given a, should b\n`;

  it('given answers and replies, should put them on the job, one per line', () => {
    const [job] = scenarioJobs('x.sudo', parseSudo('x.sudo', src('surface: imago\nfirstConversation: true\nsandboxEnabled: true\nrealSandbox: true')), { runs: 1, maxSteps: 8, now: 5 });
    expect(job.script).toEqual({ answers: ['Small jobs'], replies: ['nice', 'thanks'] });
    expect(job.realSandbox).toBe(true);
    expect(job.agent).toMatchObject({ surface: 'imago', firstConversation: true });
  });

  it('given a setting that would silently do nothing, should refuse the file', () => {
    expect(() => parseSudo('x.sudo', src('firstConversation: true'))).toThrow(/surface: imago/);
    expect(() => parseSudo('x.sudo', src('realSandbox: true'))).toThrow(/sandboxEnabled/);
  });

  it("should show the judge the person's later messages in place", () => {
    expect(renderTurn([{ type: 'text', text: 'Made it.' }, { type: 'user-text', text: 'nice' }, { type: 'text', text: 'One job each.' }])).toMatch(
      /Made it\.[\s\S]*THE USER THEN SAID:\nnice[\s\S]*One job each\./,
    );
  });
});

describe('scenario usage summary', () => {
  it('given priced runs, should report mean and max credits', () => {
    const run = (credits: number) => ({ usage: { inputTokens: 1, outputTokens: 1 }, latencyMs: 1, credits });
    expect(usageSummary([run(2), run(4)])).toContain('credits 3.00 mean / 4.00 max per run');
  });

  it('given runs, should report mean input/output tokens and mean and max latency over completed runs, and count errored ones', () => {
    const run = (input: number, output: number, latencyMs: number, error?: string) => ({ usage: { inputTokens: input, outputTokens: output }, latencyMs, ...(error && { error }) });
    expect(usageSummary([run(1000, 100, 2000), run(3000, 300, 4000), run(0, 0, 50, 'boom')])).toBe(
      'tokens in 2000 / out 200 (mean of 2 completed runs), latency 3.0s mean / 4.0s max, 1 errored',
    );
  });
});

describe('scenario model override', () => {
  it('given --model, should pin every run of a scenario to that provider and model', () => {
    const jobs = scenarioJobs('x.sudo', parseSudo('x.sudo', 'userPrompt = """\nhi\n"""\n\n- Given a, should b\n'), { runs: 2, maxSteps: 8, now: 5, modelOverride: { provider: 'glm', model: 'glm-5.3' } });
    expect(jobs.map((j) => j.modelOverride)).toEqual([{ provider: 'glm', model: 'glm-5.3' }, { provider: 'glm', model: 'glm-5.3' }]);
  });

  it('given no --model, should leave the model to the scenario or the ref default', () => {
    const [job] = scenarioJobs('x.sudo', parseSudo('x.sudo', 'userPrompt = """\nhi\n"""\n\n- Given a, should b\n'), { runs: 1, maxSteps: 8, now: 5 });
    expect(job.modelOverride).toBeUndefined();
  });
});

describe('resuming a replay run', () => {
  it('given results already written, should keep only the jobs without a result, in order', () => {
    const results = ['{"id":"a::0","result":{}}', '', '{"id":"b::1","result":{}}'].join('\n');
    expect(pendingJobs([{ id: 'a::0' }, { id: 'a::1' }, { id: 'b::1' }, { id: 'c::0' }], results).map((j) => j.id)).toEqual(['a::1', 'c::0']);
  });

  it('given no results yet, should keep every job', () => {
    expect(pendingJobs([{ id: 'a::0' }], '')).toHaveLength(1);
  });
});

describe('harness overlay', () => {
  it("given a tree that has its own copy of one file, an overlaid copy of another and lacks a third, should refresh the overlaid one, add the missing one and leave the ref's own alone", async () => {
    const { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const repo = mkdtempSync(join(tmpdir(), 'overlay-repo-'));
    const tree = mkdtempSync(join(tmpdir(), 'overlay-tree-'));
    for (const f of ['a.ts', 'h/b.ts', 'h/c.ts']) {
      mkdirSync(join(repo, f, '..'), { recursive: true });
      writeFileSync(join(repo, f), `new ${f}`);
    }
    writeFileSync(join(tree, 'a.ts'), 'ref a');
    mkdirSync(join(tree, 'h'));
    writeFileSync(join(tree, 'h/b.ts'), 'stale b');
    writeFileSync(join(tree, 'h/b.ts.overlay'), '');
    expect(overlayHarness(repo, tree, ['a.ts', 'h/b.ts', 'h/c.ts'])).toEqual(['h/b.ts', 'h/c.ts']);
    expect(readFileSync(join(tree, 'a.ts'), 'utf8')).toBe('ref a');
    expect(readFileSync(join(tree, 'h/b.ts'), 'utf8')).toBe('new h/b.ts');
    expect(readFileSync(join(tree, 'h/c.ts'), 'utf8')).toBe('new h/c.ts');
    expect(existsSync(join(tree, 'h/c.ts.overlay'))).toBe(true);
  });
});

describe('scenario executor', () => {
  it('should mark every scenario job to use the fixture executor (no fake successes)', () => {
    const jobs = scenarioJobs('x.sudo', parseSudo('x.sudo', 'userPrompt = """\nhi\n"""\n\n- Given a, should b\n'), { runs: 2, maxSteps: 8, now: 5 });
    expect(jobs.every((j) => j.executor === 'fixtures')).toBe(true);
  });
});

describe('key precedence', () => {
  it('given an --env-file key and a different ambient one (bun auto-loads the repo .env), should use the env-file key', () => {
    const keys = mergeKeys({ OPENROUTER_DEFAULT_API_KEY: 'revoked', GLM_CODER_DEFAULT_API_KEY: 'glm' }, { OPENROUTER_DEFAULT_API_KEY: 'fresh' }, ENDPOINT_KEY_NAMES);
    expect(keys).toEqual({ OPENROUTER_DEFAULT_API_KEY: 'fresh', GLM_CODER_DEFAULT_API_KEY: 'glm' });
  });

  it('should ignore ambient variables that are not key names', () => {
    expect(mergeKeys({ PATH: '/bin', STRIPE_SECRET_KEY: 'x' }, {}, ENDPOINT_KEY_NAMES)).toEqual({});
  });
});

describe('preloaded skills', () => {
  const sc = () => parseSudo('x.sudo', 'userPrompt = """\nhi\n"""\n\n- Given a, should b\n');
  it('given --preload-skills, should put them on every run\'s agent', () => {
    const jobs = scenarioJobs('x.sudo', sc(), { runs: 2, maxSteps: 8, now: 5, preloadSkills: ['tool-calling'] });
    expect(jobs.map((j) => j.agent.preloadSkills)).toEqual([['tool-calling'], ['tool-calling']]);
  });
  it('given none, should leave skill pickup to the agent', () => {
    const [job] = scenarioJobs('x.sudo', sc(), { runs: 1, maxSteps: 8, now: 5 });
    expect(job.agent.preloadSkills).toBeUndefined();
  });
});

describe('per-scenario step cap', () => {
  const src = (agent: string) => `agent = """\n${agent}\n"""\n\nuserPrompt = """\nhi\n"""\n\n- Given a, should b\n`;
  it('given maxSteps in the agent block, should run every job with it, over the CLI default', () => {
    const jobs = scenarioJobs('x.sudo', parseSudo('x.sudo', src('maxSteps: 6')), { runs: 2, maxSteps: 12, now: 5 });
    expect(jobs.map((j) => j.maxSteps)).toEqual([6, 6]);
  });
  it('given no maxSteps, should use the CLI default', () => {
    const [job] = scenarioJobs('x.sudo', parseSudo('x.sudo', src('toolExposureMode: search')), { runs: 1, maxSteps: 12, now: 5 });
    expect(job.maxSteps).toBe(12);
  });
  it('given a non-positive or non-integer maxSteps, should reject the file', () => {
    expect(() => parseSudo('x.sudo', src('maxSteps: 0'))).toThrow(SudoParseError);
    expect(() => parseSudo('x.sudo', src('maxSteps: lots'))).toThrow(SudoParseError);
  });
});
