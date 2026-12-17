/**
 * The on-prem router end to end, env → requests, against a mocked Ollama: no
 * model runs here. On-prem must never call a hosted decider, whatever keys the
 * environment holds, and must route with nothing but the deployment's Ollama.
 */
import { describe, it, expect } from 'vitest';
import type { UIMessage } from 'ai';
import { resolveRouterConfig } from '../config';
import { calibrationKey } from '../calibration';
import { createVectorCache } from '../route-skills';
import { buildRouter } from '../turn-router';

const OLLAMA = 'http://ollama.internal:11434';
const env = {
  OLLAMA_BASE_URL: OLLAMA,
  // Hosted keys a misconfigured on-prem box might still carry: none may be used.
  SKILL_ROUTER_DECIDER: 'jev',
  TYPESAFE_API_KEY: 'typesafe-key',
  OPENROUTER_DEFAULT_API_KEY: 'openrouter-key',
  CLOUDFLARE_ACCOUNT_ID: 'acct',
  CLOUDFLARE_AI_API_TOKEN: 'cf-token',
};

const skills = [
  { trigger: 'canvas-websites', description: 'Builds websites and landing pages.', examples: ['make me a landing page'] },
  { trigger: 'spreadsheets', description: 'Edits sheet cells and formulas.', examples: ['add a totals row'] },
];
const user = (text: string): UIMessage => ({ id: text, role: 'user', parts: [{ type: 'text', text }] });

/** A stand-in Ollama: keyword embeddings, and System One answers "yes" for the websites skill. */
function mockOllama() {
  const calls: { url: string; body: Record<string, unknown> }[] = [];
  const vec = (text: string) => [/site|landing/i.test(text) ? 1 : 0, /sheet|totals/i.test(text) ? 1 : 0, 0.1];
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    calls.push({ url, body });
    if (url.endsWith('/embeddings')) {
      const texts = body.input as string[];
      return Response.json({ data: texts.map((t, index) => ({ index, embedding: vec(t) })) });
    }
    const questions = body.questions as Record<string, { instructions: string }>;
    const answers = Object.fromEntries(
      Object.entries(questions).map(([id, q]) => [id, { noul: /websites/i.test(q.instructions) ? 0.97 : 0.02 }]),
    );
    return Response.json({ model: 'd1:3b', answers });
  }) as typeof fetch;
  return { calls, fetchImpl };
}

describe('on-prem skill router', () => {
  it('sends every request to the deployment Ollama and none to a hosted decider', async () => {
    const config = resolveRouterConfig(env, 'onprem');
    const ollama = mockOllama();
    const router = buildRouter(config, {
      fetchImpl: ollama.fetchImpl,
      cache: createVectorCache(),
      calibrations: { [calibrationKey('qwen3-embedding:0.6b', 'self-hosted:d1:3b')]: { minCosine: 0.3, tau: 0.8 } },
    });

    const outcome = await router!.route({ messages: [user('build a landing page for my bakery')], skills });

    expect(outcome).toMatchObject({ status: 'selected', selected: ['canvas-websites'], modelVersion: 'self-hosted:d1:3b' });
    expect(ollama.calls.length).toBeGreaterThan(0);
    for (const call of ollama.calls) expect(call.url.startsWith(OLLAMA)).toBe(true);
    expect(ollama.calls.map((c) => c.url)).toContain(`${OLLAMA}/v1/systemone`);
    expect(JSON.stringify(ollama.calls)).not.toMatch(/typesafe|openrouter|cloudflare|cf-token/i);
    expect(ollama.calls.find((c) => c.url.endsWith('/systemone'))?.body.model).toBe('d1:3b');
  });

  it('abstains on-prem until a d1 calibration is committed', async () => {
    const ollama = mockOllama();
    const router = buildRouter(resolveRouterConfig(env, 'onprem'), { fetchImpl: ollama.fetchImpl, cache: createVectorCache() });

    const outcome = await router!.route({ messages: [user('build a landing page for my bakery')], skills });

    expect(outcome).toMatchObject({ status: 'uncalibrated', selected: [] });
  });

  it('is not built at all on-prem without an Ollama or embeddings endpoint', () => {
    expect(buildRouter(resolveRouterConfig({ TYPESAFE_API_KEY: 'k' }, 'onprem'))).toBeNull();
  });
});
