import { describe, it, expect, vi } from 'vitest';
import { createRerankerDecider, rerankDocument } from '../deciders/reranker';

const candidates = [
  { trigger: 'a', description: 'Does A.', examples: ['please a'] },
  { trigger: 'b', description: 'Does B.', examples: [] },
];

describe('reranker decider (TEI /rerank, CPU, no GPU)', () => {
  it('scores every candidate document against the query and maps scores back by index', async () => {
    const fetchImpl = vi.fn(async () =>
      new Response(JSON.stringify([{ index: 1, score: 0.2 }, { index: 0, score: 0.9 }]), { status: 200 }),
    );
    const decider = createRerankerDecider({ url: 'http://rerank:80/', model: 'BAAI/bge-reranker-v2-m3', fetchImpl });
    const result = await decider.decide({ state: 'user: please a', candidates });
    expect(Object.fromEntries(result.probabilities)).toEqual({ a: 0.9, b: 0.2 });
    expect(result.modelVersion).toBe('reranker:BAAI/bge-reranker-v2-m3');
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('http://rerank:80/rerank');
    const body = JSON.parse(init.body as string);
    expect(body).toMatchObject({ query: 'user: please a', raw_scores: false, truncate: true });
    expect(body.texts).toEqual(candidates.map(rerankDocument));
  });

  it('throws on HTTP errors so the router fails open', async () => {
    const decider = createRerankerDecider({ url: 'http://r', model: 'm', fetchImpl: async () => new Response('', { status: 500 }) });
    await expect(decider.decide({ state: 's', candidates })).rejects.toThrow(/500/);
  });
});
