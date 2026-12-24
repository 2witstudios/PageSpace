import { describe, it, expect, vi } from 'vitest';
import { askDecider, buildQuestion, isDeciderConfigured, selectSkills, CALIBRATED_CHECKPOINT, type Decision, type SkillCandidate } from '../decider';

const skill = (name: string, description = `Use when ${name}.`): SkillCandidate => ({ commandId: `builtin:${name}`, name, description });
const env = { OPENROUTER_DEFAULT_API_KEY: 'key' };
const reply = (body: unknown, status = 200) => vi.fn(async (_url: string, _init: RequestInit) => new Response(JSON.stringify(body), { status }));
const ask = (fetchImpl: ReturnType<typeof reply>, candidates = [skill('a'), skill('b')], over = {}) =>
  askDecider({ query: 'hello', candidates }, { env: { ...env, ...over }, fetchImpl: fetchImpl as unknown as typeof fetch });

describe('askDecider', () => {
  it('asks one yes/no per skill in one zero-retention request with no fallback', async () => {
    const fetchImpl = reply({ model: CALIBRATED_CHECKPOINT, answers: { q0: { noul: 0.9 }, q1: { noul: 0.1 } }, usage: { input_tokens: 291, cost: 0.0000122 } });
    const decision = await ask(fetchImpl);

    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const [url, init] = fetchImpl.mock.calls[0];
    expect(url).toBe('https://openrouter.ai/api/alpha/decisions');
    const body = JSON.parse(init.body as string);
    expect(body).toMatchObject({ model: 'typesafe/jev-1.14', state: 'hello', provider: { zdr: true, data_collection: 'deny', allow_fallbacks: false } });
    expect(Object.keys(body.questions)).toEqual(['q0', 'q1']);
    expect(decision).toEqual({ calibrated: true, scores: { 'builtin:a': 0.9, 'builtin:b': 0.1 }, inputTokens: 291, costUsd: 0.0000122 });
  });

  it('honours OPENROUTER_BASE_URL', async () => {
    const fetchImpl = reply({ model: CALIBRATED_CHECKPOINT, answers: {} });
    await ask(fetchImpl, undefined, { OPENROUTER_BASE_URL: 'https://proxy.test/api/v1/' });
    expect(fetchImpl.mock.calls[0][0]).toBe('https://proxy.test/api/alpha/decisions');
  });

  it('is uncalibrated when another checkpoint answers', async () => {
    expect((await ask(reply({ model: 'typesafe/jev-1.14-20270101', answers: { q0: { noul: 1 } } }))).calibrated).toBe(false);
  });

  it('drops answers that are not a probability', async () => {
    const decision = await ask(reply({ model: CALIBRATED_CHECKPOINT, answers: { q0: { noul: 7 }, q1: { noul: 'yes' } } }));
    expect(decision.scores).toEqual({});
  });

  it('throws on an HTTP error, naming only the status', async () => {
    await expect(ask(reply({ error: 'hello was refused' }, 402))).rejects.toMatchObject({ status: 402, message: 'Skill router request failed: HTTP 402' });
  });
});

describe('buildQuestion', () => {
  it('flattens and clips a user-written description', () => {
    const { instructions } = buildQuestion(skill('mine', `line one\nline two ${'x'.repeat(2_000)}`));
    expect(instructions).not.toContain('\n');
    expect(instructions.length).toBeLessThan(900);
  });
});

describe('selectSkills', () => {
  const candidates = ['a', 'b', 'c', 'd'].map((name) => skill(name));
  const decision = (scores: Record<string, number>, calibrated = true): Decision => ({ calibrated, scores });

  it('keeps the best two at or over the threshold', () => {
    const picked = selectSkills(candidates, decision({ 'builtin:a': 0.86, 'builtin:b': 0.99, 'builtin:c': 0.85, 'builtin:d': 0.849 }));
    expect(picked.map((s) => s.name)).toEqual(['b', 'a']);
  });

  it('includes exactly 0.85 and excludes 0.849', () => {
    expect(selectSkills(candidates, decision({ 'builtin:c': 0.85, 'builtin:d': 0.849 })).map((s) => s.name)).toEqual(['c']);
  });

  it('selects nothing when uncalibrated', () => {
    expect(selectSkills(candidates, decision({ 'builtin:a': 1 }, false))).toEqual([]);
  });
});

it('is configured only with a key', () => {
  expect(isDeciderConfigured({})).toBe(false);
  expect(isDeciderConfigured({ OPENROUTER_DEFAULT_API_KEY: ' ' })).toBe(false);
  expect(isDeciderConfigured(env)).toBe(true);
});
