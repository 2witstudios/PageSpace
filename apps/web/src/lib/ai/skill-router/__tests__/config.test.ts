import { describe, it, expect } from 'vitest';
import { resolveRouterConfig } from '../config';

describe('resolveRouterConfig', () => {
  it('has no embedder (so the router abstains) when no embeddings endpoint is configured', () => {
    expect(resolveRouterConfig({}, 'cloud').embedder).toBeNull();
  });

  it('uses SKILL_ROUTER_EMBEDDINGS_URL with Qwen3-Embedding-0.6B by default', () => {
    expect(resolveRouterConfig({ SKILL_ROUTER_EMBEDDINGS_URL: 'http://tei/v1' }, 'cloud').embedder).toEqual({
      baseUrl: 'http://tei/v1',
      model: 'qwen3-embedding:0.6b',
      apiKey: undefined,
    });
  });

  it('falls back to the deployment Ollama for embeddings', () => {
    expect(resolveRouterConfig({ OLLAMA_BASE_URL: 'http://ollama:11434/' }, 'onprem').embedder?.baseUrl).toBe(
      'http://ollama:11434/v1',
    );
  });

  const ZDR = { provider: { zdr: true, data_collection: 'deny', allow_fallbacks: false } };

  it.each([
    ['jev', 'typesafe/jev-1.14'],
    ['pplx-decider', 'perplexity/pplx-decider-v1.2'],
    ['clef', 'cloudflare/clef'],
  ] as const)('routes %s through OpenRouter decisions with zero data retention and no fallbacks', (kind, model) => {
    const { decider } = resolveRouterConfig({ SKILL_ROUTER_DECIDER: kind, OPENROUTER_DEFAULT_API_KEY: 'k' }, 'tenant');
    expect(decider).toMatchObject({
      type: 'system-one',
      kind,
      url: 'https://openrouter.ai/api/alpha/decisions',
      model,
      apiKey: 'k',
      extraBody: ZDR,
    });
  });

  it('derives the decisions URL from a custom OPENROUTER_BASE_URL', () => {
    const { decider } = resolveRouterConfig(
      { SKILL_ROUTER_DECIDER: 'jev', OPENROUTER_DEFAULT_API_KEY: 'k', OPENROUTER_BASE_URL: 'https://or.example/api/v1/' },
      'cloud',
    );
    expect(decider).toMatchObject({ url: 'https://or.example/api/alpha/decisions' });
  });

  it('has no hosted decider without an OpenRouter key', () => {
    expect(resolveRouterConfig({ SKILL_ROUTER_DECIDER: 'jev', TYPESAFE_API_KEY: 'k' }, 'cloud').decider).toBeNull();
    expect(resolveRouterConfig({ SKILL_ROUTER_DECIDER: 'clef', CLOUDFLARE_AI_API_TOKEN: 't' }, 'cloud').decider).toBeNull();
  });

  it('never uses a hosted decider onprem, whatever is configured', () => {
    const env = { SKILL_ROUTER_DECIDER: 'jev', OPENROUTER_DEFAULT_API_KEY: 'k', OLLAMA_BASE_URL: 'http://o:11434' };
    expect(resolveRouterConfig(env, 'onprem').decider).toMatchObject({ kind: 'self-hosted', model: 'd1:3b' });
  });

  it('defaults onprem to self-hosted d1 on the deployment Ollama', () => {
    expect(resolveRouterConfig({ OLLAMA_BASE_URL: 'http://o:11434' }, 'onprem').decider).toMatchObject({
      type: 'system-one',
      kind: 'self-hosted',
      url: 'http://o:11434/v1/systemone',
      model: 'd1:3b',
    });
  });

  it('supports a self-hosted System One server and the no-GPU reranker', () => {
    expect(
      resolveRouterConfig(
        { SKILL_ROUTER_DECIDER: 'self-hosted', SKILL_ROUTER_DECIDER_URL: 'http://dec/v1/systemone', SKILL_ROUTER_DECIDER_MODEL: 'pplx-decider:27b' },
        'onprem',
      ).decider,
    ).toMatchObject({ kind: 'self-hosted', url: 'http://dec/v1/systemone', model: 'pplx-decider:27b' });
    expect(
      resolveRouterConfig({ SKILL_ROUTER_DECIDER: 'reranker', SKILL_ROUTER_RERANKER_URL: 'http://tei-rerank' }, 'onprem').decider,
    ).toEqual({ type: 'reranker', url: 'http://tei-rerank', model: 'BAAI/bge-reranker-v2-m3', apiKey: undefined });
  });

  it('ignores an unknown decider name', () => {
    expect(resolveRouterConfig({ SKILL_ROUTER_DECIDER: 'gpt', TYPESAFE_API_KEY: 'k' }, 'cloud').decider).toBeNull();
  });
});
